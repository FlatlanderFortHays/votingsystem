// Election admins at federal (Phase 3 spec 1.2, 12, 16.3; DESIGN 6): the real AuthService on a
// federal TierContext. An admin bootstrapped with admin:bootstrap's function enrolls a passkey,
// logs in and holds an admin session at federal only; the federal database (0302) refuses voters,
// registrars and their codes, and a session from one tier is useless at another.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance, FastifyRequest, LightMyRequestResponse } from 'fastify';
import pg from 'pg';
import {
  bindDatabaseToTier,
  buildTierApp,
  COMMON_MIGRATIONS_DIR,
  createBoardStore,
  createPool,
  createTierContext,
  identityFromSecretKey,
  parseServerEnv,
  pgErrorCode,
  runMigrations,
  withTransaction,
  type AuthService,
  type Pool,
  type TierContext,
} from '@vs/server-core';
import { bootstrapAdmin, createAuthService } from '@vs/server-core/auth';
import { ed25519Keygen } from '@vs/crypto/ledger';
import {
  getTier,
  LoginVerifyResponseSchema,
  PasskeyRegisterOptionsResponseSchema,
  SessionViewSchema,
  type JurisdictionsConfig,
  type LoginVerifyResponse,
  type TierKind,
} from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import { testDb, underHarness, type TestDbKind } from '@vs/test-harness/env';
import { VirtualAuthenticator } from '@vs/virtual-authenticator';
import { FEDERAL_MIGRATION_DIRS } from '../src/migrations.js';

type CreationOptions = Parameters<VirtualAuthenticator['createCredential']>[0];
type RequestOptions = Parameters<VirtualAuthenticator['getAssertion']>[0];

const ORIGIN = 'http://localhost:5173';
const T0 = Date.parse('2026-12-01T12:00:00.000Z');

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (e) => {
    assert.equal(pgErrorCode(e), code, (e as Error).message);
    return true;
  });
}

async function resetDatabase(kind: TestDbKind, dirs: readonly string[]): Promise<Pool> {
  const owner = new pg.Client({ connectionString: testDb(kind).owner });
  await owner.connect();
  try {
    await owner.query('DROP SCHEMA public CASCADE');
    await owner.query('CREATE SCHEMA public');
  } finally {
    await owner.end();
  }
  const ownerPool = createPool(testDb(kind).owner, 1);
  try {
    await runMigrations(ownerPool, { dirs });
  } finally {
    await ownerPool.end();
  }
  return createPool(testDb(kind).app, 3);
}

interface TierApp {
  ctx: TierContext;
  auth: AuthService;
  app: FastifyInstance;
}

function post(
  app: FastifyInstance,
  url: string,
  body: unknown,
  token?: string,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'POST',
    url,
    payload: JSON.stringify(body),
    headers: {
      'content-type': 'application/json',
      ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
    },
  });
}

function getSession(app: FastifyInstance, token: string): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'GET',
    url: '/session',
    headers: { authorization: `Bearer ${token}` },
  });
}

/** Enroll with a code, then log in; asserts success at each step. */
async function enrollAndLogin(
  app: FastifyInstance,
  code: string,
  expectedRole: string,
): Promise<LoginVerifyResponse> {
  const va = new VirtualAuthenticator({ origin: ORIGIN });
  const optRes = await post(app, '/passkeys/register/options', { enrollmentCode: code });
  assert.equal(optRes.statusCode, 200, optRes.body);
  const options = PasskeyRegisterOptionsResponseSchema.parse(optRes.json());
  assert.equal(options.role, expectedRole);
  assert.equal(options.via, 'bootstrap_code');
  const verify = await post(app, '/passkeys/register/verify', {
    challengeId: options.challengeId,
    response: va.createCredential(options.options as unknown as CreationOptions),
  });
  assert.equal(verify.statusCode, 200, verify.body);

  const loginOpt = await post(app, '/login/options', {});
  assert.equal(loginOpt.statusCode, 200, loginOpt.body);
  const { challengeId, options: requestOptions } = loginOpt.json() as {
    challengeId: string;
    options: RequestOptions;
  };
  const loginRes = await post(app, '/login/verify', {
    challengeId,
    response: va.getAssertion(requestOptions),
  });
  assert.equal(loginRes.statusCode, 200, loginRes.body);
  return LoginVerifyResponseSchema.parse(loginRes.json());
}

