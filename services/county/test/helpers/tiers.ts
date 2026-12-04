// In-process pine (county), aurora (state) and federal apps on the harness test databases,
// listening on 127.0.0.1:0, with a config whose public keys match random identities and peer URLs
// that follow whatever port each tier currently listens on. Pine uses the fake AuthService.
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { buildDemoYearRecord, demoYearRecordHash, signDemoYearRecord } from '@vs/crypto/election';
import { ed25519Keygen } from '@vs/crypto/ledger';
import { createFederalFingerprintExtension } from '@vs/federal/extension';
import { FEDERAL_MIGRATION_DIRS } from '@vs/federal/migrations';
import {
  buildTierApp,
  createBoardStore,
  createPool,
  createTierContext,
  identityFromSecretKey,
  parseServerEnv,
  runMigrations,
  withTransaction,
  type Pool,
  type TierContext,
  type TierExtension,
  type TierIdentity,
} from '@vs/server-core';
import {
  getTier,
  IDENTITY_FIELDS,
  listTiers,
  parseJurisdictionsConfig,
  type IdentityInput,
  type JurisdictionsConfig,
} from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import { DEMO_YEAR_LOCK_KEY, storeDemoYearRecord } from '@vs/server-core/lifecycle';
import { createStateRegistryExtension, seedDmvRecords } from '@vs/state/extension';
import { STATE_MIGRATION_DIRS } from '@vs/state/migrations';
import { superuserUrlFor, testDb, type TestDbKind } from '@vs/test-harness/env';
import { createCountyRegistrationExtension } from '../../src/extension.js';
import { COUNTY_MIGRATION_DIRS } from '../../src/migrations.js';
import { createFakeAuth, type FakeAuth } from './fake-auth.js';

export const STATES_KEY = Uint8Array.from({ length: 32 }, (_, i) => i);

export function plainIdentity(f: IdentityInput): IdentityInput {
  const out: Record<string, string> = {};
  for (const k of IDENTITY_FIELDS) out[k] = f[k];
  return out as unknown as IdentityInput;
}

export function testConfig(): { cfg: JurisdictionsConfig; identities: Map<string, TierIdentity> } {
  const base = loadJurisdictionsConfig(TEST_CONFIG_PATH);
  const identities = new Map<string, TierIdentity>();
  for (const t of listTiers(base)) {
    identities.set(t.id, identityFromSecretKey(t.id, t.kind, ed25519Keygen().secretKey));
  }
  const copy = structuredClone(base);
  const set = (e: { id: string; publicKey: string | null }): void => {
    e.publicKey = identities.get(e.id)?.publicKeyB64u ?? null;
  };
  set(copy.federal);
  for (const s of copy.states) {
    set(s);
    for (const c of s.counties) set(c);
  }
  return { cfg: parseJurisdictionsConfig(copy), identities };
}

export async function resetAndMigrate(kind: TestDbKind, dirs: readonly string[]): Promise<void> {
  const client = new pg.Client({ connectionString: testDb(kind).owner });
  await client.connect();
  try {
    await client.query('DROP SCHEMA public CASCADE');
    await client.query('CREATE SCHEMA public');
  } finally {
    await client.end();
  }
  const owner = createPool(testDb(kind).owner, 1);
  try {
    await runMigrations(owner, { dirs });
  } finally {
    await owner.end();
  }
}

export async function superClient(kind: TestDbKind): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: superuserUrlFor(testDb(kind).database) });
  await client.connect();
  return client;
}

export interface Tier {
  id: string;
  app: FastifyInstance;
  pool: Pool;
  ctx: TierContext;
  extensions: TierExtension[];
  port: number;
  close(): Promise<void>;
}

export interface Tiers {
  cfg: JurisdictionsConfig;
  identities: Map<string, TierIdentity>;
  ports: Map<string, number>;
  pine: Tier;
  auth: FakeAuth;
  aurora: Tier | null;
  federal: Tier | null;
  startAurora(): Promise<Tier>;
  startFederal(): Promise<Tier>;
  stopAurora(): Promise<void>;
  stopFederal(): Promise<void>;
  close(): Promise<void>;
}

export interface TiersOptions {
  /** Wraps pine's outgoing fetch (e.g. to fail one path). */
  pineFetch?: typeof fetch;
  /** Env overrides for pine (e.g. RATE_LIMIT_MULTIPLIER). */
  pineEnv?: Record<string, string>;
  /** Env overrides for every tier (pine's pineEnv on top), e.g. DEMO_YEAR_ENABLED. */
  env?: Record<string, string>;
  now?: () => Date;
  startState?: boolean; // default true
  startFederal?: boolean; // default true
}

