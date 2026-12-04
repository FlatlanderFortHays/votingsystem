// The federal election rig (Phase 3 spec 16.2): a federal app (buildTierApp +
// createFederalElectionExtension) on the freshly migrated federal test database, a config whose tier
// keys are fresh random identities, a controllable clock, captured ctx.log lines, and a fake
// requireSession: `Authorization: Bearer fake-<role>-<uuid>`; 401 without a valid header, 403 for a
// role not allowed. Admin principals are real rows (election_admin_actions references them); voter
// and registrar sessions are answered 403 without touching the database (0302 refuses such rows).
// Only ever used against the throwaway cluster `npm test` starts.
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, LightMyRequestResponse } from 'fastify';
import pg from 'pg';
import { ed25519Keygen } from '@vs/crypto/ledger';
import {
  buildTierApp,
  createBoardStore,
  createPool,
  createTierContext,
  HttpError,
  identityFromSecretKey,
  parseServerEnv,
  runMigrations,
  type ExtensionLogLevel,
  type Pool,
  type SessionInfo,
  type TierContext,
  type TierIdentity,
} from '@vs/server-core';
import {
  getTier,
  listTiers,
  parseJurisdictionsConfig,
  type JurisdictionsConfig,
  type PrincipalRole,
} from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import { superuserUrlFor, testDb } from '@vs/test-harness/env';
import { createFederalElectionExtension, type ElectionAdminAuth } from '../../src/extension.js';
import { FEDERAL_MIGRATION_DIRS } from '../../src/migrations.js';

export const T0 = Date.parse('2026-12-01T12:00:00.000Z');

/** A random signing identity for every tier, and the repo config with those public keys. */
export function testIdentities(
  base: JurisdictionsConfig = loadJurisdictionsConfig(TEST_CONFIG_PATH),
  withoutKey: readonly string[] = [],
): { cfg: JurisdictionsConfig; identities: Map<string, TierIdentity> } {
  const identities = new Map<string, TierIdentity>();
  for (const t of listTiers(base)) {
    identities.set(t.id, identityFromSecretKey(t.id, t.kind, ed25519Keygen().secretKey));
  }
  const copy = structuredClone(base);
  const set = (e: { id: string; publicKey: string | null }): void => {
    e.publicKey = withoutKey.includes(e.id) ? null : (identities.get(e.id)?.publicKeyB64u ?? null);
  };
  set(copy.federal);
  for (const s of copy.states) {
    set(s);
    for (const c of s.counties) set(c);
  }
  return { cfg: parseJurisdictionsConfig(copy), identities };
}

export interface LogLine {
  level: ExtensionLogLevel;
  message: string;
  data: Record<string, unknown> | undefined;
}

const TOKEN_RE = /^Bearer fake-(voter|registrar|admin)-([0-9a-f-]{36})$/;

/** The fake requireSession of spec 16.2. */
export function fakeAuth(tierId: string): ElectionAdminAuth {
  return {
    async requireSession(
      request: FastifyRequest,
      roles: readonly PrincipalRole[],
    ): Promise<SessionInfo> {
      const header = request.headers.authorization;
      const m = typeof header === 'string' ? TOKEN_RE.exec(header) : null;
      if (m === null) throw new HttpError(401, 'unauthenticated');
      const role = m[1] as PrincipalRole;
      if (!roles.includes(role)) throw new HttpError(403, 'forbidden');
      const now = new Date();
      return {
        sessionId: randomUUID(),
        principalId: m[2]!,
        role,
        countyId: tierId,
        label: `${tierId}-${role}-test`,
        createdAt: now,
        expiresAt: new Date(now.getTime() + 3_600_000),
        idleExpiresAt: new Date(now.getTime() + 1_800_000),
      };
    },
  };
}

