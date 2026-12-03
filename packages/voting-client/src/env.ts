// How the website and the simulator reach a county's three tiers and which keys they pin.
// Browser-safe: no Node API, no storage of any kind.
import { randomBytes } from '@vs/crypto';
import { getTier, stateOfCounty, type JurisdictionsConfig } from '@vs/shared';
import { AbortedError } from './errors.js';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
export type TierRole = 'county' | 'state' | 'federal';
export const TIER_ROLES: readonly TierRole[] = ['county', 'state', 'federal'];

export interface VotingClientEnv {
  /** Pinned tier keys come ONLY from here. */
  cfg: JurisdictionsConfig;
  /** Base URL of a tier, no trailing slash. */
  tierUrl: (tierId: string) => string;
  fetch: FetchLike;
  /** Added to every request (the simulator: { origin }). */
  headers?: Readonly<Record<string, string>>;
  /** Default Date.now. */
  now?: () => number;
  /** Default: setTimeout-based and abortable. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Ballot randomness. Default @vs/crypto randomBytes; never a seeded or non-crypto generator. */
  rng?: (n: number) => Uint8Array;
}

export interface CountyTiers {
  county: string;
  state: string;
  federal: string;
}

/** The three tiers that hold a county's ballots. Throws for an unknown county. */
export function tiersForCounty(cfg: JurisdictionsConfig, countyId: string): CountyTiers {
  return { county: countyId, state: stateOfCounty(cfg, countyId), federal: cfg.federal.id };
}

export function tierIdFor(cfg: JurisdictionsConfig, countyId: string, role: TierRole): string {
  return tiersForCounty(cfg, countyId)[role];
}

/** The tier's public key pinned in config (base64url). Throws when config has none. */
export function pinnedTierKey(cfg: JurisdictionsConfig, tierId: string): string {
  const key = getTier(cfg, tierId).publicKey;
  if (key === null) throw new Error(`config pins no public key for tier "${tierId}"`);
  return key;
}

/** An abortable setTimeout wait; rejects with AbortedError when `signal` aborts. */
export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new AbortedError());
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new AbortedError());
    };
    const timer = setTimeout(
      () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      },
      Math.max(0, ms),
    );
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function envNow(env: VotingClientEnv): number {
  return (env.now ?? Date.now)();
}

export function envSleep(env: VotingClientEnv, ms: number, signal?: AbortSignal): Promise<void> {
  return (env.sleep ?? defaultSleep)(ms, signal);
}

export function envRng(env: VotingClientEnv): (n: number) => Uint8Array {
  return env.rng ?? randomBytes;
}

/** Throws AbortedError when the signal has aborted. */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw new AbortedError();
}
