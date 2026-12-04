// In-process state (aurora) and federal tiers on the harness test databases, listening on
// 127.0.0.1:0, with a config whose public keys match random identities. Only ever used against the
// throwaway cluster `npm test` starts.
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { bytesToB64u, ed25519Keygen } from '@vs/crypto/ledger';
import { createFederalFingerprintExtension } from '@vs/federal/extension';
import { FEDERAL_MIGRATION_DIRS } from '@vs/federal/migrations';
import {
  buildTierApp,
  createBoardStore,
  createPeerClient,
  createPool,
  createTierContext,
  identityFromSecretKey,
  parseServerEnv,
  runMigrations,
  signRequest,
  type PeerClient,
  type Pool,
  type TierContext,
  type TierExtension,
  type TierIdentity,
} from '@vs/server-core';
import {
  getTier,
  listTiers,
  parseJurisdictionsConfig,
  type JurisdictionsConfig,
  type TierKind,
} from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import { superuserUrlFor, testDb, type TestDbKind } from '@vs/test-harness/env';
import { createStateRegistryExtension, seedDmvRecords } from '../src/extension.js';
import { STATE_MIGRATION_DIRS } from '../src/migrations.js';

export const STATES_KEY = Uint8Array.from({ length: 32 }, (_, i) => i);

/** A random signing identity for every tier, and the repo config with those public keys. */
export function testIdentities(): {
  cfg: JurisdictionsConfig;
  identities: Map<string, TierIdentity>;
} {
  const base = loadJurisdictionsConfig(TEST_CONFIG_PATH);
  const identities = new Map<string, TierIdentity>();
  for (const t of listTiers(base)) {
    identities.set(t.id, identityFromSecretKey(t.id, t.kind, ed25519Keygen().secretKey));
  }
  const copy = structuredClone(base);
  const set = (e: { id: string; publicKey: string | null }): void => {
    const id = identities.get(e.id);
    if (id) e.publicKey = id.publicKeyB64u;
  };
  set(copy.federal);
  for (const s of copy.states) {
    set(s);
    for (const c of s.counties) set(c);
  }
  return { cfg: parseJurisdictionsConfig(copy), identities };
}

export function identityOf(ids: Map<string, TierIdentity>, tierId: string): TierIdentity {
  const id = ids.get(tierId);
  if (!id) throw new Error(`no identity for ${tierId}`);
  return id;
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

/** Seeds the DMV with the owner role (the app role may only read it). */
export async function seedDmv(
  kind: TestDbKind,
  cfg: JurisdictionsConfig,
  stateId: string,
): Promise<{ inserted: number; total: number }> {
  const owner = createPool(testDb(kind).owner, 1);
  try {
    return await seedDmvRecords(owner, cfg, stateId);
  } finally {
    await owner.end();
  }
}

/** A superuser client for assertions (the app role has CONNECTION LIMIT 4). */
export async function superClient(kind: TestDbKind): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: superuserUrlFor(testDb(kind).database) });
  await client.connect();
  return client;
}

export interface Rig {
  id: string;
  kind: TierKind;
  app: FastifyInstance;
  pool: Pool;
  ctx: TierContext;
  extensions: TierExtension[];
  port: number;
  close(): Promise<void>;
}

export interface RigOptions {
  id: string;
  db: TestDbKind;
  cfg: JurisdictionsConfig;
  identity: TierIdentity;
  ports: Map<string, number>;
  makeExtensions: (ctx: TierContext) => TierExtension[];
  now?: () => Date;
  fetch?: typeof fetch;
  env?: Record<string, string>;
}

/** Builds and starts one tier app on 127.0.0.1:0 and records its port in `ports`. */
export async function startRig(o: RigOptions): Promise<Rig> {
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
  if (o.now) input.now = o.now;
  if (o.fetch) input.fetch = o.fetch;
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
    kind: tier.kind,
    app,
    pool,
    ctx,
    extensions,
    port,
    async close() {
      if (closed) return;
      closed = true;
      for (const ext of [...extensions].reverse()) await ext.stop?.();
      await app.close();
      await pool.end();
    },
  };
}

export function startAurora(
  o: Omit<RigOptions, 'id' | 'db' | 'makeExtensions'> & { statesKey?: Uint8Array },
): Promise<Rig> {
  return startRig({
    ...o,
    id: 'aurora',
    db: 'state',
    makeExtensions: (ctx) => [
      createStateRegistryExtension(ctx, { statesKey: o.statesKey ?? STATES_KEY }),
    ],
  });
}

export function startFederal(o: Omit<RigOptions, 'id' | 'db' | 'makeExtensions'>): Promise<Rig> {
  return startRig({
    ...o,
    id: 'federal',
    db: 'federal',
    makeExtensions: (ctx) => [createFederalFingerprintExtension(ctx)],
  });
}

export const STATE_DIRS = STATE_MIGRATION_DIRS;
export const FEDERAL_DIRS = FEDERAL_MIGRATION_DIRS;

/** A PeerClient that signs as `identity` (e.g. a county calling its state). */
export function peerAs(identity: TierIdentity, ports: Map<string, number>): PeerClient {
  return createPeerClient({
    identity,
    peerBaseUrl: (id) => {
      const port = ports.get(id);
      if (port === undefined) throw new Error(`no URL for peer ${id}`);
      return `http://127.0.0.1:${port}`;
    },
    timeoutMs: 5000,
  });
}

/**
 * A hand-signed request, for signature tests: `tamper` changes the body after signing, `headers`
 * replaces the computed signature headers.
 */
export async function rawSigned(input: {
  port: number;
  identity: TierIdentity | null;
  audience: string;
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
  tamper?: (body: string) => string;
  headers?: Record<string, string>;
}): Promise<{ status: number; body: unknown; sent: Record<string, string> }> {
  const text = input.method === 'POST' ? JSON.stringify(input.body ?? {}) : '';
  const bytes = new TextEncoder().encode(text);
  const signed =
    input.identity === null
      ? {}
      : signRequest(input.identity, {
          method: input.method,
          path: input.path,
          audience: input.audience,
          body: input.method === 'POST' ? bytes : new Uint8Array(0),
          nowMs: Date.now(),
        });
  const headers: Record<string, string> = { ...signed, ...input.headers };
  if (input.method === 'POST') headers['content-type'] = 'application/json';
  const sent = input.tamper ? input.tamper(text) : text;
  const res = await fetch(`http://127.0.0.1:${input.port}${input.path}`, {
    method: input.method,
    headers,
    ...(input.method === 'POST' ? { body: sent } : {}),
  });
  const raw = await res.text();
  return {
    status: res.status,
    body: raw.length > 0 ? (JSON.parse(raw) as unknown) : null,
    sent: headers,
  };
}

export function b64u(bytes: Uint8Array): string {
  return bytesToB64u(bytes);
}
