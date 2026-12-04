// '@vs/server-core/counts': public GET /counts at every tier (DESIGN 11.4, 14, 15). Per-county
// numbers for the website's map, no PII and no auth: the registered voters this tier knows of
// (a county its own registered applications, a state its registry; federal holds fingerprints
// without counties, so null) and, with ?election=<id>, the ballots it stores for that election
// (aliases with at least one ballot, and all stored cast submissions). Every number of one answer
// comes from one read-only repeatable-read snapshot, whose now() is `asOf`. Phase 5a: registration
// is per year, so the registered voters are those of one year: the election's (its stored
// manifest's year) with ?election=, else (no election, or no manifest stored here yet) this tier's
// current year. The answer's shape is unchanged.
import type { FastifyInstance } from 'fastify';
import {
  COUNTS_FORMAT,
  CountsQuerySchema,
  TierCountsSchema,
  type CountyCounts,
  type TierCounts,
} from '@vs/shared';
import { withTransaction, type Queryable } from './db.js';
import type { TierContext, TierExtension } from './extension.js';
import { parseOrBadRequest } from './http.js';
import { readCurrentYear, readElectionYear } from './lifecycle/demo-year.js';
import { clientRateLimiter, enforceClientRateLimit, type RateLimitRule } from './rate-limit.js';

/** Registered voters of `year` per county id for the given counties (missing ids count as 0). */
export type RegisteredVotersQuery = (
  q: Queryable,
  countyIds: readonly string[],
  year: number,
) => Promise<ReadonlyMap<string, number>>;

export const COUNTS_RATE_LIMIT: RateLimitRule = { max: 120, windowMs: 60_000 };

const READ_ONLY = { isolation: 'repeatable read', readOnly: true } as const;

interface BallotCounts {
  ballots: number;
  submissions: number;
}

async function ballotCounts(
  q: Queryable,
  electionId: string,
  countyIds: readonly string[],
): Promise<Map<string, BallotCounts>> {
  const { rows } = await q.query<{ county_id: string; ballots: number; submissions: number }>(
    `SELECT county_id, count(DISTINCT alias)::int AS ballots, count(*)::int AS submissions
       FROM ballots
      WHERE election_id = $1 AND county_id = ANY($2::text[])
      GROUP BY county_id`,
    [electionId, [...countyIds]],
  );
  return new Map(
    rows.map((r) => [r.county_id, { ballots: r.ballots, submissions: r.submissions }]),
  );
}

/** Reads one tier's counts in one snapshot. Exported for tests; the route wraps it. */
export async function readTierCounts(
  ctx: TierContext,
  registeredVoters: RegisteredVotersQuery | null,
  electionId: string | null,
): Promise<TierCounts> {
  const scope = ctx.tier.scope;
  return withTransaction(
    ctx.pool,
    async (client): Promise<TierCounts> => {
      const now = await client.query<{ now: Date }>('SELECT now() AS now');
      const asOf = (now.rows[0]?.now ?? new Date()).toISOString();
      let registered: ReadonlyMap<string, number> | null = null;
      if (registeredVoters !== null) {
        const year =
          (electionId === null ? null : await readElectionYear(client, electionId)) ??
          (await readCurrentYear(client, ctx));
        registered = await registeredVoters(client, scope, year);
      }
      const ballots = electionId === null ? null : await ballotCounts(client, electionId, scope);
      const counties = scope.map((countyId): CountyCounts => ({
        countyId,
        registeredVoters: registered === null ? null : (registered.get(countyId) ?? 0),
        ballotCount: ballots === null ? null : (ballots.get(countyId)?.ballots ?? 0),
        submissionCount: ballots === null ? null : (ballots.get(countyId)?.submissions ?? 0),
      }));
      // The answer must satisfy the shared contract (null rules, unique ids) before it leaves.
      return TierCountsSchema.parse({
        format: COUNTS_FORMAT,
        tier: ctx.tier.id,
        kind: ctx.tier.kind,
        electionId,
        asOf,
        counties,
      });
    },
    READ_ONLY,
  );
}

/** Registers public GET /counts (name 'counts'). registeredVoters null = federal. */
export function createCountsExtension(
  ctx: TierContext,
  deps: { registeredVoters: RegisteredVotersQuery | null },
): TierExtension {
  const limiter = clientRateLimiter(COUNTS_RATE_LIMIT, ctx.env);
  return {
    name: 'counts',
    register(app: FastifyInstance): void {
      app.get('/counts', async (request): Promise<TierCounts> => {
        enforceClientRateLimit(limiter, request, ctx.env.webMode);
        const query = parseOrBadRequest(CountsQuerySchema, request.query);
        return readTierCounts(ctx, deps.registeredVoters, query.election ?? null);
      });
    },
  };
}
