// The public mode's per-client and global limits (hosting spec 4.5). The simulator on the public
// site is fully open, so abuse is bounded by these fixed-window limits, one job at a time, bounded
// storage and bounded work, never by a password. The client key is addressBucket(cf-connecting-ip)
// (an IPv6 client is one /64), which the front proxy sets exactly once on every request.
//
// A check either `peek`s (the request may still be refused later: nothing is counted) or `hit`s
// (counted). Job starts and grants peek first and hit only once they actually started or were
// granted, so a 409 job_running, a bad body or a failed grant costs the visitor nothing; GET
// /sim/status (every version), POST /sim/my-code, /sim/check-in and /sim/recovery-check-in are
// counted on every request (a wrong status token included). Phase 5b adds Count and Simulate
// cheating (per client and global, peeked and hit like every job).
import { createHmac, randomBytes } from 'node:crypto';
import { SIM_PUBLIC_LIMITS, type SimRate } from '@vs/shared';
import { RateLimiter } from '@vs/shared/node';
import { SimHttpError } from './server.js';

export type SimLimitName = keyof typeof SIM_PUBLIC_LIMITS;

/** The key of the one shared bucket of a global limit. */
const GLOBAL_KEY = 'global';
/** Global limits share one bucket; the others are per client. */
const GLOBAL_LIMITS: ReadonlySet<SimLimitName> = new Set([
  'randomizeGlobal',
  'grantsGlobal',
  'voteGlobal',
  'closeGlobal',
  'nextYearGlobal',
  'countGlobal',
  'cheatGlobal',
]);

/** Readable texts for a 429 (the website shows its own text from the code and retry-after). */
const LIMIT_TEXT: Record<SimLimitName, string> = {
  statusPerClient: 'too many status requests from your address',
  jobsPerClient: 'too many simulator jobs started from your address',
  // POST /sim/randomize and POST /sim/elections count together (Phase 5a).
  randomizePerClient: 'too many new elections from your address',
  randomizeGlobal: 'too many new elections on this shared demo',
  grantsPerClient: 'too many registrar or admin accounts requested from your address',
  grantsGlobal: 'too many registrar or admin accounts requested on this shared demo',
  myCodePerClient: 'too many enrollment code requests from your address',
  votePerClient: 'too many Simulate voting runs from your address',
  voteGlobal: 'too many Simulate voting runs on this shared demo',
  closePerClient: 'too many Close voting runs from your address',
  closeGlobal: 'too many Close voting runs on this shared demo',
  checkInPerClient: 'too many DMV check-ins from your address',
  recoveryPerClient: 'too many passkey recoveries from your address',
  nextYearPerClient: 'too many Start next year requests from your address',
  nextYearGlobal: 'too many Start next year requests on this shared demo',
  // Phase 5b
  countPerClient: 'too many Count runs from your address',
  countGlobal: 'too many Count runs on this shared demo',
  cheatPerClient: 'too many simulated cheats from your address',
  cheatGlobal: 'too many simulated cheats on this shared demo',
};

/**
 * The limits in force: SIM_PUBLIC_LIMITS with every per-client maximum times `visitorMultiplier`
 * (the hosted demo's --visitor-rate-multiplier, for a class behind one NAT address, as at the
 * tiers and the front proxy). The global limits stay as they are.
 */
export function simPublicRules(visitorMultiplier: number = 1): Record<SimLimitName, SimRate> {
  if (!Number.isInteger(visitorMultiplier) || visitorMultiplier < 1) {
    throw new RangeError('visitorMultiplier must be an integer >= 1');
  }
  const out = {} as Record<SimLimitName, SimRate>;
  for (const name of Object.keys(SIM_PUBLIC_LIMITS) as SimLimitName[]) {
    const rule = SIM_PUBLIC_LIMITS[name];
    const factor = GLOBAL_LIMITS.has(name) ? 1 : visitorMultiplier;
    out[name] = { max: rule.max * factor, windowS: rule.windowS };
  }
  return out;
}

export class SimLimits {
  readonly #limiters = new Map<SimLimitName, RateLimiter>();
  readonly #tagKey = randomBytes(32); // per process, never logged
  readonly rules: Readonly<Record<SimLimitName, SimRate>>;

  constructor(now: () => number, visitorMultiplier: number = 1) {
    this.rules = simPublicRules(visitorMultiplier);
    for (const name of Object.keys(this.rules) as SimLimitName[]) {
      const rule = this.rules[name];
      this.#limiters.set(
        name,
        new RateLimiter({ max: rule.max, windowMs: rule.windowS * 1000 }, { now }),
      );
    }
  }

  #limiter(name: SimLimitName): RateLimiter {
    const limiter = this.#limiters.get(name);
    if (limiter === undefined) throw new Error(`unknown limit ${name}`);
    return limiter;
  }

  static #key(name: SimLimitName, client: string): string {
    return GLOBAL_LIMITS.has(name) ? GLOBAL_KEY : client;
  }

  /** Throws a 429 SimHttpError when any of `names` would refuse `client` now; counts nothing. */
  peek(client: string, names: readonly SimLimitName[]): void {
    let denied: { name: SimLimitName; retryAfterMs: number } | null = null;
    for (const name of names) {
      const r = this.#limiter(name).peek(SimLimits.#key(name, client));
      if (!r.allowed && (denied === null || r.retryAfterMs > denied.retryAfterMs)) {
        denied = { name, retryAfterMs: r.retryAfterMs };
      }
    }
    if (denied !== null) {
      // 429 rate_limited; the server turns retryAfterMs into a retry-after header (whole seconds).
      throw new SimHttpError(429, 'rate_limited', LIMIT_TEXT[denied.name], denied.retryAfterMs);
    }
  }

  /** Counts one request of `client` against every limit in `names` (after a successful peek). */
  hit(client: string, names: readonly SimLimitName[]): void {
    for (const name of names) this.#limiter(name).hit(SimLimits.#key(name, client));
  }

  /** peek + hit in one: throws (counting nothing) when refused, else counts. */
  consume(client: string, names: readonly SimLimitName[]): void {
    this.peek(client, names);
    this.hit(client, names);
  }

  /** An 8-hex tag of the client for log lines: HMAC-SHA256(per-process key, client key). */
  tag(client: string): string {
    return createHmac('sha256', this.#tagKey).update(client, 'utf8').digest('hex').slice(0, 8);
  }
}
