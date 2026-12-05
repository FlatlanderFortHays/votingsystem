// Cross-tier end-to-end harness (Phase 2 spec 13.3, Phase 3 spec 15.2): the six demo tiers (federal, aurora, borealis,
// pine, cedar, harbor) run in this process through runTierService with their real service options,
// on the `npm test` cluster's demo databases. One controllable clock drives every tier; background
// work runs only when a test calls runOnce (or, with startCluster({ backgroundSync: true }), on each
// tier's own sync timers, as the simulator e2e needs). Uses the six-tier test fixture
// (config/jurisdictions.test.json). Only ever used against the throwaway test cluster.
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { countyServiceOptions } from '@vs/county/service-options';
import { b64uToBytes } from '@vs/crypto/ledger';
import { federalServiceOptions } from '@vs/federal/service-options';
import { generateMissingKeys } from '@vs/keys';
import {
  createPool,
  loadTierIdentity,
  runTierService,
  signRequest,
  type RunTierServiceOptions,
  type TierIdentity,
  type TierServiceHandle,
} from '@vs/server-core';
import { bootstrapAdmin, bootstrapRegistrar } from '@vs/server-core/auth';
import {
  envSuffix,
  getTier,
  IDENTITY_FIELDS,
  listTiers,
  type IdentityInput,
  type JurisdictionsConfig,
  type TierKind,
} from '@vs/shared';
import {
  loadJurisdictionsConfig,
  readStatesFpKeyFile,
  statesFpKeyPath,
  TEST_CONFIG_PATH,
  tierKeyPath,
} from '@vs/shared/node';
import { stateServiceOptions } from '@vs/state/service-options';
import { demoDb, superuserUrlFor } from '@vs/test-harness/env';

export const WEB_ORIGIN = 'http://localhost:5173';
export const RP_ID = 'localhost';

/** Real time plus an offset the tests can move forward (codes, sessions, challenges expire). */
export class E2eClock {
  offsetMs = 0;
  readonly now = (): Date => new Date(Date.now() + this.offsetMs);
  advance(ms: number): void {
    this.offsetMs += ms;
  }
}

export interface HttpResult<T = unknown> {
  status: number;
  headers: Headers;
  body: T;
}

export interface E2eTier {
  readonly id: string;
  readonly kind: TierKind;
  readonly port: number;
  readonly running: boolean;
  /** The running service; throws when the tier is stopped. */
  readonly handle: TierServiceHandle;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** One pass of every extension's background work (sync loops). */
  runOnce(): Promise<void>;
}

export interface E2eCluster {
  readonly cfg: JurisdictionsConfig;
  /** The temp config every tier runs with (fresh keys, free ports); CLI tools take it as --config. */
  readonly configPath: string;
  readonly clock: E2eClock;
  readonly keysDir: string;
  readonly federalKeysDir: string;
  tier(id: string): E2eTier;
  /** K_states as the state tiers load it (for computing expected fingerprints). */
  statesKey(): Uint8Array;
  /** A tier's signing identity from the temp keys dir (for hand-made tier-signed requests). */
  identity(id: string): Promise<TierIdentity>;
  /** One-connection superuser client on a tier's demo database (assertions only). */
  sql<R extends pg.QueryResultRow = pg.QueryResultRow>(
    tierId: string,
    text: string,
    values?: unknown[],
  ): Promise<R[]>;
  /** A registrar enrollment code from bootstrapRegistrar (what `npm run admin:bootstrap` prints). */
  bootstrapRegistrar(countyId: string): Promise<BootstrapGrant>;
  /** An election admin enrollment code at federal (`npm run admin:bootstrap -- --tier federal`). */
  bootstrapAdmin(): Promise<BootstrapGrant>;
  request<T = unknown>(
    tierId: string,
    method: 'GET' | 'POST',
    path: string,
    options?: { body?: unknown; token?: string; headers?: Record<string, string> },
  ): Promise<HttpResult<T>>;
  /** A tier-signed request as `signer` (audience = the receiving tier unless overridden). */
  signedRequest<T = unknown>(
    signer: TierIdentity | null,
    tierId: string,
    method: 'GET' | 'POST',
    path: string,
    options?: { body?: unknown; audience?: string; tamper?: (text: string) => string },
  ): Promise<HttpResult<T> & { replay(): Promise<HttpResult<T>> }>;
  /** http://127.0.0.1:<port> of a tier (whether running or not). */
  baseUrl(tierId: string): string;
  /** Phase 5b spec 11.1: the DATABASE_URL_<S> / MIGRATION_DATABASE_URL_<S> map of the six demo
   *  databases (the app and owner roles, as `npm run demo` hands them to demoCheats). */
  databaseUrls(): Record<string, string>;
  close(): Promise<void>;
}

