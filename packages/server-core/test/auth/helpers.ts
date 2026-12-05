// Shared setup for the authn tests: a pine county app on the throwaway county test database (or the
// federal app on the federal test database) with the auth extension, a controllable clock, and
// helpers that drive the HTTP ceremonies with the virtual authenticator.
import assert from 'node:assert/strict';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { b64uToBytes, bytesToB64u, ed25519PublicKey, randomBytes } from '@vs/crypto/ledger';
import { signEnrollProof } from '@vs/crypto/passphrase';
import {
  getTier,
  LoginVerifyResponseSchema,
  parseEnrollmentCode,
  PASSPHRASE_KDF,
  PassphraseChallengeResponseSchema,
  PasskeyRegisterOptionsResponseSchema,
  PasskeyRegisterVerifyResponseSchema,
  type EnrollmentPurpose,
  type JurisdictionsConfig,
  type LoginVerifyResponse,
  type PasskeyRegisterOptionsResponse,
  type PasskeyRegisterVerifyResponse,
  type PassphraseChallengeRequired,
  type PassphraseChallengeResponse,
  type PassphraseProof,
  type PrincipalRole,
} from '@vs/shared';
import { testDb } from '@vs/test-harness/env';
import { VirtualAuthenticator, type CeremonyOverrides } from '@vs/virtual-authenticator';
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { createAuthService, insertPassphraseKey } from '../../src/auth/index.js';
import {
  buildTierApp,
  createBoardStore,
  createTierContext,
  identityFromSecretKey,
  parseServerEnv,
  withTransaction,
  type AuthHooks,
  type AuthService,
  type BoardStore,
  type Pool,
  type ExtensionLogLevel,
  type TierContext,
  type TierIdentity,
} from '../../src/index.js';
import { resetTestDatabase } from '../helpers/db.js';
import { randomIdentity, repoConfig } from '../helpers/fixtures.js';

export const ORIGIN = 'http://localhost:5173';
export const RP_ID = 'localhost';
export const T0 = Date.parse('2026-12-01T12:00:00.000Z');

export class TestClock {
  ms = T0;
  now = (): Date => new Date(this.ms);
  advance(ms: number): void {
    this.ms += ms;
  }
}

export interface AuthApp {
  ctx: TierContext;
  auth: AuthService;
  app: FastifyInstance;
}

export interface LogLine {
  level: ExtensionLogLevel;
  message: string;
  data: Record<string, unknown> | undefined;
}

export interface AuthHarness extends AuthApp {
  /** Every ctx.log line of every app of this harness, in order. */
  logs: LogLine[];
  cfg: JurisdictionsConfig;
  pool: Pool;
  identity: TierIdentity;
  board: BoardStore;
  clock: TestClock;
  /**
   * Another app on the same database and clock (e.g. with different env settings). `appPool`
   * replaces the pool the app's context uses (e.g. a wrapper that pauses a transaction).
   */
  makeApp(env?: Record<string, string>, tierId?: string, appPool?: Pool): Promise<AuthApp>;
  close(): Promise<void>;
}

// Rate limits are lifted by default; the rate-limit tests build an app with the real limits.
const DEFAULT_ENV = { RATE_LIMIT_MULTIPLIER: '1000' };

/**
 * Default: the pine county app on the county test database (common migrations only). `tierId:
 * 'federal'` gives the federal app on the federal test database instead (election admins); `dirs`
 * replaces the migration directories (e.g. FEDERAL_MIGRATION_DIRS).
 */
export async function setupAuth(
  options: {
    tierId?: 'pine' | 'federal';
    dirs?: readonly string[];
    /** The tier's signing seed (default: random), e.g. to share the identity with the CLI. */
    secretKey?: Uint8Array;
    /** The tier's AuthHooks (e.g. a spy for onEnrollmentCodeCancelled). */
    hooks?: AuthHooks;
  } = {},
): Promise<AuthHarness> {
  const cfg = repoConfig();
  const mainTierId = options.tierId ?? 'pine';
  const kind = getTier(cfg, mainTierId).kind;
  const dbKind = kind === 'federal' ? 'federal' : 'county';
  const pool = await resetTestDatabase(dbKind, options.dirs);
  const identity =
    options.secretKey !== undefined
      ? identityFromSecretKey(mainTierId, kind, options.secretKey)
      : randomIdentity(mainTierId, kind);
  const board = createBoardStore(identity);
  const clock = new TestClock();
  const apps: FastifyInstance[] = [];
  const logs: LogLine[] = [];

  const makeApp = async (
    env: Record<string, string> = {},
    tierId: string = mainTierId,
    appPool: Pool = pool,
  ): Promise<AuthApp> => {
    const ctx = createTierContext({
      tier: getTier(cfg, tierId),
      jurisdictions: cfg,
      identity,
      pool: appPool,
      board,
      env: parseServerEnv({
        TIER_ID: tierId,
        DATABASE_URL: testDb(dbKind).app,
        ...DEFAULT_ENV,
        ...env,
      }),
      now: clock.now,
      log: (level, message, data) => logs.push({ level, message, data }),
    });
    const auth = createAuthService(ctx, options.hooks);
    const app = buildTierApp({
      tier: ctx.tier,
      jurisdictions: cfg,
      identity,
      pool: appPool,
      board,
      reconciler: null,
      logger: false,
      webMode: ctx.env.webMode,
      extensions: [auth.extension],
    });
    await app.ready();
    apps.push(app);
    return { ctx, auth, app };
  };

  const main = await makeApp();
  return {
    ...main,
    logs,
    cfg,
    pool,
    identity,
    board,
    clock,
    makeApp,
    async close() {
      for (const app of apps) await app.close();
      await pool.end();
    },
  };
}