function fakeRequest(token: string): FastifyRequest {
  return { headers: { authorization: `Bearer ${token}` } } as unknown as FastifyRequest;
}

describe(
  'federal election admins',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    const cfg: JurisdictionsConfig = loadJurisdictionsConfig(TEST_CONFIG_PATH);
    let clockMs = T0;
    const now = (): Date => new Date(clockMs);
    const apps: FastifyInstance[] = [];
    let federalPool: Pool;
    let countyPool: Pool;
    let federal: TierApp;
    let pine: TierApp;
    let adminToken = '';
    let adminPrincipalId = '';

    async function makeApp(tierId: string, kind: TierKind, pool: Pool, dbKind: TestDbKind) {
      const identity = identityFromSecretKey(tierId, kind, ed25519Keygen().secretKey);
      const ctx = createTierContext({
        tier: getTier(cfg, tierId),
        jurisdictions: cfg,
        identity,
        pool,
        board: createBoardStore(identity),
        env: parseServerEnv({
          TIER_ID: tierId,
          DATABASE_URL: testDb(dbKind).app,
          RATE_LIMIT_MULTIPLIER: '1000',
        }),
        now,
      });
      const auth = createAuthService(ctx);
      const app = buildTierApp({
        tier: ctx.tier,
        jurisdictions: cfg,
        identity,
        pool,
        board: ctx.board,
        reconciler: null,
        logger: false,
        webMode: ctx.env.webMode,
        extensions: [auth.extension],
      });
      await app.ready();
      apps.push(app);
      return { ctx, auth, app };
    }

    before(async () => {
      federalPool = await resetDatabase('federal', FEDERAL_MIGRATION_DIRS);
      await bindDatabaseToTier(federalPool, 'federal', 'federal');
      federal = await makeApp('federal', 'federal', federalPool, 'federal');
      // A county auth app on the common tables (enough to hold a registrar session).
      countyPool = await resetDatabase('county', [COMMON_MIGRATIONS_DIR]);
      await bindDatabaseToTier(countyPool, 'pine', 'county');
      pine = await makeApp('pine', 'county', countyPool, 'county');
    });
    after(async () => {
      for (const app of apps) await app.close();
      await federalPool?.end();
      await countyPool?.end();
    });

    it('a bootstrapped admin enrolls, logs in and holds an admin session at federal', async () => {
      // The code is hashed with the federal tier's own key, as admin:bootstrap does.
      const boot = await bootstrapAdmin(federalPool, {
        codeTtlMs: 900_000,
        now,
        codeHasher: federal.ctx.identity,
      });
      adminPrincipalId = boot.principalId;
      const login = await enrollAndLogin(federal.app, boot.code, 'admin');
      adminToken = login.token;
      assert.equal(login.session.role, 'admin');
      assert.equal(login.session.countyId, 'federal');

      const res = await getSession(federal.app, adminToken);
      assert.equal(res.statusCode, 200, res.body);
      const view = SessionViewSchema.parse(res.json());
      assert.equal(view.role, 'admin');
      assert.equal(view.countyId, 'federal');
      assert.match(view.label, /^federal-admin-[0-9a-z]{8}$/);

      const { rows } = await federalPool.query<{ body: unknown }>(
        "SELECT body FROM board_entries WHERE entry_type = 'credential_enroll' ORDER BY seq",
      );
      assert.deepEqual(
        rows.map((r) => r.body),
        [{ countyId: 'federal', role: 'admin', via: 'bootstrap_code' }],
      );
      const passkeys = await federal.app.inject({
        method: 'GET',
        url: '/passkeys',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      assert.equal(passkeys.statusCode, 200, passkeys.body);
    });

    it("requireSession(['admin']) passes; any other role list is 403", async () => {
      const session = await federal.auth.requireSession(fakeRequest(adminToken), ['admin']);
      assert.equal(session.role, 'admin');
      assert.equal(session.principalId, adminPrincipalId);
      assert.equal(session.countyId, 'federal');
      for (const roles of [['registrar'], ['voter'], ['voter', 'registrar']] as const) {
        await assert.rejects(federal.auth.requireSession(fakeRequest(adminToken), roles), {
          statusCode: 403,
          code: 'forbidden',
        });
      }
    });

    it('the federal database refuses voter and registrar principals (23514)', async () => {
      for (const role of ['voter', 'registrar'] as const) {
        await expectCode(
          federalPool.query(
            'INSERT INTO principals (id, role, county_id, user_handle, label) VALUES ($1, $2, $3, $4, $5)',
            [randomUUID(), role, 'federal', randomBytes(32), `federal-${role}-x`],
          ),
          '23514',
        );
        await expectCode(
          withTransaction(federalPool, async (client) => {
            await federal.auth.createPrincipal(client, { role });
          }),
          '23514',
        );
      }
      const { rows } = await federalPool.query<{ role: string }>('SELECT role FROM principals');
      assert.deepEqual(
        rows.map((r) => r.role),
        ['admin'],
      );
    });

    it('the federal database refuses voter/registrar sessions and non-admin codes (23514)', async () => {
      for (const role of ['voter', 'registrar']) {
        await expectCode(
          federalPool.query(
            `INSERT INTO sessions (token_hash, id, principal_id, role, county_id, created_at, last_seen_at, expires_at)
           VALUES ($1, $2, $3, $4, 'federal', $5, $5, $6)`,
            [
              randomBytes(32),
              randomUUID(),
              adminPrincipalId,
              role,
              now(),
              new Date(T0 + 3_600_000),
            ],
          ),
          '23514',
        );
      }
      for (const purpose of ['initial', 'recovery', 'registrar_bootstrap']) {
        await expectCode(
          federalPool.query(
            `INSERT INTO enrollment_codes (id, principal_id, code_hash, purpose, created_at, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
            [
              randomUUID(),
              adminPrincipalId,
              randomBytes(32),
              purpose,
              now(),
              new Date(T0 + 60_000),
            ],
          ),
          '23514',
        );
      }
      // Still accepted: another admin code for the admin (as the AuthService issues it).
      await withTransaction(federalPool, async (client) => {
        const issued = await federal.auth.issueEnrollmentCode(client, {
          principalId: adminPrincipalId,
          purpose: 'admin_bootstrap',
        });
        assert.equal(issued.purpose, 'admin_bootstrap');
      });
    });

    it('an admin session cannot be used at a county, nor a county session at federal', async () => {
      // A registrar at pine, through pine's own AuthService.
      const code = await withTransaction(countyPool, async (client) => {
        const { principalId } = await pine.auth.createPrincipal(client, { role: 'registrar' });
        const issued = await pine.auth.issueEnrollmentCode(client, {
          principalId,
          purpose: 'registrar_bootstrap',
        });
        return issued.code;
      });
      const registrar = await enrollAndLogin(pine.app, code, 'registrar');
      assert.equal(registrar.session.countyId, 'pine');

      // Separate databases: the other tier does not know the token at all.
      const adminAtPine = await getSession(pine.app, adminToken);
      assert.equal(adminAtPine.statusCode, 401, adminAtPine.body);
      assert.equal((adminAtPine.json() as { error: string }).error, 'unauthenticated');
      await assert.rejects(pine.auth.requireSession(fakeRequest(adminToken), ['registrar']), {
        statusCode: 401,
      });
      const registrarAtFederal = await getSession(federal.app, registrar.token);
      assert.equal(registrarAtFederal.statusCode, 401, registrarAtFederal.body);
      await assert.rejects(federal.auth.requireSession(fakeRequest(registrar.token), ['admin']), {
        statusCode: 401,
      });

      // Even on a shared (misconfigured) database the tier scope refuses it: an AuthService for
      // pine over the federal tables, and one for federal over the county tables.
      const pineOverFederal = await makeApp('pine', 'county', federalPool, 'federal');
      await assert.rejects(
        pineOverFederal.auth.requireSession(fakeRequest(adminToken), [
          'voter',
          'registrar',
          'admin',
        ]),
        { statusCode: 403, code: 'forbidden' },
      );
      const federalOverCounty = await makeApp('federal', 'federal', countyPool, 'county');
      await assert.rejects(
        federalOverCounty.auth.requireSession(fakeRequest(registrar.token), [
          'voter',
          'registrar',
          'admin',
        ]),
        { statusCode: 403, code: 'forbidden' },
      );
    });

    it('logout ends the admin session', async () => {
      clockMs += 1000;
      const res = await post(federal.app, '/logout', {}, adminToken);
      assert.equal(res.statusCode, 200, res.body);
      const after = await getSession(federal.app, adminToken);
      assert.equal(after.statusCode, 401, after.body);
    });
  },
);
