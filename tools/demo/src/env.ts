// The environment the demo hands the launcher (DESIGN 17; Phase 4a spec 4.13). From the inherited
// shell environment it strips everything the launcher strips (database URLs, signing keys, test
// URLs, K_states) plus VS_CONFIG_PATH and VS_KEYS_DIR, so no shell value can point a tier at
// another database, config or key. Then it forces the demo's own local database URLs and the dev
// modes, and sets defaults the shell may override. The demo never reads .env. Hosted mode
// (hosting spec 2.4) forces production web mode and the hosted bounds instead.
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
  // Phase 5a: "Start next year" (federal's signed demo-year record) is a demo-only feature.
  DEMO_YEAR_ENABLED: 'true',
};

export const DEFAULT_TIER_ENV: Readonly<Record<string, string>> = {
  LOG_LEVEL: 'warn',
  REGISTRATION_SYNC_INTERVAL_MS: '1000',
  ELECTION_SYNC_INTERVAL_MS: '2000',
  ROSTER_PUSH_INTERVAL_MS: '2000',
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

// ---- hosted mode (`npm run host`, hosting spec 2.4) ----

/** Forced for every tier in hosted mode: production web identity (the public site's origin and
 *  RP ID, CORS for it), peers on loopback, the local class's budget for the simulator and peers,
 *  and the hosted bounds (federal ELECTION_LIMIT, county APPLICATION_LIMIT). Visitors of the
 *  public site get only part of each (VISITOR_*), so whatever they create, the simulator keeps room
 *  for 70 Randomize elections and its at most 130 voters per county (SIM_MAX_VOTERS_PER_COUNTY).
 *  BALLOT_SEQ_LIMIT caps re-votes per alias (Phase 4b spec 8). */
export const HOSTED_FORCED_TIER_ENV: Readonly<Record<string, string>> = {
  VS_WEB_MODE: 'production',
  VS_PEER_MODE: 'dev', // peers stay on loopback http://127.0.0.1:<devPort>
  LOCAL_RATE_LIMIT_MULTIPLIER: '1000',
  ELECTION_LIMIT: '90',
  APPLICATION_LIMIT: '2000',
  VISITOR_ELECTION_LIMIT: '20',
  VISITOR_APPLICATION_LIMIT: '1800',
  // Phase 4b: at most 20 ballots per alias (19 re-votes); the same value at every tier, or a
  // re-vote could be stored at some tiers only.
  BALLOT_SEQ_LIMIT: '20',
  // Phase 5a: "Start next year" works on the public demo (rate-limited; a reset undoes it).
  DEMO_YEAR_ENABLED: 'true',
};

export const HOSTED_DEFAULT_TIER_ENV: Readonly<Record<string, string>> = {
  LOG_LEVEL: 'warn',
  REGISTRATION_SYNC_INTERVAL_MS: '1000',
  ELECTION_SYNC_INTERVAL_MS: '5000',
  ROSTER_PUSH_INTERVAL_MS: '2000',
};

/** defaults < shell (stripped) < forced < RATE_LIMIT_MULTIPLIER < local DB URLs */
export function hostedTierEnv(
  inherited: Readonly<Record<string, string | undefined>>,
  databaseUrls: Readonly<Record<string, string>>,
  o: { visitorRateMultiplier: number },
): Record<string, string> {
  return {
    ...HOSTED_DEFAULT_TIER_ENV,
    ...strippedEnv(inherited),
    ...HOSTED_FORCED_TIER_ENV,
    RATE_LIMIT_MULTIPLIER: String(o.visitorRateMultiplier),
    ...databaseUrls,
  };
}