/** One bootstrap enrollment code (hosting spec 10.1: expiresAt as server-core returns it). */
export interface BootstrapGrant {
  principalId: string;
  code: string;
  expiresAt: Date;
}

export interface StartClusterOptions {
  /** true: every tier runs its registration and election sync loops on its own every
   *  syncIntervalMs (the simulator e2e); false (default): only runOnce() drives them. */
  backgroundSync?: boolean;
  syncIntervalMs?: number; // default 200; only used with backgroundSync
  /** Merged last into every tier's env (hosting spec 10.1), e.g. VS_WEB_MODE=production. */
  env?: Readonly<Record<string, string>>;
  /** Every tier's app logger writes its lines here (Phase 4b spec 7.1: the log scan); pair it
   *  with env LOG_LEVEL, which is 'silent' by default. */
  logSink?: (text: string) => void;
  /** Phase 5a spec 8: merged after `env` into one tier's env, by tier id (e.g. DEMO_YEAR_ENABLED
   *  off at one county). */
  tierEnv?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Phase 5a: start the shared clock at this instant (it then runs in real time), so a test can
   *  pin the calendar year instead of depending on the real one. Default: real time. */
  startAt?: Date;
}

const START_ORDER = ['federal', 'aurora', 'borealis', 'pine', 'cedar', 'harbor'] as const;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function resetSchema(ownerUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query('DROP SCHEMA public CASCADE');
    await client.query('CREATE SCHEMA public');
  } finally {
    await client.end();
  }
}

function serviceOptionsFor(kind: TierKind): RunTierServiceOptions {
  switch (kind) {
    case 'federal':
      return { ...federalServiceOptions };
    case 'state':
      return { ...stateServiceOptions };
    case 'county':
      return { ...countyServiceOptions };
  }
}

/** Only the eight IdentityInput fields (the generator adds stateId/countyId). */
export function plainIdentity(i: IdentityInput): IdentityInput {
  const out: Record<string, string> = {};
  for (const k of IDENTITY_FIELDS) out[k] = i[k];
  return out as unknown as IdentityInput;
}

