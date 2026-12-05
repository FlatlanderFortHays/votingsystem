// The enrollment passphrase end to end (passphrase spec 10; DESIGN 5, 6; THREAT_MODEL S51-S54): the
// six demo tiers in this process with their real service options, the real AuthService, the
// virtual authenticator for every passkey ceremony, and proofs made with the real
// @vs/crypto/passphrase (Argon2id at the website's full parameters, as the browser runs it). The
// shared clock is pinned in June 2026 so "Start next year" gives 2027 whatever the real date is.
//  1. an intercepted code without the passphrase is refused (no proof, a wrong passphrase);
//  2. the right passphrase enrolls, the voter logs in (one credential_enroll entry) and votes;
//  3. five wrong proofs cancel the code (the application's event, by the county); a new code from
//     the registrar then works with the right passphrase;
//  4. a replayed proof and proofs re-pointed at another code, county or challenge are refused;
//  5. the salt is released only to a valid usable code (wrong, expired, used, cancelled: no);
//  6. a legacy registration (no passphrase key) enrolls with its 12-character code alone;
//  7. a stolen copy of the code table cannot be checked without the tier key; old unkeyed (v1)
//     rows still enroll until they expire;
//  8. "Lost your passkey?" needs the NEW passphrase; a renewal without a passkey is bound to the
//     renewal's passphrase;
//  9. the salt is in no answer but the challenge's, and no tier logged a passphrase, seed, code,
//     challenge, signature, salt or key.
// Only ever runs on the throwaway `npm test` cluster.
import assert from 'node:assert/strict';
import { randomBytes as nodeRandomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { generateTrusteeKey } from '@vs/crypto/ballot';
import {
  b64uToBytes,
  bytesToB64u,
  bytesToHex,
  concatBytes,
  deriveTierSubkey,
  KEY_TAGS,
  keyedEnrollmentCodeHash,
  lpUtf8,
  randomBytes,
  sha256,
  utf8Encode,
} from '@vs/crypto/ledger';
import {
  derivePassphraseSeed,
  passphraseKeyFor,
  provePassphrase,
  type EnrollProofInput,
} from '@vs/crypto/passphrase';
import { layoutOfCounty, regularIdentity } from '@vs/identities';
import { hashEnrollmentCode } from '@vs/server-core/auth';
import type { TierIdentity } from '@vs/server-core';
import {
  ApplicationCreatedSchema,
  ApplicationRegistrationViewSchema,
  BoardPageSchema,
  DemoYearStatusSchema,
  ElectionDetailSchema,
  listTrustees,
  LoginOptionsResponseSchema,
  LoginVerifyResponseSchema,
  parseEnrollmentCode,
  PASSPHRASE_CHALLENGE_FORMAT,
  PASSPHRASE_KDF,
  PASSPHRASE_MISMATCH_MESSAGE,
  PasskeyRegisterOptionsResponseSchema,
  PasskeyRegisterVerifyResponseSchema,
  PassphraseChallengeResponseSchema,
  RecoverAccountResponseSchema,
  RegistrarActionResponseSchema,
  type ApplicationCreated,
  type BoardEntryWire,
  type ElectionDetail,
  type IdentityInput,
  type PasskeyRegisterOptionsResponse,
  type PasskeyRegisterVerifyResponse,
  type PassphraseChallengeRequired,
  type PassphraseKey,
  type PassphraseProof,
  type RegistrarActionResponse,
  type RegistrationResponseJson,
} from '@vs/shared';
import { demoDb, superuserUrlFor, underHarness } from '@vs/test-harness/env';
import { VirtualAuthenticator } from '@vs/virtual-authenticator';
import {
  buildCastRequest,
  castChallengeFor,
  castToAllTiers,
  createVotingKey,
  loadBallotContext,
  prepareBallot,
  TIER_ROLES,
  type RetrySchedule,
  type VotingClientEnv,
} from '@vs/voting-client';
import {
  plainIdentity,
  RP_ID,
  startCluster,
  WEB_ORIGIN,
  type E2eCluster,
  type HttpResult,
} from '../src/harness.js';

type CreationOptions = Parameters<VirtualAuthenticator['createCredential']>[0];
type RequestOptions = Parameters<VirtualAuthenticator['getAssertion']>[0];

// June 2026 in America/Chicago: far from either January 1st.
const START_AT = new Date('2026-06-15T17:00:00.000Z');
const Y = 2026;
const ALL_TIERS = ['federal', 'aurora', 'borealis', 'pine', 'cedar', 'harbor'] as const;
const FOLLOWERS = ['aurora', 'borealis', 'pine', 'cedar', 'harbor'] as const;
const MINUTE = 60_000;
const DAY = 86_400_000;
const E26 = 'e2e-passphrase-2026';
const CHALLENGE_PATH = '/passkeys/register/passphrase-challenge';
const OPTIONS_PATH = '/passkeys/register/options';
const LONG_CODE_RE =
  /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;
const SHORT_CODE_RE = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const FAST_RETRY: RetrySchedule = {
  delaysMs: [100, 200, 400],
  maxAttempts: 4,
  maxRetryAfterMs: 1_000,
  timeoutMs: 15_000,
};

let c: E2eCluster;
const logLines: string[] = [];
/** Every answer body this file received (the salt scan, test 9). */
const answers: { path: string; status: number; text: string }[] = [];
/** Every secret this file made or was handed: none may appear in any tier's log. */
const secrets: string[] = [];
/** Every passphrase key this file filed: its salt may appear only in a challenge answer. */
const filedSalts: string[] = [];

// ---- small helpers ----

function expectError(res: HttpResult, status: number, error: string): void {
  assert.equal(
    res.status,
    status,
    `expected ${status} ${error}, got ${res.status} ${JSON.stringify(res.body)}`,
  );
  assert.equal((res.body as { error?: string }).error, error, JSON.stringify(res.body));
}

function expectOk(res: HttpResult, status = 200): void {
  assert.equal(res.status, status, JSON.stringify(res.body));
}

/** c.request, recording the answer for the salt scan. */
async function req<T = unknown>(
  tierId: string,
  method: 'GET' | 'POST',
  path: string,
  options: { body?: unknown; token?: string } = {},
): Promise<HttpResult<T>> {
  const res = await c.request<T>(tierId, method, path, options);
  answers.push({ path, status: res.status, text: JSON.stringify(res.body) });
  return res;
}

function newAuthenticator(): VirtualAuthenticator {
  return new VirtualAuthenticator({ origin: WEB_ORIGIN, rpId: RP_ID });
}

const identities = new Map<string, TierIdentity>();
async function identityOf(tierId: string): Promise<TierIdentity> {
  let known = identities.get(tierId);
  if (known === undefined) {
    known = await c.identity(tierId);
    identities.set(tierId, known);
  }
  return known;
}

function pineIdentity(index: number): IdentityInput {
  return plainIdentity(regularIdentity(layoutOfCounty(c.cfg, 'pine'), 'pine', index));
}

function canonical(code: string): string {
  const out = parseEnrollmentCode(code);
  assert.ok(out, 'a well-formed code');
  return out;
}

/** A person's passphrase and the key their browser filed with an application. */
interface Passphrase {
  passphrase: string;
  key: PassphraseKey;
}

/** What the website does on "Your details": a random salt, Argon2id at the full parameters. */
async function choosePassphrase(passphrase: string): Promise<Passphrase> {
  const salt = randomBytes(16);
  const publicKey = await passphraseKeyFor(passphrase, salt, PASSPHRASE_KDF, { mode: 'sync' });
  const key: PassphraseKey = {
    publicKey: bytesToB64u(publicKey),
    kdf: { ...PASSPHRASE_KDF, salt: bytesToB64u(salt) },
  };
  const seed = derivePassphraseSeed(passphrase, salt, PASSPHRASE_KDF);
  secrets.push(passphrase, bytesToHex(seed), bytesToB64u(seed), key.publicKey, key.kdf.salt);
  seed.fill(0);
  filedSalts.push(key.kdf.salt);
  return { passphrase, key };
}

async function apply(
  identity: IdentityInput,
  key: PassphraseKey | null,
  registrationYear?: number,
): Promise<ApplicationCreated> {
  const res = await req('pine', 'POST', '/applications', {
    body: {
      countyId: 'pine',
      identity,
      ...(registrationYear !== undefined ? { registrationYear } : {}),
      ...(key !== null ? { passphraseKey: key } : {}),
    },
  });
  expectOk(res, 201);
  const created = ApplicationCreatedSchema.parse(res.body);
  secrets.push(created.statusToken);
  return created;
}

async function login(tierId: string, va: VirtualAuthenticator): Promise<string> {
  const res = await loginAttempt(tierId, va);
  expectOk(res);
  const token = LoginVerifyResponseSchema.parse(res.body).token;
  secrets.push(token);
  return token;
}

async function loginAttempt(tierId: string, va: VirtualAuthenticator): Promise<HttpResult> {
  const optionsRes = await req(tierId, 'POST', '/login/options', { body: {} });
  expectOk(optionsRes);
  const options = LoginOptionsResponseSchema.parse(optionsRes.body);
  return req(tierId, 'POST', '/login/verify', {
    body: {
      challengeId: options.challengeId,
      response: va.getAssertion(options.options as unknown as RequestOptions),
    },
  });
}

async function verify(
  tierId: string,
  va: VirtualAuthenticator,
  options: PasskeyRegisterOptionsResponse,
): Promise<PasskeyRegisterVerifyResponse> {
  const res = await req(tierId, 'POST', '/passkeys/register/verify', {
    body: {
      challengeId: options.challengeId,
      response: va.createCredential(options.options as unknown as CreationOptions),
    },
  });
  expectOk(res);
  return PasskeyRegisterVerifyResponseSchema.parse(res.body);
}

/** A staff or legacy enrollment: the code alone. */
async function enrollWithCodeAlone(
  tierId: string,
  va: VirtualAuthenticator,
  code: string,
): Promise<PasskeyRegisterVerifyResponse> {
  const res = await req(tierId, 'POST', OPTIONS_PATH, { body: { enrollmentCode: code } });
  expectOk(res);
  return verify(tierId, va, PasskeyRegisterOptionsResponseSchema.parse(res.body));
}

function challengeFor(tierId: string, code: string): Promise<HttpResult> {
  return req(tierId, 'POST', CHALLENGE_PATH, { body: { enrollmentCode: code } });
}

/** The county's challenge for a code that needs the passphrase (asserting it does). */
async function requiredChallenge(
  tierId: string,
  code: string,
): Promise<PassphraseChallengeRequired> {
  const res = await challengeFor(tierId, code);
  expectOk(res);
  const parsed = PassphraseChallengeResponseSchema.parse(res.body);
  assert.equal(parsed.format, PASSPHRASE_CHALLENGE_FORMAT);
  assert.equal(parsed.countyId, tierId);
  assert.equal(parsed.passphraseRequired, true, 'this code needs the passphrase');
  if (!parsed.passphraseRequired) throw new Error('unreachable');
  secrets.push(parsed.challenge, parsed.challengeId);
  return parsed;
}

/** The browser's proof: Argon2id with the county's salt and parameters, then the signature. */
async function prove(
  passphrase: string,
  challenge: PassphraseChallengeRequired,
  code: string,
  tamper: Partial<EnrollProofInput> = {},
): Promise<PassphraseProof> {
  const { salt, ...params } = challenge.kdf;
  const signature = await provePassphrase(
    passphrase,
    b64uToBytes(salt, 16),
    params,
    {
      countyId: challenge.countyId,
      challengeId: challenge.challengeId,
      challenge: b64uToBytes(challenge.challenge, 32),
      expiresAtMs: Date.parse(challenge.expiresAt),
      canonicalCode: canonical(code),
      ...tamper,
    },
    { mode: 'sync' },
  );
  const proof = {
    challengeId: challenge.challengeId,
    challenge: challenge.challenge,
    signature: bytesToB64u(signature),
  };
  secrets.push(proof.signature);
  return proof;
}

function optionsWithProof(
  tierId: string,
  code: string,
  proof: PassphraseProof | null,
): Promise<HttpResult> {
  return req(tierId, 'POST', OPTIONS_PATH, {
    body:
      proof === null ? { enrollmentCode: code } : { enrollmentCode: code, passphraseProof: proof },
  });
}

/** The passkey step on the website: challenge, the passphrase proof, options, the ceremony. */
async function enrollWithPassphrase(
  tierId: string,
  va: VirtualAuthenticator,
  code: string,
  passphrase: string,
): Promise<PasskeyRegisterVerifyResponse> {
  const challenge = await requiredChallenge(tierId, code);
  const res = await optionsWithProof(tierId, code, await prove(passphrase, challenge, code));
  expectOk(res);
  return verify(tierId, va, PasskeyRegisterOptionsResponseSchema.parse(res.body));
}

async function expectMismatch(res: HttpResult): Promise<void> {
  expectError(res, 400, 'passphrase_mismatch');
  // The one generic answer: it never says what failed.
  assert.deepEqual(res.body, {
    error: 'passphrase_mismatch',
    message: PASSPHRASE_MISMATCH_MESSAGE,
  });
}

// ---- staff ----

let registrarVa: VirtualAuthenticator | null = null;
let adminVa: VirtualAuthenticator | null = null;

/** A fresh registrar session each time (the clock jumps 14 days in test 5). */
async function registrarToken(): Promise<string> {
  if (registrarVa === null) {
    const { code } = await c.bootstrapRegistrar('pine');
    secrets.push(code, canonical(code));
    registrarVa = newAuthenticator();
    assert.equal((await enrollWithCodeAlone('pine', registrarVa, code)).role, 'registrar');
  }
  return login('pine', registrarVa);
}

async function adminToken(): Promise<string> {
  if (adminVa === null) {
    const { code } = await c.bootstrapAdmin();
    secrets.push(code, canonical(code));
    adminVa = newAuthenticator();
    assert.equal((await enrollWithCodeAlone('federal', adminVa, code)).role, 'admin');
  }
  return login('federal', adminVa);
}

async function registrarPost(
  applicationId: string,
  action: 'approve' | 'enrollment-code' | 'recovery' | 'recover-account',
  body: unknown,
): Promise<HttpResult> {
  return req('pine', 'POST', `/registrar/applications/${applicationId}/${action}`, {
    body,
    token: await registrarToken(),
  });
}

async function registrarAction(
  applicationId: string,
  action: 'approve' | 'enrollment-code' | 'recovery',
  body: unknown,
): Promise<RegistrarActionResponse> {
  const res = await registrarPost(applicationId, action, body);
  expectOk(res);
  const parsed = RegistrarActionResponseSchema.parse(res.body);
  if (parsed.enrollmentCode !== null) {
    secrets.push(parsed.enrollmentCode.code, canonical(parsed.enrollmentCode.code));
  }
  return parsed;
}

/** Approve with the new site's opt-in: a registered voter with a key gets a 16-character code. */
async function approveLong(applicationId: string): Promise<{ code: string; expiresAt: string }> {
  const approved = await registrarAction(applicationId, 'approve', { acceptLongCodes: true });
  assert.equal(approved.application.status, 'registered');
  assert.ok(approved.enrollmentCode, 'a code for the new account');
  assert.match(approved.enrollmentCode.code, LONG_CODE_RE);
  return approved.enrollmentCode;
}

async function admin(path: string, body: unknown = {}): Promise<HttpResult> {
  return req('federal', 'POST', path, { body, token: await adminToken() });
}

async function adminOk(path: string, body: unknown = {}, status = 200): Promise<ElectionDetail> {
  const res = await admin(path, body);
  expectOk(res, status);
  return ElectionDetailSchema.parse(res.body);
}

async function runFollowers(): Promise<void> {
  for (const id of FOLLOWERS) await c.tier(id).runOnce();
}

// ---- database reads (superuser; assertions only) ----

interface CodeRow {
  id: string;
  attempts: number;
  proof_failures: number;
  code_hash_version: number;
  passphrase_key_id: string | null;
  used_at: Date | null;
  superseded_at: Date | null;
  expires_at: Date;
  created_at: Date;
  purpose: string;
}

async function codeRow(code: string): Promise<CodeRow> {
  const pine = await identityOf('pine');
  const rows = await c.sql<CodeRow>(
    'pine',
    `SELECT id, attempts, proof_failures, code_hash_version, passphrase_key_id, used_at,
            superseded_at, expires_at, created_at, purpose
       FROM enrollment_codes WHERE code_hash = $1`,
    [Buffer.from(pine.enrollmentCodeHash(canonical(code)))],
  );
  assert.equal(rows.length, 1, 'the code is stored under its keyed (v2) hash');
  return rows[0]!;
}

async function keyIdOf(applicationId: string): Promise<string | null> {
  const rows = await c.sql<{ passphrase_key_id: string | null }>(
    'pine',
    'SELECT passphrase_key_id FROM applications WHERE id = $1',
    [applicationId],
  );
  return rows[0]?.passphrase_key_id ?? null;
}

async function countWhere(sql: string, values: unknown[]): Promise<number> {
  const rows = await c.sql<{ n: string }>('pine', sql, values);
  return Number(rows[0]?.n ?? -1);
}

async function boardEntries(tierId: string): Promise<BoardEntryWire[]> {
  const out: BoardEntryWire[] = [];
  let after = 0;
  for (;;) {
    const res = await req(tierId, 'GET', `/board?after=${after}&limit=500`);
    expectOk(res);
    const page = BoardPageSchema.parse(res.body);
    out.push(...page.entries);
    const last = page.entries.at(-1);
    if (last === undefined || page.entries.length < 500) return out;
    after = last.seq;
  }
}

async function voterEnrollEntries(): Promise<number> {
  return (await boardEntries('pine')).filter(
    (e) =>
      e.entryType === 'credential_enroll' &&
      JSON.stringify(e.body) ===
        JSON.stringify({ countyId: 'pine', role: 'voter', via: 'enrollment_code' }),
  ).length;
}

// ---- voting (the website's voting client) ----

function votingEnv(): VotingClientEnv {
  return {
    cfg: c.cfg,
    tierUrl: (id) => c.baseUrl(id),
    fetch: async (url, init) => {
      const res = await fetch(url, init);
      answers.push({ path: String(url), status: res.status, text: await res.clone().text() });
      return res;
    },
    headers: { origin: WEB_ORIGIN },
  };
}

async function openElection(electionId: string): Promise<void> {
  await adminOk('/elections', { electionId }, 201);
  await adminOk(`/elections/${electionId}/start-ceremony`);
  for (const t of listTrustees(c.cfg)) {
    await adminOk(
      `/elections/${electionId}/trustees`,
      generateTrusteeKey(electionId, t.id).json,
      201,
    );
  }
  await adminOk(
    `/elections/${electionId}/finalize`,
    {
      opensAt: c.clock.now().toISOString(),
      closesAt: new Date(c.clock.now().getTime() + DAY).toISOString(),
    },
    201,
  );
  await adminOk(`/elections/${electionId}/open`);
  await runFollowers();
}

async function vote(loginVa: VirtualAuthenticator, electionId: string): Promise<void> {
  const token = await login('pine', loginVa);
  const who = { countyId: 'pine', electionId, token };
  const ctx = await loadBallotContext(votingEnv(), who);
  const voteVa = newAuthenticator();
  const created = await createVotingKey(votingEnv(), {
    ...who,
    create: async (options) =>
      voteVa.createCredential(
        options as unknown as CreationOptions,
      ) as unknown as RegistrationResponseJson,
  });
  assert.equal(created.ready, true);
  const choices: Record<string, string> = {};
  for (const contest of ctx.contests) choices[contest.contestId] = contest.options[0]!.optionId;
  const prepared = prepareBallot(ctx, { seq: ctx.nextSeq, choices });
  const r = voteVa.signChallenge(castChallengeFor(prepared), {
    rpId: RP_ID,
    credentialId: created.credentialId,
  });
  const outcome = await castToAllTiers(
    votingEnv(),
    buildCastRequest(prepared, {
      credentialId: r.id,
      authenticatorData: r.response.authenticatorData,
      clientDataJSON: r.response.clientDataJSON,
      signature: r.response.signature,
    }),
    { schedule: FAST_RETRY },
  );
  for (const role of TIER_ROLES) {
    assert.equal(outcome.lines[role].state, 'confirmed', `${role}: ${JSON.stringify(outcome)}`);
  }
}

/** A random canonical 12-character code (a hand-made v1 row in test 7). */
function randomShortCode(): string {
  let out = '';
  for (const b of nodeRandomBytes(12)) out += CROCKFORD[b % 32];
  return out;
}

// ---- shared between the numbered tests ----

const voterA = {
  pp: null as Passphrase | null,
  applicationId: '',
  code: '',
  phone: null as VirtualAuthenticator | null,
};

describe(
  'the enrollment passphrase end to end',
  { skip: underHarness() ? false : 'npm test only' },
  () => {
    before(
      async () => {
        c = await startCluster({
          startAt: START_AT,
          env: { DEMO_YEAR_ENABLED: 'true', LOG_LEVEL: 'debug' },
          logSink: (text) => logLines.push(text),
        });
      },
      { timeout: 120_000 },
    );
    after(async () => {
      await c?.close();
    });

    test('0. the registrar and the election admin enroll with staff codes alone; an election opens', async () => {
      // Staff codes are 12 characters and need no passphrase (the county says so).
      const { code } = await c.bootstrapRegistrar('pine');
      secrets.push(code, canonical(code));
      assert.match(code, SHORT_CODE_RE);
      const res = await challengeFor('pine', code);
      expectOk(res);
      assert.deepEqual(res.body, {
        format: PASSPHRASE_CHALLENGE_FORMAT,
        countyId: 'pine',
        passphraseRequired: false,
      });
      registrarVa = newAuthenticator();
      assert.equal((await enrollWithCodeAlone('pine', registrarVa, code)).role, 'registrar');
      await registrarToken();
      await adminToken();
      await openElection(E26);
    });

    test(
      '1. S51: an intercepted code without the passphrase is refused',
      { timeout: 60_000 },
      async () => {
        voterA.pp = await choosePassphrase('copper lantern meadow river');
        const app = await apply(pineIdentity(20), voterA.pp.key);
        voterA.applicationId = app.applicationId;
        const keyId = await keyIdOf(app.applicationId);
        assert.ok(keyId, 'the application holds the passphrase key');
        const stored = await c.sql<{ public_key: Buffer; salt: Buffer; memory_kib: number }>(
          'pine',
          'SELECT public_key, salt, memory_kib FROM passphrase_keys WHERE id = $1',
          [keyId],
        );
        assert.equal(bytesToB64u(stored[0]!.public_key), voterA.pp.key.publicKey);
        assert.equal(bytesToB64u(stored[0]!.salt), voterA.pp.key.kdf.salt);
        assert.equal(stored[0]!.memory_kib, PASSPHRASE_KDF.memoryKiB);

        const issued = await approveLong(app.applicationId);
        voterA.code = issued.code;
        // A mailed letter: 16 characters, 14 days, keyed (v2) hash, bound to the application's key.
        assert.equal(Date.parse(issued.expiresAt) - c.clock.now().getTime() > 13.9 * DAY, true);
        const row = await codeRow(issued.code);
        assert.equal(row.code_hash_version, 2);
        assert.equal(row.passphrase_key_id, keyId);
        assert.equal(row.expires_at.getTime() - row.created_at.getTime(), 14 * DAY);

        // The thief has the letter only: options without a proof -> passphrase_required, nothing
        // written (no WebAuthn challenge, no proof challenge, no attempt counted).
        expectError(await optionsWithProof('pine', issued.code, null), 400, 'passphrase_required');
        assert.equal(
          await countWhere(
            'SELECT count(*) AS n FROM webauthn_challenges WHERE enrollment_code_id = $1',
            [row.id],
          ),
          0,
        );
        assert.equal(
          await countWhere(
            'SELECT count(*) AS n FROM enrollment_proof_challenges WHERE enrollment_code_id = $1',
            [row.id],
          ),
          0,
        );
        // A guessed passphrase: the county's generic answer, counted against the code only.
        const challenge = await requiredChallenge('pine', issued.code);
        assert.equal(challenge.kdf.salt, voterA.pp.key.kdf.salt);
        assert.equal(Date.parse(challenge.expiresAt) - c.clock.now().getTime() <= 120_000, true);
        await expectMismatch(
          await optionsWithProof(
            'pine',
            issued.code,
            await prove('copper lantern meadow rivers', challenge, issued.code),
          ),
        );
        const after1 = await codeRow(issued.code);
        assert.equal(after1.proof_failures, 1);
        assert.equal(after1.attempts, 0, 'a wrong passphrase spends no WebAuthn attempt');
        assert.equal(after1.superseded_at, null);
        assert.equal(
          await countWhere(
            'SELECT count(*) AS n FROM webauthn_challenges WHERE enrollment_code_id = $1',
            [row.id],
          ),
          0,
        );
      },
    );

    test(
      '2. the right passphrase enrolls; the voter logs in and votes',
      { timeout: 120_000 },
      async () => {
        assert.ok(voterA.pp);
        const before = await voterEnrollEntries();
        voterA.phone = newAuthenticator();
        // Extra spaces don't matter (normalization); the case does (test 1's near miss was refused).
        const enrolled = await enrollWithPassphrase(
          'pine',
          voterA.phone,
          voterA.code,
          '  copper   lantern meadow river ',
        );
        assert.equal(enrolled.role, 'voter');
        assert.equal(enrolled.via, 'enrollment_code');
        assert.equal(await voterEnrollEntries(), before + 1, 'one credential_enroll entry');
        const row = await codeRow(voterA.code);
        assert.ok(row.used_at, 'the code is used');
        assert.equal(row.attempts, 1);
        // A used code releases nothing.
        expectError(await challengeFor('pine', voterA.code), 400, 'invalid_code');
        await vote(voterA.phone, E26);
        await adminOk(`/elections/${E26}/close`, { confirm: true });
        await runFollowers();
      },
    );

    test(
      '3. S51/S52: five wrong proofs cancel the code; a new code works with the right passphrase',
      { timeout: 120_000 },
      async () => {
        const pp = await choosePassphrase('violet harbor anchor stone');
        const app = await apply(pineIdentity(21), pp.key);
        const first = await approveLong(app.applicationId);
        const answers5: unknown[] = [];
        for (let i = 0; i < 5; i++) {
          const challenge = await requiredChallenge('pine', first.code);
          const proof = await prove(`violet harbor anchor stone ${i}`, challenge, first.code);
          // The 5th (cancelling) proof runs while another transaction holds the application with
          // the lock every registrar action takes (FOR NO KEY UPDATE): the cancellation event's
          // foreign-key check must not wait for it (with FOR UPDATE the two could deadlock).
          const holder =
            i === 4
              ? new pg.Client({ connectionString: superuserUrlFor(demoDb('pine').database) })
              : null;
          if (holder !== null) {
            await holder.connect();
            await holder.query('BEGIN');
            await holder.query('SELECT id FROM applications WHERE id = $1 FOR NO KEY UPDATE', [
              app.applicationId,
            ]);
          }
          let res: HttpResult;
          let timer: NodeJS.Timeout | undefined;
          try {
            res = await Promise.race([
              optionsWithProof('pine', first.code, proof),
              new Promise<never>((_, reject) => {
                timer = setTimeout(
                  () => reject(new Error('the 5th proof waited for the lock')),
                  10_000,
                );
              }),
            ]);
          } finally {
            clearTimeout(timer);
            if (holder !== null) {
              await holder.query('ROLLBACK');
              await holder.end();
            }
          }
          await expectMismatch(res);
          answers5.push(res.body);
          const row = await codeRow(first.code);
          assert.equal(row.proof_failures, i + 1);
          assert.equal(row.attempts, 0);
          assert.equal(row.superseded_at !== null, i === 4, `cancelled only at the 5th (${i + 1})`);
        }
        // The 5th answer is the same as the first four.
        for (const a of answers5) assert.deepEqual(a, answers5[0]);
        // Cancelled: neither route knows the code any more (no salt released).
        expectError(await challengeFor('pine', first.code), 400, 'invalid_code');
        expectError(await optionsWithProof('pine', first.code, null), 400, 'invalid_code');
        // Attributable, with no secret: one event on the application, by the county.
        const events = await c.sql<{
          status: string;
          reason: string;
          actor: string;
          registrar_id: string | null;
        }>(
          'pine',
          `SELECT status, reason, actor, registrar_id FROM application_events
          WHERE application_id = $1 AND action = 'enrollment_code_cancelled'`,
          [app.applicationId],
        );
        assert.deepEqual(events, [
          {
            status: 'registered',
            reason: 'passphrase_failures',
            actor: 'county',
            registrar_id: null,
          },
        ]);
        // The registrar issues a new letter (the old site's body is refused: it can't show it).
        expectError(
          await registrarPost(app.applicationId, 'enrollment-code', {}),
          409,
          'long_code_not_accepted',
        );
        const second = await registrarAction(app.applicationId, 'enrollment-code', {
          acceptLongCodes: true,
        });
        assert.ok(second.enrollmentCode);
        assert.match(second.enrollmentCode.code, LONG_CODE_RE);
        const va = newAuthenticator();
        const enrolled = await enrollWithPassphrase(
          'pine',
          va,
          second.enrollmentCode.code,
          pp.passphrase,
        );
        assert.equal(enrolled.role, 'voter');
        await login('pine', va);
      },
    );

    test('4. S54: replayed and re-pointed proofs are refused', { timeout: 120_000 }, async () => {
      const ppC = await choosePassphrase('maple quartz falcon dune');
      const ppD = await choosePassphrase('ember glacier tulip orbit');
      const appC = await apply(pineIdentity(22), ppC.key);
      const appD = await apply(pineIdentity(23), ppD.key);
      const codeC = (await approveLong(appC.applicationId)).code;
      const codeD = (await approveLong(appD.applicationId)).code;

      // D's challenge and proof sent with code C: not C's challenge -> refused, D's row untouched.
      const chD = await requiredChallenge('pine', codeD);
      const proofD = await prove(ppD.passphrase, chD, codeD);
      expectError(
        await optionsWithProof('pine', codeC, proofD),
        400,
        'passphrase_challenge_invalid',
      );
      const dRows = await c.sql<{ used_at: Date | null }>(
        'pine',
        'SELECT used_at FROM enrollment_proof_challenges WHERE id = $1',
        [chD.challengeId],
      );
      assert.deepEqual(dRows, [{ used_at: null }]);
      assert.equal((await codeRow(codeC)).proof_failures, 0);

      // The right passphrase, signed for another code / another county / another expiry, on C's
      // own challenge: a wrong proof, counted.
      const tampers: ((ch: PassphraseChallengeRequired) => Partial<EnrollProofInput>)[] = [
        () => ({ canonicalCode: canonical(codeD) }),
        () => ({ countyId: 'cedar' }),
        (ch) => ({ expiresAtMs: Date.parse(ch.expiresAt) + 1 }),
      ];
      for (const tamper of tampers) {
        const ch = await requiredChallenge('pine', codeC);
        await expectMismatch(
          await optionsWithProof('pine', codeC, await prove(ppC.passphrase, ch, codeC, tamper(ch))),
        );
      }
      assert.equal((await codeRow(codeC)).proof_failures, 3);

      // A signature for an older challenge: a new challenge replaces it (one open per code), so the
      // old one is unknown; its signature on the new challenge's bytes does not verify.
      const old = await requiredChallenge('pine', codeC);
      const oldProof = await prove(ppC.passphrase, old, codeC);
      const fresh = await requiredChallenge('pine', codeC);
      expectError(
        await optionsWithProof('pine', codeC, oldProof),
        400,
        'passphrase_challenge_invalid',
      );
      await expectMismatch(
        await optionsWithProof('pine', codeC, {
          challengeId: fresh.challengeId,
          challenge: fresh.challenge,
          signature: oldProof.signature,
        }),
      );
      assert.equal((await codeRow(codeC)).proof_failures, 4);

      // A good proof works once; the same proof again is a spent challenge (not counted).
      const good = await requiredChallenge('pine', codeC);
      const goodProof = await prove(ppC.passphrase, good, codeC);
      const started = await optionsWithProof('pine', codeC, goodProof);
      expectOk(started);
      expectError(
        await optionsWithProof('pine', codeC, goodProof),
        400,
        'passphrase_challenge_invalid',
      );
      assert.equal((await codeRow(codeC)).proof_failures, 4);
      // The refused replay changed nothing else: the first answer's ceremony still completes.
      const vaC = newAuthenticator();
      const startedOptions = PasskeyRegisterOptionsResponseSchema.parse(started.body);
      assert.equal((await verify('pine', vaC, startedOptions)).role, 'voter');
      await login('pine', vaC);

      // A pine code at another county is simply unknown there (the salt stays at pine).
      expectError(await challengeFor('cedar', codeD), 400, 'invalid_code');
      // D's untouched challenge still works for D.
      const okD = await optionsWithProof('pine', codeD, proofD);
      expectOk(okD);
      assert.equal(
        (
          await verify(
            'pine',
            newAuthenticator(),
            PasskeyRegisterOptionsResponseSchema.parse(okD.body),
          )
        ).role,
        'voter',
      );
    });

    test(
      '5. the salt is never released without a valid usable code',
      { timeout: 60_000 },
      async () => {
        const made = randomShortCode() + 'ABCD';
        for (const code of [
          `${made.slice(0, 4)}-${made.slice(4, 8)}-${made.slice(8, 12)}-${made.slice(12, 16)}`, // unknown
          voterA.code, // used
          'ABCD-EFGH-JKMN-PQR', // malformed (15)
        ]) {
          const res = await challengeFor('pine', code);
          expectError(res, 400, 'invalid_code');
          assert.deepEqual(Object.keys(res.body as object).sort(), ['error', 'message']);
        }
        // An expired letter (14 days and a minute later).
        const pp = await choosePassphrase('saffron delta bramble kite');
        const app = await apply(pineIdentity(24), pp.key);
        const { code } = await approveLong(app.applicationId);
        c.clock.advance(14 * DAY + MINUTE);
        expectError(await challengeFor('pine', code), 400, 'invalid_code');
        expectError(await optionsWithProof('pine', code, null), 400, 'invalid_code');
      },
    );

    test('6. a legacy registration (no passphrase key) enrolls with its 12-character code alone', async () => {
      const app = await apply(pineIdentity(25), null);
      assert.equal(await keyIdOf(app.applicationId), null);
      // The old site's body.
      const approved = await registrarAction(app.applicationId, 'approve', {});
      assert.ok(approved.enrollmentCode);
      assert.match(approved.enrollmentCode.code, SHORT_CODE_RE);
      const row = await codeRow(approved.enrollmentCode.code);
      assert.equal(row.code_hash_version, 2);
      assert.equal(row.passphrase_key_id, null);
      assert.equal(row.expires_at.getTime() - row.created_at.getTime(), 15 * MINUTE);
      const res = await challengeFor('pine', approved.enrollmentCode.code);
      expectOk(res);
      assert.deepEqual(res.body, {
        format: PASSPHRASE_CHALLENGE_FORMAT,
        countyId: 'pine',
        passphraseRequired: false,
      });
      const va = newAuthenticator();
      const enrolled = await enrollWithCodeAlone('pine', va, approved.enrollmentCode.code);
      assert.equal(enrolled.role, 'voter');
      assert.equal(enrolled.via, 'enrollment_code');
      await login('pine', va);
    });

    test('7. S53: a stolen copy of the code table cannot be checked without the tier key; v1 rows still work until they expire', async () => {
      const pine = await identityOf('pine');
      const cedar = await identityOf('cedar');
      // A live letter and a live office code, read as the database superuser would copy them.
      const ppG = await choosePassphrase('tundra violin pepper canyon');
      const appG = await apply(pineIdentity(26), ppG.key);
      const longCode = canonical((await approveLong(appG.applicationId)).code);
      const appS = await apply(pineIdentity(27), null);
      const shortIssued = await registrarAction(appS.applicationId, 'approve', {});
      assert.ok(shortIssued.enrollmentCode);
      const shortCode = canonical(shortIssued.enrollmentCode.code);
      const otherSeed = randomBytes(32);
      for (const known of [longCode, shortCode]) {
        const rows = await c.sql<{ code_hash: Buffer }>(
          'pine',
          'SELECT code_hash FROM enrollment_codes WHERE code_hash = $1',
          [Buffer.from(pine.enrollmentCodeHash(known))],
        );
        assert.equal(rows.length, 1);
        const stored = bytesToHex(rows[0]!.code_hash);
        const guesses = [
          sha256(utf8Encode(known)), // plain SHA-256
          sha256(concatBytes(lpUtf8('vs/enrollment-code/v1'), utf8Encode(known))), // the v1 hash
          keyedEnrollmentCodeHash(
            deriveTierSubkey(otherSeed, KEY_TAGS.enrollmentCodeHash, 'pine'),
            known,
          ),
          cedar.enrollmentCodeHash(known), // another tier's key
        ];
        for (const g of guesses) assert.notEqual(bytesToHex(g), stored);
        assert.equal(
          bytesToHex(pine.enrollmentCodeHash(known)),
          stored,
          'only the tier key matches',
        );
      }
      // The server's own v1 function (12 characters only) gives the v1 guess above too.
      assert.notEqual(
        bytesToHex(hashEnrollmentCode(shortCode)),
        bytesToHex(pine.enrollmentCodeHash(shortCode)),
      );

      // Codes issued before the deploy (v1, unkeyed) keep working until used or expired.
      const principal = await c.sql<{ principal_id: string }>(
        'pine',
        'SELECT principal_id FROM applications WHERE id = $1',
        [appS.applicationId],
      );
      const principalId = principal[0]!.principal_id;
      const now = c.clock.now();
      const v1Live = randomShortCode();
      const v1Expiring = randomShortCode();
      secrets.push(v1Live, v1Expiring);
      for (const [code, ttl] of [
        [v1Live, 15 * MINUTE],
        [v1Expiring, 2 * MINUTE],
      ] as const) {
        await c.sql(
          'pine',
          `INSERT INTO enrollment_codes (id, principal_id, code_hash, purpose, created_at, expires_at)
           VALUES (gen_random_uuid(), $1, $2, 'initial', $3, $4)`,
          [principalId, Buffer.from(hashEnrollmentCode(code)), now, new Date(now.getTime() + ttl)],
        );
      }
      const display = (k: string): string => `${k.slice(0, 4)}-${k.slice(4, 8)}-${k.slice(8)}`;
      const res = await challengeFor('pine', display(v1Live));
      expectOk(res);
      assert.equal((res.body as { passphraseRequired: boolean }).passphraseRequired, false);
      const va = newAuthenticator();
      assert.equal((await enrollWithCodeAlone('pine', va, display(v1Live))).role, 'voter');
      c.clock.advance(3 * MINUTE);
      expectError(await challengeFor('pine', display(v1Expiring)), 400, 'invalid_code');
      expectError(await optionsWithProof('pine', display(v1Expiring), null), 400, 'invalid_code');
      // Every code this run issued is keyed; only the two hand-made rows are v1.
      assert.equal(
        await countWhere(
          'SELECT count(*) AS n FROM enrollment_codes WHERE code_hash_version = 1',
          [],
        ),
        2,
      );
    });

    test(
      '8a. "Lost your passkey?": the recovery code needs the NEW passphrase',
      { timeout: 120_000 },
      async () => {
        assert.ok(voterA.pp && voterA.phone);
        // The voter re-proves the details with a fresh application and a new passphrase.
        const newPp = await choosePassphrase('harvest comet pebble lagoon');
        const fresh = await apply(pineIdentity(20), newPp.key);
        // The old site's body: refused before anything changes (the old passkey still logs in).
        expectError(
          await registrarPost(fresh.applicationId, 'recover-account', { identityReverified: true }),
          409,
          'long_code_not_accepted',
        );
        await login('pine', voterA.phone);
        const res = await registrarPost(fresh.applicationId, 'recover-account', {
          identityReverified: true,
          acceptLongCodes: true,
        });
        expectOk(res);
        const recovered = RecoverAccountResponseSchema.parse(res.body);
        assert.equal(recovered.outcome, 'recovered');
        assert.ok(recovered.enrollmentCode);
        const code = recovered.enrollmentCode.code;
        secrets.push(code, canonical(code));
        assert.match(code, LONG_CODE_RE);
        assert.equal(recovered.enrollmentCode.purpose, 'recovery');
        assert.equal((await codeRow(code)).passphrase_key_id, await keyIdOf(fresh.applicationId));
        expectError(await loginAttempt('pine', voterA.phone), 401, 'login_failed');

        // The forgotten (old) passphrase does not match the recovery code; the new one does.
        const challenge = await requiredChallenge('pine', code);
        assert.equal(challenge.kdf.salt, newPp.key.kdf.salt, "the fresh application's salt");
        await expectMismatch(
          await optionsWithProof('pine', code, await prove(voterA.pp.passphrase, challenge, code)),
        );
        const va = newAuthenticator();
        const enrolled = await enrollWithPassphrase('pine', va, code, newPp.passphrase);
        assert.equal(enrolled.via, 'recovery_code');
        await login('pine', va);
      },
    );

    test(
      "8b. a renewal without a passkey: its code needs the renewal's passphrase",
      { timeout: 180_000 },
      async () => {
        const old = await choosePassphrase('lichen marble orchard sail');
        const app2026 = await apply(pineIdentity(28), old.key);
        const unused = await approveLong(app2026.applicationId); // never enrolled

        // Start next year (no election is open: test 2 closed it).
        const started = await admin('/demo-year', { year: Y + 1, confirm: true });
        expectOk(started, 201);
        assert.equal(DemoYearStatusSchema.parse(started.body).currentYear, Y + 1);
        await runFollowers();
        await runFollowers();

        const renewedPp = await choosePassphrase('canvas thistle beacon prairie');
        const renewal = await apply(pineIdentity(28), renewedPp.key, Y + 1);
        const approved = await registrarAction(renewal.applicationId, 'approve', {
          acceptLongCodes: true,
        });
        assert.equal(approved.application.status, 'registered');
        assert.equal(approved.enrollmentCode, null, 'a renewal is linked to its account: no code');
        const view = await req(
          'pine',
          'GET',
          `/applications/${renewal.applicationId}/registration`,
          {
            token: renewal.statusToken,
          },
        );
        expectOk(view);
        const parsed = ApplicationRegistrationViewSchema.parse(view.body);
        assert.equal(parsed.account, 'renewal');
        assert.equal(parsed.passkeyEnrolled, false);

        // A code requested on either year's application needs the renewal's passphrase.
        const issued = await registrarAction(app2026.applicationId, 'enrollment-code', {
          acceptLongCodes: true,
        });
        assert.ok(issued.enrollmentCode);
        const code = issued.enrollmentCode.code;
        assert.equal((await codeRow(code)).passphrase_key_id, await keyIdOf(renewal.applicationId));
        expectError(await challengeFor('pine', unused.code), 400, 'invalid_code'); // superseded
        const challenge = await requiredChallenge('pine', code);
        assert.equal(challenge.kdf.salt, renewedPp.key.kdf.salt);
        await expectMismatch(
          await optionsWithProof('pine', code, await prove(old.passphrase, challenge, code)),
        );
        const va = newAuthenticator();
        assert.equal(
          (await enrollWithPassphrase('pine', va, code, renewedPp.passphrase)).role,
          'voter',
        );
        await login('pine', va);
      },
    );

    test('9. the salt is in no answer but its challenge; no tier logged a passphrase secret', async () => {
      assert.ok(filedSalts.length >= 8);
      let released = 0;
      for (const salt of filedSalts) {
        for (const a of answers) {
          if (!a.text.includes(salt)) continue;
          assert.equal(a.path, CHALLENGE_PATH, 'a salt appears only in a challenge answer');
          assert.equal(a.status, 200);
          released += 1;
        }
      }
      assert.ok(released > 10);
      // The challenge answers that refused carried no kdf at all.
      for (const a of answers.filter((x) => x.path === CHALLENGE_PATH && x.status !== 200)) {
        assert.equal(a.text.includes('"kdf"'), false);
      }

      const text = logLines.join('');
      assert.ok(logLines.length > 50, 'the tiers logged (LOG_LEVEL debug)');
      assert.ok(text.includes('passphrase proof refused'));
      assert.ok(text.includes('enrollment code cancelled'));
      assert.ok(secrets.length > 60);
      for (const value of secrets) {
        assert.equal(text.includes(value), false, 'a passphrase secret, code or token is in a log');
      }
    });
  },
);
