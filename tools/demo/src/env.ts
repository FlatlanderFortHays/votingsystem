// The environment the demo hands the launcher (DESIGN 17; Phase 4a spec 4.13). From the inherited
// shell environment it strips everything the launcher strips (database URLs, signing keys, test
// URLs, K_states) plus VS_CONFIG_PATH and VS_KEYS_DIR, so no shell value can point a tier at
// another database, config or key. Then it forces the demo's own local database URLs and the dev
// modes, and sets defaults the shell may override. The demo never reads .env.
import { listDatabaseSpecs, connectionUrl } from '@vs/db/plan';
import { envSuffix, type JurisdictionsConfig } from '@vs/shared';

export const STRIPPED_ENV_RE: readonly RegExp[] = [
  /^(MIGRATION_)?DATABASE_URL/,
  /^TIER_SIGNING_KEY/,
  /^(REMOTE_)?TEST_/,
  /^STATES_FP_KEY$/,
  /^VS_CONFIG_PATH$/,
  /^VS_KEYS_DIR$/,
];

export const FORCED_TIER_ENV: Readonly<Record<string, string>> = {
  VS_WEB_MODE: 'dev',
  VS_PEER_MODE: 'dev',
  RATE_LIMIT_MULTIPLIER: '1000',
};

export const DEFAULT_TIER_ENV: Readonly<Record<string, string>> = {
  LOG_LEVEL: 'warn',
  REGISTRATION_SYNC_INTERVAL_MS: '1000',
  ELECTION_SYNC_INTERVAL_MS: '2000',
};

/** The inherited environment without anything a tier must not inherit. */
export function strippedEnv(
  inherited: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(inherited)) {
    if (value === undefined) continue;
    if (STRIPPED_ENV_RE.some((re) => re.test(key))) continue;
    out[key] = value;
  }
  return out;
}

/** app and owner URLs of every tier database on the local PostgreSQL (hold passwords). */
export function localDatabaseUrls(
  cfg: JurisdictionsConfig,
  passwords: ReadonlyMap<string, string>,
  pgPort: number,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const spec of listDatabaseSpecs(cfg, 'demo')) {
    if (spec.tierId === null) continue;
    const pw = (role: string): string => {
      const p = passwords.get(role);
      if (p === undefined) throw new Error(`no password for role ${role}`);
      return p;
    };
    const suffix = envSuffix(spec.tierId);
    out[`DATABASE_URL_${suffix}`] = connectionUrl(
      spec.appRole,
      pw(spec.appRole),
      '127.0.0.1',
      pgPort,
      spec.database,
    );
    out[`MIGRATION_DATABASE_URL_${suffix}`] = connectionUrl(
      spec.ownerRole,
      pw(spec.ownerRole),
      '127.0.0.1',
      pgPort,
      spec.database,
    );
  }
  return out;
}

/** The merged env planInstances takes: defaults < shell (stripped) < forced < local DB URLs. */
export function mergedTierEnv(
  inherited: Readonly<Record<string, string | undefined>>,
  databaseUrls: Readonly<Record<string, string>>,
): Record<string, string> {
  return {
    ...DEFAULT_TIER_ENV,
    ...strippedEnv(inherited),
    ...FORCED_TIER_ENV,
    ...databaseUrls,
  };
}