export function newAuthenticator(
  options: { origin?: string; signCount?: 'zero' | 'increment' } = {},
): VirtualAuthenticator {
  return new VirtualAuthenticator({
    origin: options.origin ?? ORIGIN,
    signCount: options.signCount ?? 'zero',
  });
}

// ---- HTTP ----

export function post(
  app: FastifyInstance,
  url: string,
  body: unknown = {},
  token?: string,
  headers: Record<string, string> = {},
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'POST',
    url,
    payload: JSON.stringify(body),
    headers: {
      'content-type': 'application/json',
      ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
  });
}

export function get(
  app: FastifyInstance,
  url: string,
  token?: string,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'GET',
    url,
    headers: token !== undefined ? { authorization: `Bearer ${token}` } : {},
  });
}

export function expectError(res: LightMyRequestResponse, status: number, error: string): void {
  assert.equal(
    res.statusCode,
    status,
    `expected ${status} ${error}, got ${res.statusCode} ${res.body}`,
  );
  assert.equal((res.json() as { error: string }).error, error);
}

// ---- principals and codes (through the service API, as county registration will) ----

export async function newPrincipalWithCode(
  h: AuthApp,
  role: PrincipalRole = 'voter',
  purpose: EnrollmentPurpose = role === 'voter'
    ? 'initial'
    : role === 'admin'
      ? 'admin_bootstrap'
      : 'registrar_bootstrap',
): Promise<{ principalId: string; code: string; expiresAt: Date }> {
  return withTransaction(h.ctx.pool, async (client) => {
    const { principalId } = await h.auth.createPrincipal(client, { role });
    const issued = await h.auth.issueEnrollmentCode(client, { principalId, purpose });
    return { principalId, code: issued.code, expiresAt: issued.expiresAt };
  });
}

export async function issueCode(
  h: AuthApp,
  principalId: string,
  purpose: EnrollmentPurpose,
): Promise<string> {
  return withTransaction(h.ctx.pool, async (client) => {
    const issued = await h.auth.issueEnrollmentCode(client, { principalId, purpose });
    return issued.code;
  });
}

// ---- ceremonies ----

export async function registerOptions(
  app: FastifyInstance,
  input: { code: string } | { token: string },
): Promise<PasskeyRegisterOptionsResponse> {
  const res =
    'code' in input
      ? await post(app, '/passkeys/register/options', { enrollmentCode: input.code })
      : await post(app, '/passkeys/register/options', {}, input.token);
  assert.equal(res.statusCode, 200, res.body);
  return PasskeyRegisterOptionsResponseSchema.parse(res.json());
}

export function createWith(
  va: VirtualAuthenticator,
  options: PasskeyRegisterOptionsResponse,
  overrides?: CeremonyOverrides & { reuseCredentialId?: string },
): RegistrationResponseJSON {
  return va.createCredential(
    options.options as unknown as PublicKeyCredentialCreationOptionsJSON,
    overrides,
  );
}

export function registerVerify(
  app: FastifyInstance,
  challengeId: string,
  response: unknown,
  token?: string,
): Promise<LightMyRequestResponse> {
  return post(app, '/passkeys/register/verify', { challengeId, response }, token);
}

/** Full enrollment with an enrollment code; asserts success. */
export async function enroll(
  app: FastifyInstance,
  va: VirtualAuthenticator,
  code: string,
): Promise<PasskeyRegisterVerifyResponse> {
  const options = await registerOptions(app, { code });
  const res = await registerVerify(app, options.challengeId, createWith(va, options));
  assert.equal(res.statusCode, 200, res.body);
  return PasskeyRegisterVerifyResponseSchema.parse(res.json());
}

export async function loginOptions(
  app: FastifyInstance,
): Promise<{ challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }> {
  const res = await post(app, '/login/options', {});
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json() as {
    challengeId: string;
    options: PublicKeyCredentialRequestOptionsJSON;
  };
  return body;
}

export function loginVerify(
  app: FastifyInstance,
  challengeId: string,
  response: AuthenticationResponseJSON | unknown,
): Promise<LightMyRequestResponse> {
  return post(app, '/login/verify', { challengeId, response });
}

/** Discoverable login; asserts success. */
export async function login(
  app: FastifyInstance,
  va: VirtualAuthenticator,
  overrides?: CeremonyOverrides & { credentialId?: string },
): Promise<LoginVerifyResponse> {
  const { challengeId, options } = await loginOptions(app);
  const res = await loginVerify(app, challengeId, va.getAssertion(options, overrides));
  assert.equal(res.statusCode, 200, res.body);
  return LoginVerifyResponseSchema.parse(res.json());
}

