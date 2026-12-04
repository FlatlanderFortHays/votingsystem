// The count's public reads at every tier (Phase 5b spec 7.3.4):
//   GET /totals?election=&county=  this tier's sealed totals of one county of its scope, as
//     ciphertexts (never decrypted), only once the election closed here; federal fetches them from
//     an agreeing tier when its own copy is the odd one;
//   GET /results?election=  this tier's count: the basis it accepted or refused (with its re-check),
//     each trustee's shares it verified, and its signed `result` board entries, which the browser,
//     the simulator, the trustee CLI and federal's certify verify against this tier's pinned key.
// Both are rate-limited per client, except signed tier requests (signed-tier.ts). Every answer is
// parsed with its shared schema before it leaves.
import type { FastifyInstance } from 'fastify';
import { basisShareTargets } from '@vs/crypto/election';
import { bytesToB64u, totalsJsonHash, totalsToJson } from '@vs/crypto/ledger';
import {
  ElectionStateSchema,
  RESULTS_FORMAT,
  ResultsQuerySchema,
  TierResultsSchema,
  TierTotalsSchema,
  TOTALS_FORMAT,
  TotalsQuerySchema,
  type ResultEntryWire,
  type TierBasisView,
  type TierResults,
  type TierShareStatus,
  type TierTotals,
} from '@vs/shared';
import { boardEntryToWire } from '../board.js';
import { withTransaction } from '../db.js';
import type { TierContext } from '../extension.js';
import { HttpError, parseOrBadRequest } from '../http.js';
import { readElectionHead } from '../lifecycle/store.js';
import { clientRateLimiter, enforceClientRateLimit, RATE_LIMITS } from '../rate-limit.js';
import { listTotalsRows } from '../reconcile/snapshot.js';
import { createSignedTierCheck } from '../signed-tier.js';
import type { CountMemory } from './step.js';
import { listStoredResults, listStoredShares, readStoredBasis } from './store.js';

const READ_ONLY = { isolation: 'repeatable read', readOnly: true } as const;
const CLOSED_OR_LATER = new Set(['CLOSED', 'TALLYING', 'CERTIFIED']);

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** This tier's count of one election (GET /results), from one read-only snapshot. */
export async function readTierResults(
  ctx: TierContext,
  memory: CountMemory,
  electionId: string,
): Promise<TierResults> {
  return withTransaction(
    ctx.pool,
    async (client): Promise<TierResults> => {
      const scope = ctx.tier.scope;
      const inScope = new Set(scope);
      const { rows } = await client.query<{ state: string }>(
        'SELECT state FROM election_state WHERE election_id = $1',
        [electionId],
      );
      const state = rows[0] === undefined ? null : ElectionStateSchema.parse(rows[0].state);
      const stored = await readStoredBasis(client, electionId);
      const refusal = memory.basis.get(electionId);
      let basis: TierBasisView;
      if (stored !== null) {
        basis = {
          status: 'accepted',
          basisHash: stored.basisHash,
          reason: null,
          detail: null,
          checks: stored.checks,
        };
      } else if (refusal !== undefined) {
        basis = {
          status: 'refused',
          basisHash: refusal.basisHash,
          reason: /^[a-z0-9_]{1,64}$/.test(refusal.reason) ? refusal.reason : 'refused',
          detail: clip(refusal.detail, 300),
          checks: [],
        };
      } else {
        basis = { status: 'none', basisHash: null, reason: null, detail: null, checks: [] };
      }

      const shares: TierShareStatus[] = [];
      if (stored !== null) {
        const head = await readElectionHead(client, electionId);
        const trustees = head?.manifest?.signed.manifest.trustees ?? [];
        const needed = basisShareTargets(stored.signed.basis, scope).length > 0;
        const rowsByTrustee = new Map<string, number>();
        for (const r of await listStoredShares(client, electionId)) {
          if (inScope.has(r.share.countyId) && !rowsByTrustee.has(r.trusteeId)) {
            rowsByTrustee.set(r.trusteeId, r.boardSeq);
          }
        }
        for (const t of trustees) {
          const boardSeq = rowsByTrustee.get(t.trusteeId);
          if (boardSeq !== undefined) {
            shares.push({ trusteeId: t.trusteeId, status: 'stored', reason: null, boardSeq });
          } else if (!needed) {
            shares.push({
              trusteeId: t.trusteeId,
              status: 'not_needed',
              reason: null,
              boardSeq: null,
            });
          } else {
            const reason = memory.shareRefusal(electionId, t.trusteeId);
            shares.push(
              reason === null
                ? { trusteeId: t.trusteeId, status: 'waiting', reason: null, boardSeq: null }
                : { trusteeId: t.trusteeId, status: 'refused', reason, boardSeq: null },
            );
          }
        }
      }

      const results: ResultEntryWire[] = [];
      const byCounty = new Map(
        (await listStoredResults(client, electionId)).map((r) => [r.countyId, r]),
      );
      for (const countyId of scope) {
        const r = byCounty.get(countyId);
        if (r === undefined) continue;
        const entry = await ctx.board.get(client, r.boardSeq);
        if (entry === null) throw new Error(`result entry ${r.boardSeq} is missing from the board`);
        results.push(boardEntryToWire(entry) as ResultEntryWire);
      }

      return TierResultsSchema.parse({
        format: RESULTS_FORMAT,
        tier: ctx.tier.id,
        kind: ctx.tier.kind,
        electionId,
        state,
        basis,
        shares,
        results,
      });
    },
    READ_ONLY,
  );
}