async function startTier(o: {
  id: string;
  db: TestDbKind;
  cfg: JurisdictionsConfig;
  identity: TierIdentity;
  ports: Map<string, number>;
  makeExtensions: (ctx: TierContext) => TierExtension[];
  env?: Record<string, string>;
  fetch?: typeof fetch;
  now?: () => Date;
}): Promise<Tier> {
  const tier = getTier(o.cfg, o.id);
  const env = parseServerEnv({
    TIER_ID: o.id,
    DATABASE_URL: testDb(o.db).app,
    RATE_LIMIT_MULTIPLIER: '100',
    REGISTRATION_SYNC_ENABLED: 'false',
    PEER_TIMEOUT_MS: '2000',
    ...o.env,
  });
  const pool = createPool(env.databaseUrl, 3);
  const board = createBoardStore(o.identity);
  const input: Parameters<typeof createTierContext>[0] = {
    tier,
    jurisdictions: o.cfg,
    identity: o.identity,
    pool,
    board,
    env,
    peerBaseUrl: (id) => {
      const port = o.ports.get(id);
      if (port === undefined) throw new Error(`no URL for peer ${id}`);
      return `http://127.0.0.1:${port}`;
    },
  };
  if (o.fetch) input.fetch = o.fetch;
  if (o.now) input.now = o.now;
  const ctx = createTierContext(input);
  const extensions = o.makeExtensions(ctx);
  const app = buildTierApp({
    tier,
    jurisdictions: o.cfg,
    identity: o.identity,
    pool,
    board,
    reconciler: null,
    logger: false,
    extensions,
    env,
    ...(o.now ? { now: o.now } : {}),
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const port = (app.server.address() as AddressInfo).port;
  o.ports.set(o.id, port);
  let closed = false;
  return {
    id: o.id,
    app,
    pool,
    ctx,
    extensions,
    port,
    async close() {
      if (closed) return;
      closed = true;
      o.ports.delete(o.id);
      for (const ext of [...extensions].reverse()) await ext.stop?.();
      await app.close();
      await pool.end();
    },
  };
}

/** Resets all three test databases, seeds aurora's DMV and starts the tiers. */
export async function startTiers(options: TiersOptions = {}): Promise<Tiers> {
  const { cfg, identities } = testConfig();
  const identity = (id: string): TierIdentity => {
    const i = identities.get(id);
    if (!i) throw new Error(`no identity for ${id}`);
    return i;
  };
  const ports = new Map<string, number>();
  await resetAndMigrate('county', COUNTY_MIGRATION_DIRS);
  await resetAndMigrate('state', STATE_MIGRATION_DIRS);
  await resetAndMigrate('federal', FEDERAL_MIGRATION_DIRS);
  const owner = createPool(testDb('state').owner, 1);
  try {
    await seedDmvRecords(owner, cfg, 'aurora');
  } finally {
    await owner.end();
  }

  const extra = options.now ? { now: options.now } : {};
  const holder: { auth?: FakeAuth } = {};
  const pine = await startTier({
    id: 'pine',
    db: 'county',
    cfg,
    identity: identity('pine'),
    ports,
    makeExtensions: (ctx) => {
      const auth = createFakeAuth(ctx);
      holder.auth = auth;
      return [auth.extension, createCountyRegistrationExtension(ctx, { auth })];
    },
    env: { ...options.env, ...options.pineEnv },
    ...(options.pineFetch ? { fetch: options.pineFetch } : {}),
    ...extra,
  });
  const auth = holder.auth;
  if (auth === undefined) throw new Error('unreachable: no auth');

  const tiers: Tiers = {
    cfg,
    identities,
    ports,
    pine,
    auth,
    aurora: null,
    federal: null,
    async startAurora() {
      tiers.aurora = await startTier({
        id: 'aurora',
        db: 'state',
        cfg,
        identity: identity('aurora'),
        ports,
        makeExtensions: (ctx) => [createStateRegistryExtension(ctx, { statesKey: STATES_KEY })],
        ...(options.env ? { env: options.env } : {}),
        ...extra,
      });
      return tiers.aurora;
    },
    async startFederal() {
      tiers.federal = await startTier({
        id: 'federal',
        db: 'federal',
        cfg,
        identity: identity('federal'),
        ports,
        makeExtensions: (ctx) => [createFederalFingerprintExtension(ctx)],
        ...(options.env ? { env: options.env } : {}),
        ...extra,
      });
      return tiers.federal;
    },
    async stopAurora() {
      await tiers.aurora?.close();
      tiers.aurora = null;
    },
    async stopFederal() {
      await tiers.federal?.close();
      tiers.federal = null;
    },
    async close() {
      await pine.close();
      await tiers.stopAurora();
      await tiers.stopFederal();
    },
  };
  if (options.startFederal ?? true) await tiers.startFederal();
  if (options.startState ?? true) await tiers.startAurora();
  return tiers;
}

/** Runs one pass of a tier's background work (its only extension with runOnce). */
export async function runOnce(tier: Tier | null): Promise<void> {
  if (tier === null) throw new Error('tier is not running');
  for (const ext of tier.extensions) await ext.runOnce?.();
}

/**
 * Phase 5a: moves a tier to `year` the way its follow pass does after verifying federal's record
 * (a record signed with the federal identity, stored with its board entry). The tier must run with
 * DEMO_YEAR_ENABLED=true for its current year to follow.
 */
export async function moveYear(
  tier: { pool: Pool; ctx: TierContext },
  federal: TierIdentity,
  year: number,
  at: Date = new Date(),
): Promise<void> {
  const record = buildDemoYearRecord({ year, at: at.toISOString() });
  await withTransaction(tier.pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [DEMO_YEAR_LOCK_KEY]);
    await storeDemoYearRecord(client, tier.ctx.board, {
      signed: signDemoYearRecord(record, federal),
      recordHash: demoYearRecordHash(record),
      appliedAt: at,
    });
  });
}
