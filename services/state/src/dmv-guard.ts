// Limits the DMV as a match oracle (THREAT_MODEL: a compromised county key or insider). Every
// /dmv/verify and /registry answer is only match / no_match, but unlimited guesses would let a
// county-key holder fill in a missing field (ssn4: 10^4 tries) for a known person. Legitimate
// no_match answers are rare (an approved applicant whose details differ from the DMV), so each
// signing county gets a small budget of no_match answers per window; once it is spent, the state
// refuses that county's DMV checks (429) until the window ends, and logs an error (the alert).
import {
  HttpError,
  rateLimitedError,
  RateLimiter,
  scaledRule,
  type RateLimitRule,
  type TierContext,
} from '@vs/server-core';

/** no_match answers per signing county per window (times RATE_LIMIT_MULTIPLIER). */
export const DMV_NO_MATCH_LIMIT: RateLimitRule = { max: 10, windowMs: 600_000 };

export interface DmvGuard {
  /** Throws 429 when this county's no_match budget is spent. Call before any DMV lookup. */
  check(countyId: string): void;
  /** Counts one no_match answer given to this county. */
  recordNoMatch(countyId: string, route: '/dmv/verify' | '/registry'): void;
}

export function createDmvGuard(ctx: TierContext): DmvGuard {
  const limiter = new RateLimiter(scaledRule(DMV_NO_MATCH_LIMIT, ctx.env.rateLimitMultiplier), {
    now: () => ctx.now().getTime(),
  });
  return {
    check(countyId) {
      const { allowed, retryAfterMs } = limiter.peek(countyId);
      if (allowed) return;
      ctx.log('error', 'DMV no_match budget exhausted: refusing DMV checks from this county', {
        countyId,
      });
      throw rateLimitedError(retryAfterMs);
    },
    recordNoMatch(countyId, route) {
      limiter.hit(countyId);
      ctx.log('warn', 'DMV no_match', { countyId, route });
    },
  };
}

/** The answer when the DMV has no records for the county (never a no_match: see dmvCheck). */
export function dmvUnavailable(ctx: TierContext, countyId: string): HttpError {
  ctx.log('error', 'DMV has no records for this county; is the seed missing?', { countyId });
  return new HttpError(
    503,
    'dmv_unavailable',
    'the DMV records are not available; try again later',
  );
}
