// The authn HTTP routes at a county or federal tier (spec 9.1, 10.3): passkey enrollment (enrollment code or
// session), discoverable login, session view, logout and the passkey list.
//
// The enrollment passphrase (DESIGN 6): a code bound to a passphrase key enrolls only with a proof
// that the holder knows the passphrase chosen at registration. POST
// /passkeys/register/passphrase-challenge releases the key's salt and parameters with a one-time
// challenge, only to a holder of a valid usable code; POST /passkeys/register/options then spends
// that challenge and verifies the browser's Ed25519 signature against the stored public key, under
// the code row lock, before any WebAuthn challenge exists for the code. Wrong proofs count in
// enrollment_codes.proof_failures (5: the code is cancelled). Whether a proof is needed is decided
// only by what is stored for the code, never by what the client sends.
//
// simplewebauthn verification does no I/O, but it always runs outside a transaction so a slow
// verify never holds a row lock or a pooled client.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { b64uToBytes, bytesToB64u } from '@vs/crypto/ledger';
import { verifyEnrollProof } from '@vs/crypto/passphrase';
import {
  EmptyRequestSchema,
  LoginOptionsRequestSchema,
  LoginVerifyRequestSchema,
  parseEnrollmentCode,
  PASSPHRASE_CHALLENGE_FORMAT,
  PASSPHRASE_MISMATCH_MESSAGE,
  PassphraseChallengeRequestSchema,
  PasskeyRegisterOptionsRequestSchema,
  PasskeyRegisterVerifyRequestSchema,
  VIA_FOR_PURPOSE,
  type CredentialEnrollVia,
  type LoginOptionsResponse,
  type LoginVerifyResponse,
  type Ok,
  type PasskeyList,
  type PasskeyRegisterOptionsResponse,
  type PasskeyRegisterVerifyResponse,
  type PassphraseChallengeResponse,
  type PassphraseProof,
  type PrincipalRole,
  type SessionView,
} from '@vs/shared';
import { isUniqueViolation, withTransaction, type PoolClient } from '../db.js';
import type { TierContext, TierExtension } from '../extension.js';
import { HttpError, parseOrBadRequest } from '../http.js';
import { clientRateLimiter, enforceClientRateLimit, RATE_LIMITS } from '../rate-limit.js';
import {
  consumeChallenge,
  deleteOpenRegisterChallenges,
  deleteStaleChallenges,
  insertChallenge,
} from './challenges.js';
import type { AuthHooks, EnrollmentCodeCancelled, SessionInfo } from './contract.js';
import {
  codeIsOpen,
  codeIsUsable,
  findCodeById,
  findCodeIdByCanonical,
  incrementCodeAttempts,
  markCodeUsed,
  recordProofFailure,
  ROLE_FOR_PURPOSE,
  type EnrollmentCodeRow,
} from './enrollment-codes.js';
import {
  findPasskeyForLogin,
  insertPasskey,
  listActivePasskeys,
  listPasskeyViews,
  MAX_ACTIVE_PASSKEYS,
  passkeyExists,
  recordPasskeyUse,
} from './passkeys.js';
import { loadPassphraseKey } from './passphrase-keys.js';
import { loadPrincipal, type PrincipalRow } from './principals.js';
import { issueProofChallenge, spendProofChallenge } from './proof-challenges.js';
import { createSession, revokeSession, sessionStillValid, sessionView } from './sessions.js';
import {
  authenticationOptions,
  registrationOptions,
  verifyAuthentication,
  verifyRegistration,
} from './webauthn.js';

const ANY_ROLE: readonly PrincipalRole[] = ['voter', 'registrar', 'admin'];

export type RequireSession = (
  request: FastifyRequest,
  roles: readonly PrincipalRole[],
) => Promise<SessionInfo>;

const invalidCode = (): HttpError =>
  new HttpError(400, 'invalid_code', 'the enrollment code is not valid');
const challengeInvalid = (): HttpError =>
  new HttpError(400, 'challenge_invalid', 'the challenge is unknown, used or expired');
