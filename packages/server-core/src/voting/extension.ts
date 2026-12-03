// The voting routes every tier serves (DESIGN 10, 14; spec 4.7): POST /ballots (the one shared
// intake), POST /ballots/spoiled, GET /ballots/:tc, GET /ballots?election=&county=&alias= (an
// alias's newest ballot and a stored request), POST /alerts/mismatch, GET /roster, and at a
// state or federal POST /roster. The county adds its voter routes (GET /me/ballot, the voting
// key) in services/county. Per-client limits count every request; the visitor-wide budgets of the
// hosted demo count only rows actually stored (spec 4.2, 8).
import type { FastifyInstance } from 'fastify';
import {
  AliasBallotsQuerySchema,
  BallotCheckParamsSchema,
  MismatchReportRequestSchema,
  SpoiledRequestSchema,
  type AliasBallots,
  type BallotCheck,
  type MismatchReportResponse,
  type SignedConfirmation,
  type SpoiledResponse,
} from '@vs/shared';
import type { TierContext, TierExtension } from '../extension.js';
import { parseOrBadRequest } from '../http.js';
import {
  clientRateLimiter,
  enforceClientRateLimit,
  RATE_LIMITS,
  VISITOR_TOTAL_LIMITS,
  VisitorBudget,
  type RateLimitRule,
} from '../rate-limit.js';
import { aliasBallots } from './alias-ballots.js';
import { checkBallot } from './check.js';
import { createIntake, EquivocationError, parseCastRequest } from './intake.js';
import { reportMismatch } from './mismatch.js';
import { registerRosterRoutes } from './roster-routes.js';
import { spoilTrackingCode } from './spoiled.js';

/** The key of the one mismatch budget of this tier (spec 4.7). */
export const MISMATCH_BUDGET_KEY = 'tier';

export function createVotingExtension(
  ctx: TierContext,
  o: {
    rosterReceiver: boolean;
    /** Tests only: smaller visitor-wide budgets than VISITOR_TOTAL_LIMITS. */
    visitorLimits?: Partial<Record<'cast' | 'spoiled' | 'mismatch', RateLimitRule>>;
  },
): TierExtension {
  const clock = { now: (): number => ctx.now().getTime() };
  const limiter = (rule: (typeof RATE_LIMITS)[keyof typeof RATE_LIMITS]) =>
    clientRateLimiter(rule, ctx.env, clock);
  const castLimiter = limiter(RATE_LIMITS.cast);
  const spoiledLimiter = limiter(RATE_LIMITS.spoiled);
  const checkLimiter = limiter(RATE_LIMITS.ballotCheck);
  const mismatchLimiter = limiter(RATE_LIMITS.mismatch);
  const budget = (kind: 'cast' | 'spoiled' | 'mismatch') =>
    new VisitorBudget(o.visitorLimits?.[kind] ?? VISITOR_TOTAL_LIMITS[kind], ctx.env, clock);
  const castBudget = budget('cast');
  const spoiledBudget = budget('spoiled');
  const mismatchBudget = budget('mismatch');
  const intake = createIntake(ctx, { seqLimit: ctx.env.ballotSeqLimit });
  const webMode = ctx.env.webMode;

  return {
    name: 'voting',
    register(app: FastifyInstance): void {
      app.post('/ballots', async (request): Promise<SignedConfirmation> => {
        enforceClientRateLimit(castLimiter, request, webMode);
        const req = parseCastRequest(request.body);
        castBudget.check(request, req.countyId);
        let outcome;
        try {
          outcome = await intake.cast(req);
        } catch (error) {
          // A recorded equivocation alert is a stored row too (alerts + board entry).
          if (error instanceof EquivocationError && error.alertCreated) {
            castBudget.spend(request, req.countyId);
          }
          throw error;
        }
        if (outcome.kind === 'stored') castBudget.spend(request, outcome.countyId);
        return outcome.signed;
      });

      app.post('/ballots/spoiled', async (request): Promise<SpoiledResponse> => {
        enforceClientRateLimit(spoiledLimiter, request, webMode);
        const req = parseOrBadRequest(SpoiledRequestSchema, request.body);
        spoiledBudget.check(request, req.countyId);
        const outcome = await spoilTrackingCode(ctx, req);
        if (outcome.stored) spoiledBudget.spend(request, req.countyId);
        return outcome.response;
      });

      app.get('/ballots', async (request): Promise<AliasBallots> => {
        enforceClientRateLimit(checkLimiter, request, webMode);
        const q = parseOrBadRequest(AliasBallotsQuerySchema, request.query);
        return aliasBallots(ctx, q);
      });

      app.get('/ballots/:tc', async (request): Promise<BallotCheck> => {
        enforceClientRateLimit(checkLimiter, request, webMode);
        const { tc } = parseOrBadRequest(BallotCheckParamsSchema, request.params);
        return checkBallot(ctx, tc);
      });

      app.post('/alerts/mismatch', async (request): Promise<MismatchReportResponse> => {
        enforceClientRateLimit(mismatchLimiter, request, webMode);
        const report = parseOrBadRequest(MismatchReportRequestSchema, request.body);
        mismatchBudget.check(request, MISMATCH_BUDGET_KEY);
        const outcome = await reportMismatch(ctx, report);
        if (outcome.created) mismatchBudget.spend(request, MISMATCH_BUDGET_KEY);
        return outcome.response;
      });

      registerRosterRoutes(app, ctx, { receiver: o.rosterReceiver });
    },
  };
}