export interface ElectionsRig {
  cfg: JurisdictionsConfig;
  identities: Map<string, TierIdentity>;
  federal: TierIdentity;
  ctx: TierContext;
  app: FastifyInstance;
  pool: Pool;
  db: pg.Client; // superuser, for assertions
  logs: LogLine[];
  clock: { ms: number };
  /** A real admin principal row; returns its bearer header value. */
  admin(): Promise<{ principalId: string; authorization: string }>;
  inject(
    method: 'GET' | 'POST',
    url: string,
    options?: { authorization?: string; body?: unknown },
  ): Promise<LightMyRequestResponse>;
  close(): Promise<void>;
}

/**
 * Resets the federal test database, migrates it (common + federal) and starts the app. `configure`
 * changes a copy of the fixture config first (e.g. other trustees or optional options); the result
 * is parsed again, so it must still be a valid config.
 */
export async function startElectionsRig(
  options: {
    withoutKey?: readonly string[];
    configure?: (cfg: JurisdictionsConfig) => JurisdictionsConfig;
    /** Server env overrides (e.g. VS_WEB_MODE, ELECTION_LIMIT, RATE_LIMIT_MULTIPLIER). */
    env?: Record<string, string>;
  } = {},
): Promise<ElectionsRig> {
  const fixture = loadJurisdictionsConfig(TEST_CONFIG_PATH);
  const { cfg, identities } = testIdentities(
    options.configure ? options.configure(structuredClone(fixture)) : fixture,
    options.withoutKey,
  );
  const federal = identities.get('federal')!;

  const owner = new pg.Client({ connectionString: testDb('federal').owner });
  await owner.connect();
  try {
    await owner.query('DROP SCHEMA public CASCADE');
    await owner.query('CREATE SCHEMA public');
  } finally {
    await owner.end();
  }
  const ownerPool = createPool(testDb('federal').owner, 1);
  try {
    await runMigrations(ownerPool, { dirs: FEDERAL_MIGRATION_DIRS });
  } finally {
    await ownerPool.end();
  }

  // RATE_LIMIT_MULTIPLIER 100 like the other tier test helpers: the route tests create far more
  // than 10 elections an hour from one address (hosting spec 3.5's create limit).
  const env = parseServerEnv({
    TIER_ID: 'federal',
    DATABASE_URL: testDb('federal').app,
    RATE_LIMIT_MULTIPLIER: '100',
    ...options.env,
  });
  const pool = createPool(env.databaseUrl, 3);
  const board = createBoardStore(federal);
  const tier = getTier(cfg, 'federal');
  const logs: LogLine[] = [];
  const clock = { ms: T0 };
  const ctx = createTierContext({
    tier,
    jurisdictions: cfg,
    identity: federal,
    pool,
    board,
    env,
    now: () => new Date(clock.ms),
    log: (level, message, data) => logs.push({ level, message, data }),
  });
  const app = buildTierApp({
    tier,
    jurisdictions: cfg,
    identity: federal,
    pool,
    board,
    reconciler: null,
    logger: false,
    extensions: [createFederalElectionExtension(ctx, { auth: fakeAuth(tier.id) })],
    env,
    now: () => new Date(clock.ms),
  });
  await app.ready();
  const db = new pg.Client({ connectionString: superuserUrlFor(testDb('federal').database) });
  await db.connect();

  return {
    cfg,
    identities,
    federal,
    ctx,
    app,
    pool,
    db,
    logs,
    clock,
    async admin() {
      const principalId = randomUUID();
      await pool.query(
        'INSERT INTO principals (id, role, county_id, user_handle, label) VALUES ($1, $2, $3, $4, $5)',
        [
          principalId,
          'admin',
          'federal',
          randomBytes(32),
          `federal-admin-${principalId.slice(0, 8)}`,
        ],
      );
      return { principalId, authorization: `Bearer fake-admin-${principalId}` };
    },
    inject(method, url, o = {}) {
      const headers: Record<string, string> = {};
      if (o.authorization !== undefined) headers.authorization = o.authorization;
      return app.inject({
        method,
        url,
        headers,
        ...(o.body !== undefined ? { payload: o.body as Record<string, unknown> } : {}),
      });
    },
    async close() {
      await app.close();
      await pool.end();
      await db.end();
    },
  };
}
