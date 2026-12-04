// In-memory fixed-window rate limits for the public endpoints (spec 1.5; DESIGN 6). Per process, so
// a restart resets them; good enough for a simulation, and the multipliers let simulator and e2e
// runs lift them.
//
// Client classes (hosting spec 3.1). In production web mode a request is either a *visitor* (it
// came through the front proxy, which always sets exactly one cf-connecting-ip, or carries any
// cf-connecting-ip at all) or *local* (no cf-connecting-ip header and a loopback socket: the
// simulator on the same host and tier-to-tier peers). The two classes have separate limiters with
// separate multipliers, so the simulator's heavy traffic never uses up the visitors' budget and a
// visitor can never obtain the local one: the presence of the header, valid or not, always means
// visitor. In dev web mode every request is a visitor keyed on its socket address, as before.
//
// A per-client key can be rotated: an IPv6 client is one /64, but one home line often holds a /56
// or /60 and a free tunnel broker hands out a /48. So the routes that add rows the app can never
// delete (applications, elections, enrollment codes) also count every visitor together in one
// shared bucket (`visitorTotal`, production web mode only), and the bounded tables keep room for
// the local class (VISITOR_ELECTION_LIMIT, VISITOR_APPLICATION_LIMIT): a visitor who rotates
// addresses can slow other visitors down for one window, but never fill what the simulator needs.
import type { FastifyRequest } from 'fastify';
import {
  addressBucket,
  CLIENT_IP_HEADER,
  isLoopbackAddress,
  parseClientIp,
  RateLimiter,
  type RateLimitRule,
} from '@vs/shared/node';
import type { ServerEnv } from './env.js';
import { HttpError } from './http.js';

// The limiter and the address bucket live in @vs/shared/node (the simulator and the front proxy
// use them too); re-exported so every existing import keeps working.
export { addressBucket, RateLimiter };
export type { RateLimitRule };

export const RATE_LIMITS = {
  apply: { max: 5, windowMs: 600_000 },
  applicationStatus: { max: 30, windowMs: 600_000 },
  enrollmentCode: { max: 10, windowMs: 600_000 },
  login: { max: 20, windowMs: 60_000 },
  // Federal POST /elections (hosting spec 3.5): 10 per hour per visitor, times the multiplier.
  electionCreate: { max: 10, windowMs: 3_600_000 },
  // Registrar writes that add rows for good (an enrollment code or a recovery: enrollment_codes
  // and application_events have no DELETE): per client and per registrar account.
  registrarCode: { max: 20, windowMs: 600_000 },
  // Phase 4b voting (spec 4.2, 8). Every request counts, refused ones included.
  myBallot: { max: 60, windowMs: 600_000 }, // also per voter account
  votingKey: { max: 10, windowMs: 600_000 }, // also per voter account
  cast: { max: 30, windowMs: 600_000 },
  spoiled: { max: 20, windowMs: 600_000 },
  mismatch: { max: 10, windowMs: 600_000 },
  ballotCheck: { max: 120, windowMs: 60_000 },
  roster: { max: 30, windowMs: 60_000 },
  // Phase 5a: federal POST /demo-year ("Start next year" disrupts every visitor of the demo) and
  // every tier's public GET /demo-year (like GET /counts).
  demoYear: { max: 2, windowMs: 3_600_000 },
  demoYearStatus: { max: 120, windowMs: 60_000 },
  // Phase 5b (spec 7.1): the count. Federal's admin POSTs count before the session check; the
  // public reads exempt signed tier requests (signed-tier.ts); the reconcile and alert reads are
  // limited for visitors of the public site only (the simulator and peers' reconcilers are local).
  startCount: { max: 10, windowMs: 3_600_000 }, // federal POST start-count
  countShares: { max: 30, windowMs: 600_000 }, // federal POST shares
  certify: { max: 30, windowMs: 600_000 }, // federal POST certify
  countView: { max: 120, windowMs: 60_000 }, // federal GET /elections/:id/count
  results: { max: 120, windowMs: 60_000 }, // every tier GET /results
  totals: { max: 60, windowMs: 60_000 }, // every tier GET /totals
  reconcileSummary: { max: 60, windowMs: 60_000 }, // every tier GET /reconcile/summary (visitors)
  reconcileRead: { max: 120, windowMs: 60_000 }, // GET /reconcile + /reconcile/tcs (visitors)
  alertsRead: { max: 60, windowMs: 60_000 }, // GET /alerts + /reconcile/status (visitors)
} as const satisfies Record<string, RateLimitRule>;

/**
 * Every visitor together (production web mode only), in front of the routes that add rows the app
 * can never delete: rotating addresses gains nothing beyond these (times the visitor multiplier).
 */
