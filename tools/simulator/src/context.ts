// What every job shares: the config, the HTTP client, sim-data, the actors' in-memory sessions and
// the voter cache the status view reads. Voter flows run through forEachLimited with
// MAX_VOTER_FLOWS, and only one job runs at a time, so at most 8 are in flight overall. The
// automatic simulated registrar (auto-approve.ts) shares the registrar sessions and the held codes.
import type { JurisdictionsConfig, SimManualCode, SimMode, SimYearView } from '@vs/shared';
import type { RetrySchedule, VoteDriver, VoteRunResult, VotingClientEnv } from '@vs/voting-client';
import type { ActorSession, WebIdentity } from './actors.js';
import type { SimLog } from './log.js';
import type { Random } from './popularity.js';
import type { SimIndexEntry, SimStore, SimVoter, SimVotesFile } from './store.js';
import type { TierClient } from './tiers.js';

/** @vs/voting-client's runVote (the website's own flow); tests inject a stub. */
export type RunVoteFn = (env: VotingClientEnv, driver: VoteDriver) => Promise<VoteRunResult>;

/** Simulate voting's settings (Phase 4b spec 6.4). */
export interface VoteSettings {
  concurrency: number; // voter flows in flight (default SIM_VOTE.concurrency)
  retry: RetrySchedule; // the cast and setup-call schedule (default SIMULATOR_RETRY)
  keyReadyPollMs: number; // SIM_VOTE.keyReadyPollMs
  keyReadyTimeoutMs: number; // default SIM_VOTE.keyReadyTimeoutMs
  runVote: RunVoteFn;
}

export interface BootstrapCodes {
  /** A fresh election-admin bootstrap code at federal (like admin:bootstrap --tier federal). */
  admin(): Promise<string>;
  /** A fresh registrar bootstrap code for one county. */
  registrar(countyId: string): Promise<string>;
}

/**
 * One visitor's grant (hosting spec 4.4): a NEW principal and its one-time bootstrap code, made
 * exactly like `npm run admin:bootstrap` (server-core's BootstrapResult has this shape). The code
 * goes only into the requester's HTTP answer: never logged, stored or shown in the status.
 */
export interface AccessGrant {
  principalId: string; // uuid
  code: string; // XXXX-XXXX-XXXX
  expiresAt: Date;
}

/** The demo process's grant callback (tools/demo database.ts demoAccessGrants). */
export interface AccessGrants {
  /** A new election admin at federal. */
  admin(): Promise<AccessGrant>;
  /** A new registrar of this county (a configured county id; the simulator checks it first). */
  registrar(countyId: string): Promise<AccessGrant>;
}

export const MAX_VOTER_FLOWS = 8;

export interface SimContext {
  readonly cfg: JurisdictionsConfig;
  readonly configPath: string;
  readonly trusteesDir: string;
  readonly instanceId: string;
  readonly bootstrap: BootstrapCodes | null;
  /** 'local' (`npm run demo`) or 'public' (`npm run host`; hosting spec 4.1). */
  readonly mode: SimMode;
  /** Visitors' registrar and admin grants (hosting spec 4.4); null: become-* answer 503. */
  readonly access: AccessGrants | null;
  /** The web identity of the simulator's passkeys and its Origin header: cfg.web.dev in local
   *  mode, cfg.web.production in public mode. */
  readonly web: WebIdentity;
  readonly client: TierClient;
  /** A tier's base URL (no trailing slash) and the fetch the tier client uses: Simulate voting
   *  hands both to @vs/voting-client, which makes its own requests exactly as the website does. */
  readonly tierUrl: (tierId: string) => string;
  readonly fetch: typeof fetch;
  readonly vote: VoteSettings;
  readonly store: SimStore;
  readonly log: SimLog;
  readonly now: () => Date;
  readonly random: Random;
  readonly pollIntervalMs: number;
  readonly registeredTimeoutMs: number;
  readonly followTimeoutMs: number;
  /** Logged-in actors (memory only). */
  admin: ActorSession | null;
  readonly registrars: Map<string, ActorSession>;
  /** Simulated voters per county, as last read from or written to sim-data. */
  readonly voters: Map<string, SimVoter[]>;
  /** Codes for applicants the simulator did not create, by application id (memory only; released
   *  only through POST /sim/my-code to the holder of the application's status token). */
  readonly manualCodes: Map<string, SimManualCode>;
  /**
   * Code requests (site restructure B5): applications whose own browser asked POST /sim/my-code
   * while the county said `registered` and no code was held, by application id, oldest first
   * (memory only; at most SIM_AUTO_APPROVE.maxWantedCodes, dropped after wantedCodeTtlMs). The
   * automatic simulated registrar issues them a code on its next pass.
   */
  readonly codeRequests: Map<string, CodeRequest>;
  /** Starts the automatic simulated registrar's next pass early; a no-op without one. */
  nudgeApprover: () => void;
  /**
   * The simulator's elections (sim-data/elections-index.json as last read or written), newest
   * first. The v5 status lists them; the frozen v4 status shows the newest as `election`.
   */
  elections: SimIndexEntry[];
  /**
   * Simulate voting's votes files as last read or written, by election id, then county id (loaded
   * at startup for the newest SIM_VOTES_CACHED_AT_START elections, and kept for every election a
   * vote job ran on). The status reads counts from it.
   */
  readonly votes: Map<string, Map<string, SimVotesFile>>;
  /**
   * The demo year as the simulator last read it from federal's GET /demo-year (Phase 5a spec 7.5):
   * records verified against the PINNED federal key; current = max(calendar year, newest verified
   * record) while federal's DEMO_YEAR_ENABLED is on.
   */
  year: SimYearView;
  /**
   * DMV check-ins (Phase 5a spec 7.9), by application id, oldest first: a person's own submitted
   * application whose browser checked in (POST /sim/check-in, proved by its status token). Memory
   * only, never logged; at most SIM_CHECK_IN.max, each dropped after SIM_CHECK_IN.ttlMs. The
   * automatic simulated registrar approves these at once.
   */
  readonly checkIns: Map<string, CheckIn>;
  /**
   * Applications used for "Lost your passkey?" (POST /sim/recovery-check-in), by application id:
   * the automatic simulated registrar never approves them (memory only, bounded like checkIns).
   */
  readonly recoveryVehicles: Map<string, CheckIn>;
}

/** A remembered check-in (or recovery vehicle): its county and when (sim.now() ms). */
export interface CheckIn {
  countyId: string;
  atMs: number;
}

/** The newest N elections' votes files are loaded at startup (the v5 status shows their voting). */
export const SIM_VOTES_CACHED_AT_START = 5;

export interface CodeRequest {
  countyId: string;
  atMs: number; // sim.now() when the applicant last asked
}

/** Records a code request (newest last; the oldest dropped beyond `max`). */
export function recordCodeRequest(
  requests: Map<string, CodeRequest>,
  applicationId: string,
  request: CodeRequest,
  max: number,
): void {
  requests.delete(applicationId);
  requests.set(applicationId, request);
  while (requests.size > max) {
    const oldest = requests.keys().next();
    if (oldest.done === true) break;
    requests.delete(oldest.value);
  }
}

/** Runs `fn` over `items` with at most `size` in flight; rejects with the first error. */
export async function forEachLimited<T>(
  items: readonly T[],
  size: number,
  fn: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failed: { error: unknown } | null = null;
  const worker = async (): Promise<void> => {
    while (failed === null && next < items.length) {
      const i = next++;
      try {
        await fn(items[i] as T, i);
      } catch (error) {
        failed ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  if (failed !== null) throw (failed as { error: unknown }).error;
}
