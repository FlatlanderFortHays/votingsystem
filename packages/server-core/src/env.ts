import { fileURLToPath } from 'node:url';
import { B64U32_RE, TIER_ID_RE } from '@vs/shared';
import { DEFAULT_CONFIG_PATH, DEFAULT_KEYS_DIR } from '@vs/shared/node';

export const COMMON_MIGRATIONS_DIR: string = fileURLToPath(
  new URL('../migrations/', import.meta.url),
);

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
const LOG_LEVELS: readonly LogLevel[] = [
  'fatal',
  'error',
  'warn',
  'info',
  'debug',
  'trace',
  'silent',
];

export interface ServerEnv {
  tierId: string;
  host: string;
  port: number | null;
  databaseUrl: string;
  migrationDatabaseUrl: string | null;
  dbPoolMax: number;
  configPath: string;
  keysDir: string;
  tierSigningKey: string | null;
  peerMode: 'dev' | 'public';
  webMode: 'dev' | 'production';
  reconcileEnabled: boolean;
  reconcileIntervalMs: number;
  reconcileGraceMs: number;
  reconcileUnreachableMs: number;
  peerTimeoutMs: number;
  requestMaxSkewMs: number;
  logLevel: LogLevel;
  sessionIdleMs: number;
  sessionAbsoluteMs: number;
  enrollmentCodeTtlMs: number;
  webauthnChallengeTtlMs: number;
  rateLimitMultiplier: number;
  /** Requests a tier classifies as local (hosting spec 3.1): production web mode, a loopback socket
   *  and no cf-connecting-ip header, i.e. the simulator and peers, never the front proxy. Default:
   *  the same as rateLimitMultiplier. */
  localRateLimitMultiplier: number;
  /** Federal only: POST /elections answers 409 election_limit once this many elections exist
   *  (hosted mode sets 90, below MAX_ELECTION_LIST). null: no limit. */
  electionLimit: number | null;
  /** County only: POST /applications answers 409 application_limit once this county database
   *  holds this many applications (hosted mode sets 2000). null: no limit. */
  applicationLimit: number | null;
  /** Federal only, production web mode: a visitor's POST /elections (any cf-connecting-ip) answers
   *  409 election_limit once this many elections not made by the simulator (ids not starting with
   *  'sim-', which visitors may not use) exist, so visitors can never fill what Randomize needs.
   *  At most electionLimit. null: no separate visitor limit. */
  visitorElectionLimit: number | null;
  /** County only, production web mode: a visitor's POST /applications answers 409
   *  application_limit once the county holds this many applications, keeping the rest of
   *  applicationLimit for the simulator's voters. At most applicationLimit. null: none. */
  visitorApplicationLimit: number | null;
  registrationSyncEnabled: boolean;
  registrationSyncIntervalMs: number;
  electionSyncEnabled: boolean;
  electionSyncIntervalMs: number;
  /** Phase 4b: the highest ballot seq an alias may cast (re-votes = limit - 1). null: no limit.
   *  Must be identical at every tier, or a re-vote could be stored at some tiers only (hosted
   *  mode sets 20). */
  ballotSeqLimit: number | null;
  /** County only: the roster push retry loop (voting keys not yet stored at state or federal). */
  rosterPushEnabled: boolean;
  rosterPushIntervalMs: number;
  /** Phase 5a: accept federal's signed "Start next year" records (DEMO_YEAR_ENABLED, default
   *  false). Off: a tier ignores every stored record (its current year is the calendar year),
   *  followers apply none, and federal refuses POST /demo-year. `npm run demo` and `npm run host`
   *  force it on; never set it in a real deployment. */
  demoYearEnabled: boolean;
}

// Tiers are only ever reached through the local tunnel end or a reverse proxy on the same host,
// so binding anything but loopback would expose a tier directly (spec 9.1).
export function isLoopbackHost(host: string): boolean {
  if (host === 'localhost' || host === '::1') return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return m !== null && m.slice(1).every((part) => Number(part) <= 255);
}