export async function boardBodies(
  pool: Pool,
  entryType: string,
): Promise<{ seq: number; body: unknown }[]> {
  const { rows } = await pool.query<{ seq: string; body: unknown }>(
    'SELECT seq, body FROM board_entries WHERE entry_type = $1 ORDER BY seq',
    [entryType],
  );
  return rows.map((r) => ({ seq: Number(r.seq), body: r.body }));
}

// ---- the enrollment passphrase ----

/**
 * A passphrase key row for a random seed (no KDF: the simulator's shortcut; the county cannot tell
 * the difference) with the website's parameters and a random salt.
 */
export async function newPassphraseKey(
  h: AuthApp,
  seed: Uint8Array = randomBytes(32),
): Promise<{ keyId: string; seed: Uint8Array; salt: string }> {
  const salt = bytesToB64u(randomBytes(16));
  const keyId = await withTransaction(h.ctx.pool, (client) =>
    insertPassphraseKey(client, {
      publicKey: ed25519PublicKey(seed),
      kdf: { ...PASSPHRASE_KDF, salt },
      now: h.ctx.now(),
    }),
  );
  return { keyId, seed, salt };
}

/** A voter with a code bound to a fresh passphrase key (16 characters, 14 days). */
export async function newPrincipalWithPassphraseCode(
  h: AuthApp,
  purpose: 'initial' | 'recovery' = 'initial',
): Promise<{
  principalId: string;
  code: string;
  expiresAt: Date;
  keyId: string;
  seed: Uint8Array;
  salt: string;
}> {
  const key = await newPassphraseKey(h);
  return withTransaction(h.ctx.pool, async (client) => {
    const { principalId } = await h.auth.createPrincipal(client, { role: 'voter' });
    const issued = await h.auth.issueEnrollmentCode(client, {
      principalId,
      purpose,
      passphraseKeyId: key.keyId,
    });
    return { principalId, code: issued.code, expiresAt: issued.expiresAt, ...key };
  });
}

export function passphraseChallengeRequest(
  app: FastifyInstance,
  enrollmentCode: string,
): Promise<LightMyRequestResponse> {
  return post(app, '/passkeys/register/passphrase-challenge', { enrollmentCode });
}

/** The challenge answer; asserts 200 and the schema. */
export async function passphraseChallenge(
  app: FastifyInstance,
  enrollmentCode: string,
): Promise<PassphraseChallengeResponse> {
  const res = await passphraseChallengeRequest(app, enrollmentCode);
  assert.equal(res.statusCode, 200, res.body);
  return PassphraseChallengeResponseSchema.parse(res.json());
}

/** A required challenge (asserts passphraseRequired). */
export async function requiredChallenge(
  app: FastifyInstance,
  enrollmentCode: string,
): Promise<PassphraseChallengeRequired> {
  const answer = await passphraseChallenge(app, enrollmentCode);
  assert.equal(answer.passphraseRequired, true);
  if (!answer.passphraseRequired) throw new Error('unreachable');
  return answer;
}

/** The browser's proof: the passphrase key signs the county's challenge for this code. */
export function proveWith(
  seed: Uint8Array,
  challenge: PassphraseChallengeRequired,
  enrollmentCode: string,
): PassphraseProof {
  const canonicalCode = parseEnrollmentCode(enrollmentCode);
  if (canonicalCode === null) throw new Error('not a code');
  const signature = signEnrollProof(seed, {
    countyId: challenge.countyId,
    challengeId: challenge.challengeId,
    challenge: b64uToBytes(challenge.challenge, 32),
    expiresAtMs: Date.parse(challenge.expiresAt),
    canonicalCode,
  });
  return {
    challengeId: challenge.challengeId,
    challenge: challenge.challenge,
    signature: bytesToB64u(signature),
  };
}

export function optionsWithProof(
  app: FastifyInstance,
  enrollmentCode: string,
  passphraseProof?: PassphraseProof,
): Promise<LightMyRequestResponse> {
  return post(app, '/passkeys/register/options', {
    enrollmentCode,
    ...(passphraseProof !== undefined ? { passphraseProof } : {}),
  });
}

/** Full enrollment of a passphrase code: challenge, proof, options, verify; asserts success. */
export async function enrollWithPassphrase(
  app: FastifyInstance,
  va: VirtualAuthenticator,
  code: string,
  seed: Uint8Array,
): Promise<PasskeyRegisterVerifyResponse> {
  const challenge = await requiredChallenge(app, code);
  const res = await optionsWithProof(app, code, proveWith(seed, challenge, code));
  assert.equal(res.statusCode, 200, res.body);
  const options = PasskeyRegisterOptionsResponseSchema.parse(res.json());
  const verified = await registerVerify(app, options.challengeId, createWith(va, options));
  assert.equal(verified.statusCode, 200, verified.body);
  return PasskeyRegisterVerifyResponseSchema.parse(verified.json());
}