/** One county's sealed totals (GET /totals); throws HttpError 404/409. */
export async function readTierTotals(
  ctx: TierContext,
  electionId: string,
  countyId: string,
): Promise<TierTotals> {
  if (!ctx.tier.scope.includes(countyId)) {
    throw new HttpError(
      404,
      'county_not_in_scope',
      `${ctx.tier.id} does not hold county ${countyId}`,
    );
  }
  return withTransaction(
    ctx.pool,
    async (client): Promise<TierTotals> => {
      const { rows } = await client.query<{ state: string; now: Date }>(
        'SELECT state, now() AS now FROM election_state WHERE election_id = $1',
        [electionId],
      );
      const row = rows[0];
      if (row === undefined || !CLOSED_OR_LATER.has(row.state)) {
        throw new HttpError(
          409,
          'election_not_closed',
          'totals are public only after the election closed',
        );
      }
      const totals = totalsToJson(
        electionId,
        countyId,
        await listTotalsRows(client, electionId, countyId),
      );
      return TierTotalsSchema.parse({
        format: TOTALS_FORMAT,
        tier: ctx.tier.id,
        electionId,
        countyId,
        state: row.state,
        totals,
        totalsHash: bytesToB64u(totalsJsonHash(totals)),
        asOf: row.now.toISOString(),
      });
    },
    READ_ONLY,
  );
}

export function registerCountReadRoutes(
  app: FastifyInstance,
  ctx: TierContext,
  memory: CountMemory,
): void {
  const signedTier = createSignedTierCheck({
    tier: ctx.tier,
    jurisdictions: ctx.jurisdictions,
    maxSkewMs: ctx.env.requestMaxSkewMs,
  });
  const totalsLimiter = clientRateLimiter(RATE_LIMITS.totals, ctx.env);
  const resultsLimiter = clientRateLimiter(RATE_LIMITS.results, ctx.env);

  app.get('/totals', async (request): Promise<TierTotals> => {
    if (!signedTier(request)) enforceClientRateLimit(totalsLimiter, request, ctx.env.webMode);
    const q = parseOrBadRequest(TotalsQuerySchema, request.query);
    return readTierTotals(ctx, q.election, q.county);
  });

  app.get('/results', async (request): Promise<TierResults> => {
    if (!signedTier(request)) enforceClientRateLimit(resultsLimiter, request, ctx.env.webMode);
    const q = parseOrBadRequest(ResultsQuerySchema, request.query);
    return readTierResults(ctx, memory, q.election);
  });
}