export const VISITOR_TOTAL_LIMITS = {
  apply: { max: 60, windowMs: 600_000 }, // per county
  electionCreate: { max: 20, windowMs: 3_600_000 },
  registrarCode: { max: 200, windowMs: 600_000 }, // per county
  // Phase 4b: VisitorBudget buckets that count only rows actually stored (spec 4.2).
  votingKey: { max: 200, windowMs: 600_000 }, // per county
  cast: { max: 300, windowMs: 600_000 }, // per county, at every tier
  spoiled: { max: 200, windowMs: 600_000 }, // per county
  mismatch: { max: 50, windowMs: 600_000 }, // per tier
  demoYear: { max: 4, windowMs: 3_600_000 }, // Phase 5a: Start next year, every visitor together
  startCount: { max: 20, windowMs: 3_600_000 }, // Phase 5b: Start the count
  countShares: { max: 100, windowMs: 600_000 }, // Phase 5b: refused uploads add audit rows for good
} as const satisfies Record<string, RateLimitRule>;

export function scaledRule(rule: RateLimitRule, multiplier: number): RateLimitRule {
  return { max: rule.max * multiplier, windowMs: rule.windowMs };
}

export type RateLimitClass = 'visitor' | 'local';

export interface RateLimitClient {
  key: string;
  class: RateLimitClass;
}

/** The one shared bucket of every request whose cf-connecting-ip is present but not usable. */
export const INVALID_CLIENT_IP_KEY = 'invalid-client-ip';

/**
 * Who a request counts as (hosting spec 3.1):
 * - dev web mode: a visitor keyed on addressBucket(request.ip);
 * - production, no cf-connecting-ip, loopback socket: local, keyed 'local:<addressBucket(ip)>';
 * - production, no cf-connecting-ip, other socket: a visitor keyed on the socket address;
 * - production, one valid cf-connecting-ip: a visitor keyed on addressBucket(header);
 * - production, cf-connecting-ip present but invalid, empty, repeated or an array: a visitor in
 *   the one INVALID_CLIENT_IP_KEY bucket.
 */
export function rateLimitClient(
  request: { ip: string; headers: Record<string, string | string[] | undefined> },
  webMode: 'dev' | 'production',
): RateLimitClient {
  if (webMode !== 'production') return { key: addressBucket(request.ip), class: 'visitor' };
  const header = request.headers[CLIENT_IP_HEADER];
  if (header === undefined) {
    if (isLoopbackAddress(request.ip)) {
      return { key: `local:${addressBucket(request.ip)}`, class: 'local' };
    }
    return { key: addressBucket(request.ip), class: 'visitor' };
  }
  const ip = parseClientIp(header);
  if (ip === null) return { key: INVALID_CLIENT_IP_KEY, class: 'visitor' };
  return { key: addressBucket(ip), class: 'visitor' };
}

/**
 * The client's rate-limit key: rateLimitClient(request, webMode).key. In dev web mode
 * addressBucket(request.ip); in production see rateLimitClient (a request without the header from
 * a loopback socket is 'local:<address>', an unusable header is INVALID_CLIENT_IP_KEY).
 */
export function clientKey(request: FastifyRequest, webMode: 'dev' | 'production'): string {
  return rateLimitClient(request, webMode).key;
}

/**
 * True for a visitor of the public site: production web mode and the visitor class. The hosted
 * bounds that keep room for the simulator (VISITOR_ELECTION_LIMIT, VISITOR_APPLICATION_LIMIT, the
 * reserved 'sim-' election ids) apply only to these; dev web mode has no classes.
 */
export function isPublicVisitor(
  request: { ip: string; headers: Record<string, string | string[] | undefined> },
  webMode: 'dev' | 'production',
): boolean {
  return webMode === 'production' && rateLimitClient(request, webMode).class === 'visitor';
}

export interface ClientRateLimiterOptions {
  now?: () => number;
  maxKeys?: number;
  /** One more bucket that every visitor shares (times the visitor multiplier), counted only by
   *  `hit(client, { total: true })`. */
  visitorTotal?: RateLimitRule;
}

const VISITOR_TOTAL_KEY = 'all-visitors';

/**
 * Two fixed-window limiters, one per class: rule.max * the class's multiplier; optionally a third
 * bucket that all visitors share. A request refused by any of them counts against none.
 */
export class ClientRateLimiter {
  private readonly visitor: RateLimiter;
  private readonly local: RateLimiter;
  private readonly total: RateLimiter | null;

