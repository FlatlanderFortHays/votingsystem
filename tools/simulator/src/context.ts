// What every job shares: the config, the HTTP client, sim-data, the actors' in-memory sessions and
// the voter cache the status view reads. Voter flows run through forEachLimited with
// MAX_VOTER_FLOWS, and only one job runs at a time, so at most 8 are in flight overall.
import type { JurisdictionsConfig, SimManualCode, SimStatus } from '@vs/shared';
import type { ActorSession, WebIdentity } from './actors.js';
import type { SimLog } from './log.js';
import type { Random } from './popularity.js';
import type { SimStore, SimVoter } from './store.js';
import type { TierClient } from './tiers.js';

export interface BootstrapCodes {
  /** A fresh election-admin bootstrap code at federal (like admin:bootstrap --tier federal). */
  admin(): Promise<string>;
  /** A fresh registrar bootstrap code for one county. */
  registrar(countyId: string): Promise<string>;
}

export const MAX_VOTER_FLOWS = 8;

export interface SimContext {
  readonly cfg: JurisdictionsConfig;
  readonly configPath: string;
  readonly trusteesDir: string;
  readonly instanceId: string;
  readonly bootstrap: BootstrapCodes | null;
  readonly web: WebIdentity;
  readonly client: TierClient;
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
  /** Codes for applicants the simulator did not create, by application id (memory only). */
  readonly manualCodes: Map<string, SimManualCode>;
  /** The newest election the simulator randomized. */
  election: SimStatus['election'];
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
