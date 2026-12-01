// The authn HTTP routes at a county or federal tier (spec 9.1, 10.3): passkey enrollment (enrollment code or
// session), discoverable login, session view, logout and the passkey list.
//
// simplewebauthn verification does no I/O, but it always runs outside a transaction so a slow
// verify never holds a row lock or a pooled client.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { bytesToB64u } from '@vs/crypto/ledger';
import {
  EmptyRequestSchema,
  LoginOptionsRequestSchema,
  LoginVerifyRequestSchema,
  parseEnrollmentCode,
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
  type PrincipalRole,
  type SessionView,
} from '@vs/shared';
import { isUniqueViolation, withTransaction } from '../db.js';
import type { TierContext, TierExtension } from '../extension.js';
import { HttpError, parseOrBadRequest } from '../http.js';
import {
  clientKey,
  enforceRateLimit,
  RATE_LIMITS,
  RateLimiter,
  scaledRule,
} from '../rate-limit.js';
import {
  consumeChallenge,
  deleteOpenRegisterChallenges,
  deleteStaleChallenges,
  insertChallenge,
} from './challenges.js';
import type { SessionInfo } from './contract.js';
import {
  codeIsOpen,
  codeIsUsable,
  findCodeById,
  incrementCodeAttempts,
  markCodeUsed,
  ROLE_FOR_PURPOSE,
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
import { loadPrincipal, type PrincipalRow } from './principals.js';
import { createSession, revokeSession, sessionStillValid, sessionView } from './sessions.js';
import { hashEnrollmentCode } from './tokens.js';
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

function displayName(ctx: TierContext, role: PrincipalRole): string {
  return `${ctx.tier.name} ${role}`;
}

export function createAuthRoutes(ctx: TierContext, requireSession: RequireSession): TierExtension {
  const limiterClock = { now: (): number => ctx.now().getTime() };
  const multiplier = ctx.env.rateLimitMultiplier;
  const codeLimiter = new RateLimiter(
    scaledRule(RATE_LIMITS.enrollmentCode, multiplier),
    limiterClock,
  );
  const loginLimiter = new RateLimiter(scaledRule(RATE_LIMITS.login, multiplier), limiterClock);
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

  // ---- register options: enrollment-code flow ----
  async function codeOptions(
    request: FastifyRequest,
    enrollmentCode: string,
  ): Promise<PasskeyRegisterOptionsResponse> {
    enforceRateLimit(codeLimiter, clientKey(request, ctx.env.webMode));
    const canonical = parseEnrollmentCode(enrollmentCode);
    if (canonical === null) throw invalidCode();
    const now = ctx.now();
    const codeHash = Buffer.from(hashEnrollmentCode(canonical));
    const started = await withTransaction(ctx.pool, async (client) => {
      // Lock order everywhere: principal, then its codes, then passkeys / board.
      const found = await client.query<{ principal_id: string }>(
        'SELECT principal_id FROM enrollment_codes WHERE code_hash = $1',
        [codeHash],
      );
      const principalId = found.rows[0]?.principal_id;
      if (principalId === undefined) return null;
      const principal = await loadPrincipal(client, principalId, true);
      if (!principal || principal.status !== 'active' || principal.countyId !== ctx.tier.id) {
        return null;
      }
      const locked = await client.query<{ id: string }>(
        'SELECT id FROM enrollment_codes WHERE code_hash = $1 FOR UPDATE',
        [codeHash],
      );
      const codeId = locked.rows[0]?.id;
      if (codeId === undefined) return null;
      const code = await findCodeById(client, codeId);
      if (!code || !codeIsUsable(code, now) || ROLE_FOR_PURPOSE[code.purpose] !== principal.role) {
        return null;
      }
      const active = await listActivePasskeys(client, principal.id);
      if (active.length >= MAX_ACTIVE_PASSKEYS) throw tooManyPasskeys();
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
      return { principal, code, active, challenge };
    });
    if (started === null) throw invalidCode();
    return {
      challengeId: started.challenge.id,
      role: started.principal.role,
      via: VIA_FOR_PURPOSE[started.code.purpose],
      options: await creationOptions(
        started.principal,
        started.challenge.challenge,
        started.active,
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
    enforceRateLimit(loginLimiter, clientKey(request, ctx.env.webMode));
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
      app.post('/passkeys/register/options', async (request) => {
        const body = parseOrBadRequest(PasskeyRegisterOptionsRequestSchema, request.body);
        const code = (body as { enrollmentCode?: string }).enrollmentCode;
        return code !== undefined ? codeOptions(request, code) : sessionOptions(request);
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