const DECIMAL_RE = /^\d{1,15}$/;
// Largest delay setTimeout honours; anything larger fires after 1 ms (TimeoutOverflowWarning).
export const MAX_TIMER_MS = 2_147_483_647;

export function parseServerEnv(env: NodeJS.ProcessEnv): ServerEnv {
  const problems: string[] = [];
  // Empty strings count as unset, so `FOO=` in an env file does not silently become a value.
  const get = (name: string): string | undefined => {
    const v = env[name];
    return v === undefined || v === '' ? undefined : v;
  };
  const fail = (name: string, message: string): void => {
    problems.push(`${name}: ${message}`);
  };
  const required = (name: string): string => {
    const v = get(name);
    if (v === undefined) fail(name, 'is required');
    return v ?? '';
  };
  const int = (name: string, fallback: number, min: number, max: number): number => {
    const v = get(name);
    if (v === undefined) return fallback;
    if (!DECIMAL_RE.test(v)) {
      fail(name, `must be an integer, got "${v}"`);
      return fallback;
    }
    const n = Number(v);
    if (n < min || n > max) fail(name, `must be between ${min} and ${max}, got ${n}`);
    return n;
  };
  const choice = <T extends string>(name: string, fallback: T, allowed: readonly T[]): T => {
    const v = get(name);
    if (v === undefined) return fallback;
    if (!(allowed as readonly string[]).includes(v)) {
      fail(name, `must be one of ${allowed.join(', ')}, got "${v}"`);
      return fallback;
    }
    return v as T;
  };

  const tierId = required('TIER_ID');
  if (tierId !== '' && !TIER_ID_RE.test(tierId)) fail('TIER_ID', `invalid tier id "${tierId}"`);

  const host = get('HOST') ?? '127.0.0.1';
  if (!isLoopbackHost(host)) {
    fail('HOST', `must be a loopback address (127.x.x.x, ::1 or localhost), got "${host}"`);
  }

  const portRaw = get('PORT');
  const port = portRaw === undefined ? null : int('PORT', 0, 0, 65535);

  const databaseUrl = required('DATABASE_URL');
  const migrationDatabaseUrl = get('MIGRATION_DATABASE_URL') ?? null;
  for (const [name, value] of [
    ['DATABASE_URL', databaseUrl],
    ['MIGRATION_DATABASE_URL', migrationDatabaseUrl],
  ] as const) {
    if (value === null || value === '') continue;
    let ok = false;
    try {
      const u = new URL(value);
      ok = u.protocol === 'postgres:' || u.protocol === 'postgresql:';
    } catch {
      ok = false;
    }
    // Never echo the URL: it carries a password.
    if (!ok) fail(name, 'must be a postgres:// URL');
  }

  const dbPoolMax = int('DB_POOL_MAX', 3, 1, 4);

  const tierSigningKey = get('TIER_SIGNING_KEY') ?? null;
  if (tierSigningKey !== null && !B64U32_RE.test(tierSigningKey)) {
    fail('TIER_SIGNING_KEY', 'must be a canonical base64url 32-byte seed');
  }

  const bool = (name: string, fallback: boolean): boolean => {
    const v = get(name);
    if (v === undefined) return fallback;
    if (v === 'true') return true;
    if (v === 'false') return false;
    fail(name, `must be true or false, got "${v}"`);
    return fallback;
  };
  const reconcileEnabled = bool('RECONCILE_ENABLED', true);
  const rateLimitMultiplier = int('RATE_LIMIT_MULTIPLIER', 1, 1, 100_000);
  const optionalLimit = (name: string, max: number): number | null =>
    get(name) === undefined ? null : int(name, 1, 1, max);

  const result: ServerEnv = {
    tierId,
    host,
    port,
    databaseUrl,
    migrationDatabaseUrl,
    dbPoolMax,
    configPath: get('VS_CONFIG_PATH') ?? DEFAULT_CONFIG_PATH,
    keysDir: get('VS_KEYS_DIR') ?? DEFAULT_KEYS_DIR,
    tierSigningKey,
    peerMode: choice('VS_PEER_MODE', 'dev', ['dev', 'public'] as const),
    webMode: choice('VS_WEB_MODE', 'dev', ['dev', 'production'] as const),
    reconcileEnabled,
    // Both become setTimeout delays; Node turns any delay above 2^31 - 1 ms into 1 ms.
    reconcileIntervalMs: int('RECONCILE_INTERVAL_MS', 10_000, 100, MAX_TIMER_MS),
    reconcileGraceMs: int('RECONCILE_GRACE_MS', 30_000, 0, Number.MAX_SAFE_INTEGER),
    reconcileUnreachableMs: int('RECONCILE_UNREACHABLE_MS', 300_000, 0, Number.MAX_SAFE_INTEGER),
    peerTimeoutMs: int('PEER_TIMEOUT_MS', 3_000, 100, MAX_TIMER_MS),
    requestMaxSkewMs: int('REQUEST_MAX_SKEW_MS', 60_000, 1_000, Number.MAX_SAFE_INTEGER),
    logLevel: choice('LOG_LEVEL', 'info', LOG_LEVELS),
    sessionIdleMs: int('SESSION_IDLE_MS', 1_800_000, 1_000, 86_400_000),
    sessionAbsoluteMs: int('SESSION_ABSOLUTE_MS', 28_800_000, 1_000, 604_800_000),
    enrollmentCodeTtlMs: int('ENROLLMENT_CODE_TTL_MS', 900_000, 1_000, 86_400_000),
    webauthnChallengeTtlMs: int('WEBAUTHN_CHALLENGE_TTL_MS', 300_000, 1_000, 3_600_000),
    rateLimitMultiplier,
    localRateLimitMultiplier: int('LOCAL_RATE_LIMIT_MULTIPLIER', rateLimitMultiplier, 1, 100_000),
    electionLimit: optionalLimit('ELECTION_LIMIT', 100_000),
    applicationLimit: optionalLimit('APPLICATION_LIMIT', 10_000_000),
    visitorElectionLimit: optionalLimit('VISITOR_ELECTION_LIMIT', 100_000),
    visitorApplicationLimit: optionalLimit('VISITOR_APPLICATION_LIMIT', 10_000_000),
    registrationSyncEnabled: bool('REGISTRATION_SYNC_ENABLED', true),
    registrationSyncIntervalMs: int('REGISTRATION_SYNC_INTERVAL_MS', 5_000, 100, MAX_TIMER_MS),
    electionSyncEnabled: bool('ELECTION_SYNC_ENABLED', true),
    electionSyncIntervalMs: int('ELECTION_SYNC_INTERVAL_MS', 5_000, 100, MAX_TIMER_MS),
    ballotSeqLimit: optionalLimit('BALLOT_SEQ_LIMIT', 1_000_000),
    rosterPushEnabled: bool('ROSTER_PUSH_ENABLED', true),
    rosterPushIntervalMs: int('ROSTER_PUSH_INTERVAL_MS', 5_000, 100, MAX_TIMER_MS),
    demoYearEnabled: bool('DEMO_YEAR_ENABLED', false),
  };
  for (const [visitorName, visitor, totalName, total] of [
    ['VISITOR_ELECTION_LIMIT', result.visitorElectionLimit, 'ELECTION_LIMIT', result.electionLimit],
    [
      'VISITOR_APPLICATION_LIMIT',
      result.visitorApplicationLimit,
      'APPLICATION_LIMIT',
      result.applicationLimit,
    ],
  ] as const) {
    if (visitor !== null && total !== null && visitor > total) {
      fail(visitorName, `must be at most ${totalName} (${total}), got ${visitor}`);
    }
  }
  if (problems.length > 0) throw new Error(`Invalid configuration: ${problems.join('; ')}`);
  return result;
}
