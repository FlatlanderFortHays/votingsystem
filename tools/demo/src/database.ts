// The demo's local PostgreSQL (DESIGN 17; Phase 4a spec 8.2 step 4): the same embedded server
// `npm test` uses, here persistent in demo-data/pg, listening on 127.0.0.1 only. The first run
// generates every password, writes secrets.json (0600) before initdb, applies the real bootstrap
// plan for the config's demo databases and writes demo.json with a new instanceId; later runs
// start it with the stored superuser password. Nothing here reads .env or connects anywhere but
// 127.0.0.1:<pgPort>. Hosted mode (`npm run host`, hosting spec 2.2, 2.3) uses the same code on
// host-data/ instead of demo-data/; messages name the folder and command of the mode in use.
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { buildBootstrapPlan, listDatabaseSpecs } from '@vs/db/plan';
import { createPool, loadTierIdentity, type TierIdentity } from '@vs/server-core';
import { bootstrapAdmin, bootstrapRegistrar } from '@vs/server-core/auth';
import { envSuffix, getTier, type JurisdictionsConfig } from '@vs/shared';
import type { AccessGrant, AccessGrants, BootstrapCodes } from '@vs/simulator';
import {
  applyBootstrapPlan,
  startLocalPostgres,
  type LocalPostgres,
} from '@vs/test-harness/postgres';
import type { DemoPaths } from './paths.js';
import {
  DEMO_INFO_FORMAT,
  ensurePrivateDir,
  generateDemoSecrets,
  missingRoles,
  passwordMap,
  readDemoInfo,
  readDemoSecrets,
  writePrivateJson,
  type DemoInfo,
  type DemoSecrets,
} from './secrets.js';

export const DEMO_MAX_CONNECTIONS = 300;
export const BOOTSTRAP_CODE_TTL_MS = 900_000;

export class DemoStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DemoStateError';
  }
}

export type DatabaseState =
  { kind: 'first_run' } | { kind: 'ready'; secrets: DemoSecrets; info: DemoInfo };

/**
 * What demo-data/ holds: nothing yet (first run), or a finished first run. A half-finished first
 * run, or demo-data/ made for another config, is a DemoStateError telling how to recover.
 */
export async function inspectDatabaseState(
  paths: DemoPaths,
  cfg: JurisdictionsConfig,
): Promise<DatabaseState> {
  const secrets = await readDemoSecrets(paths.secretsFile);
  const info = await readDemoInfo(paths.demoFile);
  const dir = paths.dataName;
  const reset = `${paths.command} -- --reset --yes`;
  if (secrets === null) {
    if (info !== null || existsSync(join(paths.pgDir, 'PG_VERSION'))) {
      throw new DemoStateError(`${dir}/ has a database but no secrets.json; run ${reset}`);
    }
    return { kind: 'first_run' };
  }
  if (info === null) {
    throw new DemoStateError(
      `a previous first run did not finish (${dir}/demo.json is missing); run ${reset}`,
    );
  }
  const missing = missingRoles(cfg, secrets);
  if (missing.length > 0) {
    throw new DemoStateError(
      `${dir}/ was made for another config (no database role for ${missing.length} of its roles); run ${reset}`,
    );
  }
  return { kind: 'ready', secrets, info };
}

export interface PreparedDatabase {
  pg: LocalPostgres;
  secrets: DemoSecrets;
  info: DemoInfo;
  firstRun: boolean;
}

export async function prepareDatabase(
  paths: DemoPaths,
  cfg: JurisdictionsConfig,
  pgPort: number,
  out: (line: string) => void,
  options: {
    now?: () => Date;
    /** Called as soon as the passwords are known (the caller's redactor). */
    onSecrets?: (secrets: DemoSecrets) => void;
    /** Every PostgreSQL log line (the hosted demo forwards the serious ones; see hosted.ts). */
    onPostgresLog?: (line: string) => void;
  } = {},
): Promise<PreparedDatabase> {
  const now = options.now ?? ((): Date => new Date());
  const state = await inspectDatabaseState(paths, cfg);
  await ensurePrivateDir(paths.demoData);
  if (state.kind === 'ready') {
    options.onSecrets?.(state.secrets);
    const pg = await startLocalPostgres({
      dataDir: paths.pgDir,
      port: pgPort,
      superuserPassword: state.secrets.superuserPassword,
      persistent: true,
      maxConnections: DEMO_MAX_CONNECTIONS,
      ...(options.onPostgresLog !== undefined ? { onLog: options.onPostgresLog } : {}),
    });
    return { pg, secrets: state.secrets, info: state.info, firstRun: false };
  }

  out(`[demo] first run: creating the local PostgreSQL in ${paths.dataName}/pg`);
  const secrets = generateDemoSecrets(cfg);
  options.onSecrets?.(secrets);
  // Before initdb: a crash after this point leaves passwords nobody lost.
  await writePrivateJson(paths.secretsFile, secrets);
  const pg = await startLocalPostgres({
    dataDir: paths.pgDir,
    port: pgPort,
    superuserPassword: secrets.superuserPassword,
    persistent: true,
    maxConnections: DEMO_MAX_CONNECTIONS,
    ...(options.onPostgresLog !== undefined ? { onLog: options.onPostgresLog } : {}),
  });
  try {
    await applyBootstrapPlan(pg, buildBootstrapPlan(cfg, 'demo', passwordMap(secrets)));
    const info: DemoInfo = {
      format: DEMO_INFO_FORMAT,
      instanceId: randomUUID(),
      bootstrappedAt: now().toISOString(),
      pgPort,
    };
    await writePrivateJson(paths.demoFile, info);
    out(`[demo] created ${listDatabaseSpecs(cfg, 'demo').length} databases and their roles`);
    return { pg, secrets, info, firstRun: true };
  } catch (error) {
    await pg.stop().catch(() => undefined);
    throw error;
  }
}