async function readBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (text.length === 0) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export async function startCluster(options: StartClusterOptions = {}): Promise<E2eCluster> {
  const backgroundSync = options.backgroundSync ?? false;
  const syncIntervalMs = String(options.syncIntervalMs ?? 200);
  const tmp = await mkdtemp(join(tmpdir(), 'vs-e2e-'));
  const clock = new E2eClock();
  if (options.startAt !== undefined) clock.offsetMs = options.startAt.getTime() - Date.now();
  const tiers = new Map<string, E2eTier>();
  const sink = options.logSink;
  const logStream = sink !== undefined ? { write: (chunk: string) => sink(chunk) } : undefined;
  try {
    // Temp config: the repo config with free ports and null public keys; generateMissingKeys then
    // writes fresh tier keys (and keys/states_fp.key) and the matching public keys.
    const raw = JSON.parse(await readFile(TEST_CONFIG_PATH, 'utf8')) as {
      federal: { devPort: number; publicKey: string | null };
      states: {
        devPort: number;
        publicKey: string | null;
        counties: { devPort: number; publicKey: string | null }[];
      }[];
    };
    for (const e of [raw.federal, ...raw.states.flatMap((s) => [s, ...s.counties])]) {
      e.devPort = await freePort();
      e.publicKey = null;
    }
    const configPath = join(tmp, 'jurisdictions.json');
    const keysDir = join(tmp, 'keys');
    const federalKeysDir = join(tmp, 'federal-keys');
    await writeFile(configPath, JSON.stringify(raw, null, 2) + '\n');
    await generateMissingKeys({ configPath, keysDir });
    // Federal gets a keys dir holding only its own key: it must run without K_states.
    await mkdir(federalKeysDir, { recursive: true });
    await copyFile(tierKeyPath(keysDir, 'federal'), tierKeyPath(federalKeysDir, 'federal'));
    const cfg = loadJurisdictionsConfig(configPath);
    const ids = listTiers(cfg).map((t) => t.id);
    for (const id of START_ORDER) {
      if (!ids.includes(id)) throw new Error(`demo config has no tier ${id}`);
    }

    for (const id of START_ORDER) await resetSchema(demoDb(id).owner);

    for (const id of START_ORDER) {
      const info = getTier(cfg, id);
      const db = demoDb(id);
      const env: Record<string, string> = {
        TIER_ID: id,
        DATABASE_URL: db.app,
        MIGRATION_DATABASE_URL: db.owner,
        VS_CONFIG_PATH: configPath,
        VS_KEYS_DIR: info.kind === 'federal' ? federalKeysDir : keysDir,
        RECONCILE_ENABLED: 'false',
        REGISTRATION_SYNC_ENABLED: backgroundSync ? 'true' : 'false',
        ELECTION_SYNC_ENABLED: backgroundSync ? 'true' : 'false',
        ROSTER_PUSH_ENABLED: backgroundSync ? 'true' : 'false',
        ...(backgroundSync
          ? {
              REGISTRATION_SYNC_INTERVAL_MS: syncIntervalMs,
              ELECTION_SYNC_INTERVAL_MS: syncIntervalMs,
              ROSTER_PUSH_INTERVAL_MS: syncIntervalMs,
            }
          : {}),
        RATE_LIMIT_MULTIPLIER: '100',
        LOG_LEVEL: 'silent',
        VS_WEB_MODE: 'dev',
        ...options.env,
        ...options.tierEnv?.[id],
      };
      let handle: TierServiceHandle | null = null;
      const tier: E2eTier = {
        id,
        kind: info.kind,
        port: info.devPort,
        get running() {
          return handle !== null;
        },
        get handle() {
          if (handle === null) throw new Error(`tier ${id} is stopped`);
          return handle;
        },
        async start() {
          if (handle !== null) return;
          handle = await runTierService(info.kind, {
            ...serviceOptionsFor(info.kind),
            env,
            now: clock.now,
            ...(logStream !== undefined ? { logStream } : {}),
          });
        },
        async stop() {
          const h = handle;
          handle = null;
          await h?.close();
        },
        async runOnce() {
          for (const ext of tier.handle.extensions) await ext.runOnce?.();
        },
      };
      tiers.set(id, tier);
    }
    for (const id of START_ORDER) await tiers.get(id)?.start();

    const getTierOrThrow = (id: string): E2eTier => {
      const t = tiers.get(id);
      if (t === undefined) throw new Error(`no e2e tier ${id}`);
      return t;
    };

    const request = async <T>(
      tierId: string,
      method: 'GET' | 'POST',
      path: string,
      options: { body?: unknown; token?: string; headers?: Record<string, string> } = {},
    ): Promise<HttpResult<T>> => {
      const headers: Record<string, string> = { ...options.headers };
      if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
      let body: string | undefined;
      if (method === 'POST') {
        headers['content-type'] = 'application/json';
        body = JSON.stringify(options.body ?? {});
      }
      const res = await fetch(`http://127.0.0.1:${getTierOrThrow(tierId).port}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
      });
      return { status: res.status, headers: res.headers, body: (await readBody(res)) as T };
    };

    const cluster: E2eCluster = {
      cfg,
      configPath,
      clock,
      keysDir,
      federalKeysDir,
      tier: getTierOrThrow,
      statesKey() {
        return b64uToBytes(readStatesFpKeyFile(statesFpKeyPath(keysDir)).secretKey, 32);
      },
      async identity(id) {
        const info = getTier(cfg, id);
        return loadTierIdentity({
          tierId: id,
          kind: info.kind,
          keysDir,
          envSecretKey: null,
          expectedPublicKey: info.publicKey,
        });
      },
      async sql<R extends pg.QueryResultRow>(
        tierId: string,
        text: string,
        values: unknown[] = [],
      ): Promise<R[]> {
        const client = new pg.Client({
          connectionString: superuserUrlFor(demoDb(tierId).database),
        });
        await client.connect();
        try {
          return (await client.query<R>(text, values)).rows;
        } finally {
          await client.end();
        }
      },
      async bootstrapRegistrar(countyId) {
        // A one-connection superuser pool, so the running tier keeps the app role's connections.
        const pool = createPool(superuserUrlFor(demoDb(countyId).database), 1);
        try {
          // The code is hashed with the county's own key (DESIGN 6), as admin:bootstrap does.
          const out = await bootstrapRegistrar(pool, {
            countyId,
            codeTtlMs: 900_000,
            now: clock.now,
            codeHasher: await cluster.identity(countyId),
          });
          return { principalId: out.principalId, code: out.code, expiresAt: out.expiresAt };
        } finally {
          await pool.end();
        }
      },
      async bootstrapAdmin() {
        const pool = createPool(superuserUrlFor(demoDb(cfg.federal.id).database), 1);
        try {
          const out = await bootstrapAdmin(pool, {
            codeTtlMs: 900_000,
            now: clock.now,
            codeHasher: await cluster.identity(cfg.federal.id),
          });
          return { principalId: out.principalId, code: out.code, expiresAt: out.expiresAt };
        } finally {
          await pool.end();
        }
      },
      request,
      baseUrl(tierId) {
        return `http://127.0.0.1:${getTierOrThrow(tierId).port}`;
      },
      databaseUrls() {
        const out: Record<string, string> = {};
        for (const id of START_ORDER) {
          const db = demoDb(id);
          out[`DATABASE_URL_${envSuffix(id)}`] = db.app;
          out[`MIGRATION_DATABASE_URL_${envSuffix(id)}`] = db.owner;
        }
        return out;
      },
      async signedRequest<T>(
        signer: TierIdentity | null,
        tierId: string,
        method: 'GET' | 'POST',
        path: string,
        options: { body?: unknown; audience?: string; tamper?: (text: string) => string } = {},
      ) {
        const text = method === 'POST' ? JSON.stringify(options.body ?? {}) : '';
        const bytes = new TextEncoder().encode(text);
        const headers: Record<string, string> =
          signer === null
            ? {}
            : signRequest(signer, {
                method,
                path,
                audience: options.audience ?? tierId,
                body: method === 'POST' ? bytes : new Uint8Array(0),
                // Real time: request signing and its skew check use Date.now(), never the
                // shared (possibly pinned or advanced) clock.
                nowMs: Date.now(),
              });
        if (method === 'POST') headers['content-type'] = 'application/json';
        const sent = options.tamper ? options.tamper(text) : text;
        const send = async (): Promise<HttpResult<T>> => {
          const res = await fetch(`http://127.0.0.1:${getTierOrThrow(tierId).port}${path}`, {
            method,
            headers,
            ...(method === 'POST' ? { body: sent } : {}),
          });
          return { status: res.status, headers: res.headers, body: (await readBody(res)) as T };
        };
        const first = await send();
        return { ...first, replay: send };
      },
      async close() {
        for (const id of [...START_ORDER].reverse()) {
          await tiers
            .get(id)
            ?.stop()
            .catch(() => undefined);
        }
        await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      },
    };
    return cluster;
  } catch (error) {
    for (const id of [...START_ORDER].reverse()) {
      await tiers
        .get(id)
        ?.stop()
        .catch(() => undefined);
    }
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    throw error;
  }
}