const loginFailed = (): HttpError => new HttpError(401, 'login_failed', 'login failed');
const tooManyPasskeys = (): HttpError =>
  new HttpError(409, 'too_many_passkeys', `at most ${MAX_ACTIVE_PASSKEYS} passkeys per person`);
const passphraseRequired = (): HttpError =>
  new HttpError(
    400,
    'passphrase_required',
    'this code needs the passphrase chosen at registration',
  );
const passphraseChallengeInvalid = (): HttpError =>
  new HttpError(
    400,
    'passphrase_challenge_invalid',
    'the passphrase challenge is unknown, used or expired',
  );
// The one answer to every wrong proof, the fifth (which cancels the code) included: it never says
// what failed.
const passphraseMismatch = (): HttpError =>
  new HttpError(400, 'passphrase_mismatch', PASSPHRASE_MISMATCH_MESSAGE);

/** What the code-flow options transaction decided; the route throws only after it committed. */
type CodeOptionsOutcome =
  | { kind: 'invalid_code' }
  | { kind: 'passphrase_required' }
  | { kind: 'passphrase_challenge_invalid' }
  | {
      kind: 'passphrase_mismatch';
      failures: number;
      cancelled: boolean;
      role: PrincipalRole;
      hook: HookResult;
    }
  | {
      kind: 'started';
      principal: PrincipalRow;
      code: EnrollmentCodeRow;
      active: Awaited<ReturnType<typeof listActivePasskeys>>;
      challenge: { id: string; challenge: Uint8Array };
    };

/** What the code-cancelled hook left to do after the commit, and whether it failed. */
interface HookResult {
  afterCommit: (() => void) | null;
  failed: boolean;
}

function displayName(ctx: TierContext, role: PrincipalRole): string {
  return `${ctx.tier.name} ${role}`;
}