  constructor(
    rule: RateLimitRule,
    multipliers: { visitor: number; local: number },
    options: ClientRateLimiterOptions = {},
  ) {
    const base = {
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.maxKeys !== undefined ? { maxKeys: options.maxKeys } : {}),
    };
    this.visitor = new RateLimiter(scaledRule(rule, multipliers.visitor), base);
    this.local = new RateLimiter(scaledRule(rule, multipliers.local), base);
    this.total =
      options.visitorTotal === undefined
        ? null
        : new RateLimiter(scaledRule(options.visitorTotal, multipliers.visitor), base);
  }

  hit(
    client: RateLimitClient,
    o: { total?: boolean } = {},
  ): { allowed: boolean; retryAfterMs: number } {
    if (client.class === 'local') return this.local.hit(client.key);
    const total = o.total === true ? this.total : null;
    if (total === null) return this.visitor.hit(client.key);
    const own = this.visitor.peek(client.key);
    const all = total.peek(VISITOR_TOTAL_KEY);
    if (!own.allowed || !all.allowed) {
      return { allowed: false, retryAfterMs: Math.max(own.retryAfterMs, all.retryAfterMs) };
    }
    this.visitor.hit(client.key);
    total.hit(VISITOR_TOTAL_KEY);
    return { allowed: true, retryAfterMs: 0 };
  }
}

export function clientRateLimiter(
  rule: RateLimitRule,
  env: Pick<ServerEnv, 'rateLimitMultiplier' | 'localRateLimitMultiplier'>,
  options: ClientRateLimiterOptions = {},
): ClientRateLimiter {
  return new ClientRateLimiter(
    rule,
    { visitor: env.rateLimitMultiplier, local: env.localRateLimitMultiplier },
    options,
  );
}

/** The 429 a denied hit answers with (retry-after in whole seconds, rounded up). */
export function rateLimitedError(retryAfterMs: number): HttpError {
  return new HttpError(429, 'rate_limited', 'too many requests', {
    'retry-after': String(Math.ceil(retryAfterMs / 1000)),
  });
}

/** Throws HttpError(429, 'rate_limited', …, { 'retry-after': seconds }) when denied. */
export function enforceRateLimit(limiter: RateLimiter, key: string): void {
  const { allowed, retryAfterMs } = limiter.hit(key);
  if (allowed) return;
  throw rateLimitedError(retryAfterMs);
}

/**
 * Throws rateLimitedError (429 rate_limited, retry-after) when denied. The limiter's visitorTotal
 * bucket counts only in production web mode (where the front proxy's visitors are told apart).
 */
export function enforceClientRateLimit(
  limiter: ClientRateLimiter,
  request: FastifyRequest,
  webMode: 'dev' | 'production',
): void {
  const { allowed, retryAfterMs } = limiter.hit(rateLimitClient(request, webMode), {
    total: webMode === 'production',
  });
  if (allowed) return;
  throw rateLimitedError(retryAfterMs);
}

/**
 * The same for one more subject (e.g. 'principal:<id>') in the request's class, so one account
 * used from many addresses is limited too. Throws as enforceClientRateLimit.
 */
export function enforceSubjectRateLimit(
  limiter: ClientRateLimiter,
  request: FastifyRequest,
  webMode: 'dev' | 'production',
  subject: string,
): void {
  const client = rateLimitClient(request, webMode);
  const { allowed, retryAfterMs } = limiter.hit({ key: subject, class: client.class });
  if (allowed) return;
  throw rateLimitedError(retryAfterMs);
}

/**
 * A bucket every production visitor shares, per key (e.g. a county id), counting only what was
 * actually stored (spec 4.2): `check` before the work refuses once the key's bucket is spent and
 * counts nothing; `spend` after a stored row counts one. A refused or replayed request therefore
 * spends nothing, because the budget's purpose is to bound storage; the per-client limits count
 * every request. Peek-then-spend may overshoot by the number of concurrent requests. A no-op for
 * local clients and in dev web mode.
 */
export class VisitorBudget {
  private readonly limiter: RateLimiter;
  private readonly webMode: 'dev' | 'production';

  constructor(
    rule: RateLimitRule,
    env: Pick<ServerEnv, 'rateLimitMultiplier' | 'webMode'>,
    o: { now?: () => number } = {},
  ) {
    this.limiter = new RateLimiter(
      scaledRule(rule, env.rateLimitMultiplier),
      o.now !== undefined ? { now: o.now } : {},
    );
    this.webMode = env.webMode;
  }

  private applies(request: FastifyRequest): boolean {
    return isPublicVisitor(request, this.webMode);
  }

  /** Throws rateLimitedError when this key's bucket (all visitors together) is spent. Counts nothing. */
  check(request: FastifyRequest, key: string): void {
    if (!this.applies(request)) return;
    const { allowed, retryAfterMs } = this.limiter.peek(key);
    if (!allowed) throw rateLimitedError(retryAfterMs);
  }

  /** Counts one stored row against the key's bucket. */
  spend(request: FastifyRequest, key: string): void {
    if (!this.applies(request)) return;
    this.limiter.hit(key);
  }
}