/**
 * Each tier's identity, loaded once from `keysDir` (checked against the config's public key) on
 * first use: bootstrap codes are stored under the tier's keyed hash (DESIGN 6), exactly as
 * `npm run admin:bootstrap` stores them. The secret stays inside the identity; nothing is logged.
 */
function tierIdentities(
  cfg: JurisdictionsConfig,
  keysDir: string,
): (tierId: string) => Promise<TierIdentity> {
  const cache = new Map<string, Promise<TierIdentity>>();
  return (tierId) => {
    let identity = cache.get(tierId);
    if (identity === undefined) {
      const tier = getTier(cfg, tierId);
      identity = loadTierIdentity({
        tierId,
        kind: tier.kind,
        keysDir,
        envSecretKey: null,
        expectedPublicKey: tier.publicKey,
      });
      // A failed load is not cached: the next call tries again.
      identity.catch(() => cache.delete(tierId));
      cache.set(tierId, identity);
    }
    return identity;
  };
}

/**
 * The simulator's first-run codes (DESIGN 20): each call opens a one-connection pool on that
 * tier's app-role URL, issues one bootstrap code exactly like `npm run admin:bootstrap` (hashed
 * with the tier's key from `keysDir`), closes the pool and returns only the code, in memory.
 * Nothing here prints or stores a code.
 */
export function demoBootstrapCodes(
  cfg: JurisdictionsConfig,
  databaseUrls: Readonly<Record<string, string>>,
  options: { keysDir: string },
): BootstrapCodes {
  const appUrl = (tierId: string): string => {
    const url = databaseUrls[`DATABASE_URL_${envSuffix(tierId)}`];
    if (url === undefined) throw new Error(`no database for tier ${tierId}`);
    return url;
  };
  const identity = tierIdentities(cfg, options.keysDir);
  return {
    async admin() {
      const url = appUrl(cfg.federal.id); // first: a tier without a database is refused as such
      const codeHasher = await identity(cfg.federal.id);
      const pool = createPool(url, 1);
      try {
        return (await bootstrapAdmin(pool, { codeTtlMs: BOOTSTRAP_CODE_TTL_MS, codeHasher })).code;
      } finally {
        await pool.end();
      }
    },
    async registrar(countyId: string) {
      const url = appUrl(countyId); // first: a tier without a database is refused as such
      const codeHasher = await identity(countyId);
      const pool = createPool(url, 1);
      try {
        return (
          await bootstrapRegistrar(pool, {
            countyId,
            codeTtlMs: BOOTSTRAP_CODE_TTL_MS,
            codeHasher,
          })
        ).code;
      } finally {
        await pool.end();
      }
    },
  };
}

/**
 * Visitors' grants for the simulator's "Become a registrar" / "Become election admin" (hosting
 * spec 2.9, 4.4): the same pattern as demoBootstrapCodes, but each call creates a NEW principal
 * (bootstrapAdmin / bootstrapRegistrar always do) and returns its id with the one-time code and its
 * expiry, so every action of that account is attributable. Never logs; an error passes up (the
 * simulator hides its message, which may hold a database URL).
 */
export function demoAccessGrants(
  cfg: JurisdictionsConfig,
  databaseUrls: Readonly<Record<string, string>>,
  options: { keysDir: string },
): AccessGrants {
  const appUrl = (tierId: string): string => {
    const url = databaseUrls[`DATABASE_URL_${envSuffix(tierId)}`];
    if (url === undefined) throw new Error(`no database for tier ${tierId}`);
    return url;
  };
  const identity = tierIdentities(cfg, options.keysDir);
  const grant = (r: { principalId: string; code: string; expiresAt: Date }): AccessGrant => ({
    principalId: r.principalId,
    code: r.code,
    expiresAt: r.expiresAt,
  });
  return {
    async admin() {
      const url = appUrl(cfg.federal.id); // first: a tier without a database is refused as such
      const codeHasher = await identity(cfg.federal.id);
      const pool = createPool(url, 1);
      try {
        return grant(await bootstrapAdmin(pool, { codeTtlMs: BOOTSTRAP_CODE_TTL_MS, codeHasher }));
      } finally {
        await pool.end();
      }
    },
    async registrar(countyId: string) {
      const url = appUrl(countyId); // first: a tier without a database is refused as such
      const codeHasher = await identity(countyId);
      const pool = createPool(url, 1);
      try {
        return grant(
          await bootstrapRegistrar(pool, {
            countyId,
            codeTtlMs: BOOTSTRAP_CODE_TTL_MS,
            codeHasher,
          }),
        );
      } finally {
        await pool.end();
      }
    },
  };
}