export function createAuthRoutes(
  ctx: TierContext,
  requireSession: RequireSession,
  hooks: AuthHooks = {},
): TierExtension {
  const limiterClock = { now: (): number => ctx.now().getTime() };
  // Visitors and local callers (hosting spec 3.1) have separate budgets.
  const codeLimiter = clientRateLimiter(RATE_LIMITS.enrollmentCode, ctx.env, limiterClock);
  const loginLimiter = clientRateLimiter(RATE_LIMITS.login, ctx.env, limiterClock);
  const challengeTtlMs = ctx.env.webauthnChallengeTtlMs;
  const sessionTimes = { idleMs: ctx.env.sessionIdleMs, absoluteMs: ctx.env.sessionAbsoluteMs };
  const rp = { origin: ctx.web.origin, rpId: ctx.web.rpId };

  async function creationOptions(
    principal: PrincipalRow,
    challenge: Uint8Array,
    exclude: { credentialId: string; transports: string[] }[],
  ): Promise<PasskeyRegisterOptionsResponse['options']> {
    const options = await registrationOptions({
      rpId: rp.rpId,
      userName: principal.label,
      userDisplayName: displayName(ctx, principal.role),
      userHandle: principal.userHandle,
      challenge,
      exclude,
    });
    return options as unknown as PasskeyRegisterOptionsResponse['options'];
  }

  /**
   * Inside a transaction: the code a canonical code names, locked, with its principal locked first
   * (the lock order everywhere: principal, then its code, then the code's proof challenge, then
   * WebAuthn challenges / board). Null for anything that makes the code invalid: unknown, principal
   * missing / disabled / of another tier, used, superseded (cancelled included), expired, out of
   * attempts, or a purpose that does not fit the principal's role.
   */
  async function lockUsableCode(
    client: PoolClient,
    canonical: string,
    now: Date,
  ): Promise<{ principal: PrincipalRow; code: EnrollmentCodeRow } | null> {
    const found = await findCodeIdByCanonical(client, ctx.identity, canonical);
    if (found === null) return null;
    const principal = await loadPrincipal(client, found.principalId, true);
    if (!principal || principal.status !== 'active' || principal.countyId !== ctx.tier.id) {
      return null;
    }
    const code = await findCodeById(client, found.id, true);
    if (!code || !codeIsUsable(code, now) || ROLE_FOR_PURPOSE[code.purpose] !== principal.role) {
      return null;
    }
    return { principal, code };
  }

  /**
   * The code-cancelled hook (the county's application event) inside a SAVEPOINT: whatever it
   * throws (a lock or statement timeout, a constraint, a transient database error) is rolled back
   * to the savepoint and logged by the caller without secrets, so the failure count and the
   * cancellation still commit and the answer is still passphrase_mismatch. Without the savepoint an
   * error would roll back the fifth count, so the cap of 5 would never bite while it persisted.
   */
  async function runCancelledHook(
    client: PoolClient,
    event: EnrollmentCodeCancelled,
  ): Promise<HookResult> {
    const hook = hooks.onEnrollmentCodeCancelled;
    if (hook === undefined) return { afterCommit: null, failed: false };
    await client.query('SAVEPOINT vs_code_cancelled_hook');
    try {
      const after = await hook(client, event);
      await client.query('RELEASE SAVEPOINT vs_code_cancelled_hook');
      return { afterCommit: typeof after === 'function' ? after : null, failed: false };
    } catch {
      // The error itself is not logged: it may quote a row. Only that it failed (after commit).
      await client.query('ROLLBACK TO SAVEPOINT vs_code_cancelled_hook');
      await client.query('RELEASE SAVEPOINT vs_code_cancelled_hook');
      return { afterCommit: null, failed: true };
    }
  }

  // ---- the passphrase challenge (a code bound to a passphrase key) ----
  async function passphraseChallenge(
    request: FastifyRequest,
  ): Promise<PassphraseChallengeResponse> {
    // One budget with the options route (the same limiter instance).
    enforceClientRateLimit(codeLimiter, request, ctx.env.webMode);
    const body = parseOrBadRequest(PassphraseChallengeRequestSchema, request.body);
    const canonical = parseEnrollmentCode(body.enrollmentCode);
    if (canonical === null) throw invalidCode();
    const now = ctx.now();
    const answer = await withTransaction(
      ctx.pool,
      async (client): Promise<PassphraseChallengeResponse | null> => {
        const locked = await lockUsableCode(client, canonical, now);
        if (locked === null) return null;
        const keyId = locked.code.passphraseKeyId;
        if (keyId === null) {
          // Nothing written: a code without a key enrolls with the code alone.
          return {
            format: PASSPHRASE_CHALLENGE_FORMAT,
            countyId: ctx.tier.id,
            passphraseRequired: false,
          };
        }
        const key = await loadPassphraseKey(client, keyId);
        if (key === null) throw new Error('enrollment code names a missing passphrase key');
        const issued = await issueProofChallenge(client, { codeId: locked.code.id, now });
        // The salt leaves the county only here, only to a holder of a valid, usable code.
        return {
          format: PASSPHRASE_CHALLENGE_FORMAT,
          countyId: ctx.tier.id,
          passphraseRequired: true,
          challengeId: issued.id,
          challenge: bytesToB64u(issued.challenge),
          expiresAt: issued.expiresAt.toISOString(),
          kdf: key.kdf,
        };
      },
    );
    if (answer === null) throw invalidCode();
    return answer;
  }

  // ---- register options: enrollment-code flow ----
  async function codeOptions(
    request: FastifyRequest,
    enrollmentCode: string,
    proof: PassphraseProof | undefined,
  ): Promise<PasskeyRegisterOptionsResponse> {
    enforceClientRateLimit(codeLimiter, request, ctx.env.webMode);
    const canonical = parseEnrollmentCode(enrollmentCode);
    if (canonical === null) throw invalidCode();
    const now = ctx.now();
    // One transaction. The callback returns its outcome instead of throwing, so a spent proof
    // challenge and a counted wrong passphrase commit (a throw would roll them back).
    const outcome = await withTransaction(ctx.pool, async (client): Promise<CodeOptionsOutcome> => {
      const locked = await lockUsableCode(client, canonical, now);
      if (locked === null) return { kind: 'invalid_code' };
      const { principal, code } = locked;
      // Decided by what is stored for the code; a code without a key ignores any proof sent.
      const keyId = code.passphraseKeyId;
      if (keyId !== null && proof === undefined) return { kind: 'passphrase_required' };
      const active = await listActivePasskeys(client, principal.id);
      if (active.length >= MAX_ACTIVE_PASSKEYS) throw tooManyPasskeys(); // nothing written yet
      if (keyId !== null && proof !== undefined) {
        const challengeBytes = b64uToBytes(proof.challenge, 32);
        const spent = await spendProofChallenge(client, {
          id: proof.challengeId,
          codeId: code.id,
          challenge: challengeBytes,
          now,
        });
        // A presented challenge of this code is spent either way; not a wrong passphrase.
        if (spent === null) return { kind: 'passphrase_challenge_invalid' };
        const key = await loadPassphraseKey(client, keyId);
        if (key === null) throw new Error('enrollment code names a missing passphrase key');
        const verified = verifyEnrollProof(
          key.publicKey,
          {
            countyId: ctx.tier.id,
            challengeId: proof.challengeId,
            challenge: challengeBytes,
            expiresAtMs: spent.expiresAt.getTime(),
            canonicalCode: canonical,
          },
          b64uToBytes(proof.signature, 64),
        );
        if (!verified) {
          const failure = await recordProofFailure(client, code.id, now);
          let hook: HookResult = { afterCommit: null, failed: false };
          if (failure.cancelled) {
            hook = await runCancelledHook(client, {
              codeId: code.id,
              principalId: principal.id,
              passphraseKeyId: keyId,
              reason: 'passphrase_failures',
              at: now,
            });
          }
          return { kind: 'passphrase_mismatch', ...failure, role: principal.role, hook };
        }
      }
      await incrementCodeAttempts(client, code.id);
      await deleteStaleChallenges(client, now);
      await deleteOpenRegisterChallenges(client, { enrollmentCodeId: code.id });
      const challenge = await insertChallenge(client, {
        flow: 'register',
        principalId: principal.id,
        enrollmentCodeId: code.id,
        now,
        ttlMs: challengeTtlMs,
      });
      return { kind: 'started', principal, code, active, challenge };
    });
    switch (outcome.kind) {
      case 'invalid_code':
        throw invalidCode();
      case 'passphrase_required':
        throw passphraseRequired();
      case 'passphrase_challenge_invalid':
        throw passphraseChallengeInvalid();
      case 'passphrase_mismatch':
        // Counts only: never the code, challenge, signature, salt or key.
        ctx.log('info', 'passphrase proof refused', { failures: outcome.failures });
        if (outcome.cancelled) {
          ctx.log('warn', 'enrollment code cancelled after wrong passphrases', {
            role: outcome.role,
          });
          if (outcome.hook.failed) {
            ctx.log('error', 'enrollment code cancelled, but its record hook failed', {
              role: outcome.role,
            });
          }
          outcome.hook.afterCommit?.();
        }
        throw passphraseMismatch();
      case 'started':
        break;
    }
    return {
      challengeId: outcome.challenge.id,
      role: outcome.principal.role,
      via: VIA_FOR_PURPOSE[outcome.code.purpose],
      options: await creationOptions(
        outcome.principal,
        outcome.challenge.challenge,
        outcome.active,
      ),
    };
  }

  // ---- register options: session flow (a logged-in voter or registrar adds a passkey) ----
  async function sessionOptions(request: FastifyRequest): Promise<PasskeyRegisterOptionsResponse> {
    const session = await requireSession(request, ANY_ROLE);
    const now = ctx.now();
    const started = await withTransaction(ctx.pool, async (client) => {
      const principal = await loadPrincipal(client, session.principalId, true);
      if (!principal || principal.status !== 'active') {
        throw new HttpError(401, 'unauthenticated', 'unknown session');
      }
      const active = await listActivePasskeys(client, principal.id);
      if (active.length >= MAX_ACTIVE_PASSKEYS) throw tooManyPasskeys();
      await deleteStaleChallenges(client, now);
      // One outstanding register challenge per session (an earlier unfinished one is dropped).
      await deleteOpenRegisterChallenges(client, { sessionId: session.sessionId });
      const challenge = await insertChallenge(client, {
        flow: 'register',
        principalId: principal.id,
        sessionId: session.sessionId,
        now,
        ttlMs: challengeTtlMs,
      });
      return { principal, active, challenge };
    });
    return {
      challengeId: started.challenge.id,
      role: started.principal.role,
      via: 'session',
      options: await creationOptions(
        started.principal,
        started.challenge.challenge,
        started.active,
      ),
    };
  }

  // ---- register verify ----
  async function registerVerify(request: FastifyRequest): Promise<PasskeyRegisterVerifyResponse> {
    const body = parseOrBadRequest(PasskeyRegisterVerifyRequestSchema, request.body);
    const now = ctx.now();
    // 1. Consume the challenge first (autocommit): it is spent whatever happens next.
    const challenge = await consumeChallenge(ctx.pool, body.challengeId, 'register', now);
    if (challenge === null || challenge.principalId === null) throw challengeInvalid();
    const principalId = challenge.principalId;

    // 2. What started the ceremony must still hold.
    let via: CredentialEnrollVia;
    const codeId = challenge.enrollmentCodeId;
    const sessionId = challenge.sessionId;
    if (codeId !== null) {
      const code = await findCodeById(ctx.pool, codeId);
      if (!code || !codeIsOpen(code, now)) throw invalidCode();
      via = VIA_FOR_PURPOSE[code.purpose];
    } else {
      const session = await requireSession(request, ANY_ROLE);
      if (sessionId === null || session.sessionId !== sessionId) {
        throw new HttpError(401, 'unauthenticated', 'the ceremony belongs to another session');
      }
      via = 'session';
    }

    // 3. Verify (outside any transaction).
    const credential = await verifyRegistration({
      response: body.response,
      challenge: challenge.challenge,
      rp,
    });
    if (credential === null) {
      if (codeId !== null) await incrementCodeAttempts(ctx.pool, codeId);
      throw new HttpError(400, 'registration_failed', 'the passkey response did not verify');
    }

    // 4. Store it with its board entry, atomically.
    const stored = await withTransaction(ctx.pool, async (client) => {
      const principal = await loadPrincipal(client, principalId, true);
      if (!principal || principal.status !== 'active' || principal.countyId !== ctx.tier.id) {
        throw codeId !== null
          ? invalidCode()
          : new HttpError(401, 'unauthenticated', 'unknown session');
      }
      if (codeId !== null) {
        const code = await findCodeById(client, codeId, true);
        if (!code || code.usedAt !== null || code.supersededAt !== null) throw invalidCode();
      } else if (
        sessionId === null ||
        !(await sessionStillValid(client, {
          sessionId,
          principalId: principal.id,
          now,
          idleMs: sessionTimes.idleMs,
        }))
      ) {
        // Re-checked under the principal lock: a recovery (or logout) that committed after step 2
        // must not let this ceremony add a passkey to the recovered account.
        throw new HttpError(401, 'session_expired', 'the session has ended; log in again');
      }
      const active = await listActivePasskeys(client, principal.id);
      if (active.length >= MAX_ACTIVE_PASSKEYS) throw tooManyPasskeys();
      if (await passkeyExists(client, credential.credentialId)) {
        throw new HttpError(409, 'credential_exists', 'this passkey is already registered');
      }
      const entry = await ctx.board.append(client, 'credential_enroll', {
        countyId: ctx.tier.id,
        role: principal.role,
        via,
      });
      try {
        await insertPasskey(client, {
          principalId: principal.id,
          credential,
          now,
          boardSeq: entry.seq,
        });
      } catch (error) {
        if (isUniqueViolation(error, 'passkeys_pkey')) {
          throw new HttpError(409, 'credential_exists', 'this passkey is already registered');
        }
        throw error;
      }
      if (codeId !== null) await markCodeUsed(client, codeId, now);
      return { role: principal.role, boardSeq: entry.seq };
    });
    ctx.log('info', 'passkey enrolled', { role: stored.role, via, boardSeq: stored.boardSeq });
    return {
      credentialId: credential.credentialId,
      role: stored.role,
      via,
      boardSeq: stored.boardSeq,
    };
  }

  // ---- login ----
  async function loginOptions(request: FastifyRequest): Promise<LoginOptionsResponse> {
    parseOrBadRequest(LoginOptionsRequestSchema, request.body);
    enforceClientRateLimit(loginLimiter, request, ctx.env.webMode);
    const now = ctx.now();
    const challenge = await withTransaction(ctx.pool, async (client) => {
      await deleteStaleChallenges(client, now);
      return insertChallenge(client, { flow: 'login', now, ttlMs: challengeTtlMs });
    });
    const options = await authenticationOptions({
      rpId: rp.rpId,
      challenge: challenge.challenge,
    });
    return {
      challengeId: challenge.id,
      options: options as unknown as LoginOptionsResponse['options'],
    };
  }

  async function loginVerify(request: FastifyRequest): Promise<LoginVerifyResponse> {
    const body = parseOrBadRequest(LoginVerifyRequestSchema, request.body);
    const now = ctx.now();
    const challenge = await consumeChallenge(ctx.pool, body.challengeId, 'login', now);
    if (challenge === null) throw challengeInvalid();

    const passkey = await findPasskeyForLogin(ctx.pool, body.response.id);
    if (!passkey || passkey.status !== 'active') throw loginFailed();
    const principal = await loadPrincipal(ctx.pool, passkey.principalId);
    if (!principal || principal.status !== 'active' || principal.countyId !== ctx.tier.id) {
      throw loginFailed();
    }
    const userHandle = body.response.response.userHandle;
    if (userHandle === undefined || userHandle !== bytesToB64u(principal.userHandle)) {
      throw loginFailed();
    }
    const verified = await verifyAuthentication({
      response: body.response,
      challenge: challenge.challenge,
      rp,
      credential: passkey,
    });
    if (verified === null) throw loginFailed();

    const issued = await withTransaction(ctx.pool, async (client) => {
      const current = await loadPrincipal(client, principal.id, true);
      if (!current || current.status !== 'active') throw loginFailed();
      if (!(await recordPasskeyUse(client, passkey.credentialId, verified.newCounter, now))) {
        throw loginFailed();
      }
      return createSession(client, { principal: current, now, times: sessionTimes });
    });
    ctx.log('info', 'login', { role: issued.session.role });
    return { token: issued.token, session: sessionView(issued.session) };
  }

  return {
    name: 'authn',
    register(app: FastifyInstance): void {
      app.post('/passkeys/register/passphrase-challenge', async (request) =>
        passphraseChallenge(request),
      );
      app.post('/passkeys/register/options', async (request) => {
        const body = parseOrBadRequest(PasskeyRegisterOptionsRequestSchema, request.body);
        if ('enrollmentCode' in body) {
          return codeOptions(request, body.enrollmentCode, body.passphraseProof);
        }
        return sessionOptions(request);
      });
      app.post('/passkeys/register/verify', async (request) => registerVerify(request));
      app.post('/login/options', async (request) => loginOptions(request));
      app.post('/login/verify', async (request) => loginVerify(request));
      app.get('/session', async (request): Promise<SessionView> => {
        return sessionView(await requireSession(request, ANY_ROLE));
      });
      app.post('/logout', async (request): Promise<Ok> => {
        parseOrBadRequest(EmptyRequestSchema, request.body);
        const session = await requireSession(request, ANY_ROLE);
        await revokeSession(ctx.pool, session.sessionId, ctx.now());
        return { ok: true };
      });
      app.get('/passkeys', async (request): Promise<PasskeyList> => {
        const session = await requireSession(request, ANY_ROLE);
        return { passkeys: await listPasskeyViews(ctx.pool, session.principalId) };
      });
    },
  };
}
