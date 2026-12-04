// The count step at every tier (Phase 5b spec 7.3.3; DESIGN 8.6, 12). One pass, for every election
// this tier holds as TALLYING or CERTIFIED with a result still missing for a county of its scope:
//   0. context: the stored (verified) manifest and record 5;
//   1. (states, counties) federal's public count view: the signed basis and the trustees' shares;
//   2. the basis: federal stored it when it signed it; a follower re-checks it (recheck.ts) and
//      stores it, or refuses it (kept in memory, logged on every pass) or postpones it;
//   3. (states, counties) each trustee's shares for the counties of this tier's scope, every proof
//      verified HERE against the manifest's trustee key and the basis totals, stored all or nothing
//      per trustee (federal verified and stored them at upload);
//   4. one result per county of the scope: withheld (the basis withheld it), disputed (this tier's
//      own sealed totals are not the agreed ones: its own hash, no numbers) or counted (the
//      agreed totals decrypted with every trustee's verified share), each a signed `result` entry.
// Idempotent and restart-safe: every step re-derives what to do from the database, every write is
// one transaction under ELECTION_LOCK_KEY that re-checks existence first (primary keys are the
// backstop), so the loop, runForElection and a restart may interleave. Peer and verification
// problems never throw; a database error is logged and rethrown after the other elections had
// their turn. Logs carry ids, counts, hashes, reasons and codes only.
import { TallyError } from '@vs/crypto/ballot';
import {
  basisShareTargets,
  countBasisHash,
  decryptCountyResult,
  verifyCountBasisSignature,
  verifyTrusteeShares,
} from '@vs/crypto/election';
import {
  CountViewSchema,
  digestsEqual,
  RESULT_FORMAT,
  type BasisCheck,
  type ContestCounts,
  type CountBasis,
  type CountView,
  type DecryptionShareWire,
  type ElectionManifest,
  type ElectionRecord,
  type ResultBody,
  type ResultStatus,
} from '@vs/shared';
import { withTransaction, type Pool } from '../db.js';
import type { TierContext } from '../extension.js';
import { ELECTION_LOCK_KEY, listElectionRecords, readElectionHead } from '../lifecycle/store.js';
import type { PeerClient } from '../peer-client.js';
import { snapshotDigestWith } from '../reconcile/snapshot.js';
import { recheckBasis } from './recheck.js';
import {
  listStoredResults,
  listStoredShares,
  readStoredBasis,
  storeCountBasis,
  storeResult,
  storeTrusteeShares,
  type StoredBasis,
} from './store.js';

export interface CountSyncReport {
  elections: {
    electionId: string;
    basis: 'stored' | 'kept' | 'refused' | 'postponed' | 'none' | 'skipped';
    refusal: { reason: string; countyId: string | null } | null;
    sharesStored: string[]; // trustee ids stored in this pass
    sharesRefused: { trusteeId: string; reason: string }[];
    results: { countyId: string; status: ResultStatus }[]; // stored in this pass
  }[];
}

type ElectionReport = CountSyncReport['elections'][number];

/** A refusal this tier keeps in memory (lost on a restart, re-derived on the next pass). */
export interface BasisRefusal {
  basisHash: string;
  reason: string;
  countyId: string | null;
  detail: string;
}

/** Idle passes of one election before its background passes back off (review F5). */
export const COUNT_IDLE_PASSES = 6;
/** The first back-off delay; it doubles per further idle pass up to COUNT_BACKOFF_MAX_MS. */
export const COUNT_BACKOFF_BASE_MS = 5_000;
export const COUNT_BACKOFF_MAX_MS = 60_000;

/** The in-memory part of the count's state at one tier (refusals GET /results reports). */
export class CountMemory {
  readonly basis = new Map<string, BasisRefusal>();
  /** electionId -> trusteeId -> reason */
  readonly shares = new Map<string, Map<string, string>>();
  /**
   * Back-off of the background loop per election (review F5): an election that makes no progress
   * (an abandoned count whose shares never come, a refused basis, a failing decryption) is looked
   * at less and less often, up to once a minute, instead of on every pass by every tier. Any
   * progress, or a change in what federal serves (a new upload or refusal), resets it.
   */
  readonly idle = new Map<string, { passes: number; nextAt: number; seen: string | null }>();

  /** May the background loop look at this election now? */
  due(electionId: string, nowMs: number): boolean {
    const i = this.idle.get(electionId);
    return i === undefined || nowMs >= i.nextAt;
  }

  /** After a pass: progress resets the back-off; an idle pass extends it. */
  afterPass(electionId: string, nowMs: number, progressed: boolean, seen: string | null): void {
    const prev = this.idle.get(electionId);
    if (progressed || (prev !== undefined && seen !== null && prev.seen !== seen)) {
      this.idle.set(electionId, { passes: 0, nextAt: 0, seen });
      return;
    }
    const passes = (prev?.passes ?? 0) + 1;
    const over = passes - COUNT_IDLE_PASSES;
    const delay =
      over <= 0 ? 0 : Math.min(COUNT_BACKOFF_MAX_MS, COUNT_BACKOFF_BASE_MS * 2 ** (over - 1));
    this.idle.set(electionId, { passes, nextAt: nowMs + delay, seen: seen ?? prev?.seen ?? null });
  }

  shareRefusal(electionId: string, trusteeId: string): string | null {
    return this.shares.get(electionId)?.get(trusteeId) ?? null;
  }

  refuseShares(electionId: string, trusteeId: string, reason: string): void {
    let m = this.shares.get(electionId);
    if (m === undefined) {
      m = new Map();
      this.shares.set(electionId, m);
    }
    m.set(trusteeId, reason);
  }

  clearShares(electionId: string, trusteeId: string): void {
    this.shares.get(electionId)?.delete(trusteeId);
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Elections this tier counts: TALLYING or CERTIFIED with fewer results than counties in scope. */
async function listCountWork(pool: Pool, scopeSize: number): Promise<string[]> {
  const { rows } = await pool.query<{ election_id: string }>(
    `SELECT s.election_id FROM election_state s
      WHERE s.state IN ('TALLYING', 'CERTIFIED')
        AND (SELECT count(*) FROM results r WHERE r.election_id = s.election_id) < $1`,
    [scopeSize],
  );
  return rows.map((r) => r.election_id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

interface CountContext {
  manifest: ElectionManifest;
  manifestHash: string;
  tallyingRecord: { record: ElectionRecord; recordHash: string };
}

/** Step 0: the stored manifest and record 5; null (logged) when this tier is not there yet. */
async function countContext(ctx: TierContext, electionId: string): Promise<CountContext | null> {
  const head = await readElectionHead(ctx.pool, electionId);
  const records = head === null ? [] : await listElectionRecords(ctx.pool, electionId);
  const five = records.find((r) => r.seq === 5);
  if (head?.manifest == null || five === undefined) {
    ctx.log('warn', 'count: waiting for the TALLYING record', { electionId });
    return null;
  }
  return {
    manifest: head.manifest.signed.manifest,
    manifestHash: head.manifest.manifestHash,
    tallyingRecord: { record: five.signed.record, recordHash: five.recordHash },
  };
}

/** One election, steps 0-4. Peer and verification problems are reported; DB errors throw. */
async function countElection(
  ctx: TierContext,
  peers: PeerClient,
  memory: CountMemory,
  electionId: string,
  report: ElectionReport,
): Promise<string | null> {
  const federalId = ctx.jurisdictions.federal.id;
  const isFederal = ctx.tier.kind === 'federal';
  const scope = ctx.tier.scope;

  // 0. Context.
  const cc = await countContext(ctx, electionId);
  if (cc === null) {
    report.basis = 'skipped';
    return null;
  }

  // 1. Federal's count view (followers only).
  let view: CountView | null = null;
  if (!isFederal) {
    const answer = await peers.call(federalId, {
      method: 'GET',
      path: `/elections/${encodeURIComponent(electionId)}/count`,
      schema: CountViewSchema,
    });
    if (!answer.ok) {
      ctx.log('warn', 'count: federal unreachable; will retry', {
        electionId,
        kind: answer.kind,
        status: answer.status,
      });
      report.basis = 'skipped';
      return null;
    }
    if (answer.body.electionId !== electionId) {
      ctx.log('error', 'count: federal answered for another election', {
        electionId,
        answered: answer.body.electionId,
      });
      report.basis = 'skipped';
      return null;
    }
    view = answer.body;
  }
  // What federal serves, in short: a new basis, upload or refusal resets the back-off.
  const seen =
    view === null
      ? null
      : [
          view.basis === null ? '-' : countBasisHash(view.basis.basis),
          ...view.trustees.map((t) => `${t.trusteeId}:${t.shares === null ? 0 : t.shares.length}`),
          `r${view.refusals.length}`,
        ].join(',');

  // 2. The basis.
  let stored: StoredBasis | null = await readStoredBasis(ctx.pool, electionId);
  if (isFederal) {
    if (stored === null) {
      ctx.log('error', 'count: no stored count basis for a TALLYING election', { electionId });
      report.basis = 'skipped';
      return seen;
    }
    report.basis = 'kept';
  } else if (stored !== null) {
    report.basis = 'kept';
    if (view !== null && view.basis !== null) {
      const served = countBasisHash(view.basis.basis);
      if (served !== stored.basisHash) {
        const fedKey = ctx.jurisdictions.federal.publicKey;
        const sig = fedKey === null ? null : verifyCountBasisSignature(view.basis, fedKey);
        if (sig?.ok === true) {
          ctx.log('error', 'count: federal signed a different count basis', {
            electionId,
            reason: 'basis_conflict',
            storedHash: stored.basisHash,
            servedHash: served,
          });
          report.refusal = { reason: 'basis_conflict', countyId: null };
        } else {
          ctx.log('error', 'count: count basis refused', {
            electionId,
            reason: sig === null ? 'config_incomplete' : sig.reason,
          });
        }
      }
    }
  } else {
    if (view === null || view.basis === null) {
      ctx.log('warn', 'count: no count basis yet', { electionId });
      report.basis = 'none';
      return seen;
    }
    const outcome = await recheckBasis({
      ctx,
      peers,
      electionId,
      signed: view.basis,
      manifest: cc.manifest,
      manifestHash: cc.manifestHash,
      tallyingRecord: cc.tallyingRecord,
    });
    if (outcome.status === 'postponed') {
      ctx.log('warn', 'count: federal snapshot unreachable; re-check postponed', {
        electionId,
        detail: outcome.detail,
      });
      report.basis = 'postponed';
      return seen;
    }
    if (outcome.status === 'refused') {
      memory.basis.set(electionId, {
        basisHash: outcome.basisHash,
        reason: outcome.reason,
        countyId: outcome.countyId,
        detail: outcome.detail,
      });
      ctx.log('error', 'count: count basis refused', {
        electionId,
        reason: outcome.reason,
        countyId: outcome.countyId,
        detail: outcome.detail,
      });
      report.basis = 'refused';
      report.refusal = { reason: outcome.reason, countyId: outcome.countyId };
      return seen;
    }
    const accepted = outcome;
    const wrote = await withTransaction(ctx.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [ELECTION_LOCK_KEY]);
      if ((await readStoredBasis(client, electionId)) !== null) return false;
      await storeCountBasis(client, ctx.board, {
        signed: accepted.signed,
        basisHash: accepted.basisHash,
        checks: accepted.checks,
        storedAt: ctx.now(),
      });
      return true;
    });
    memory.basis.delete(electionId);
    stored = await readStoredBasis(ctx.pool, electionId);
    if (stored === null) throw new Error(`count basis of ${electionId} vanished after storing it`);
    if (wrote) {
      const n = (o: string): number =>
        accepted.basis.counties.filter((c) => c.outcome === o).length;
      ctx.log('info', 'count: count basis stored', {
        electionId,
        basisHash: accepted.basisHash,
        agreed: n('agreed'),
        twoOfThree: n('two_of_three'),
        withheld: n('withheld'),
      });
      report.basis = 'stored';
    } else {
      report.basis = 'kept';
    }
  }
  const basis = stored.signed.basis;
  const basisHash = stored.basisHash;

  // 3. The trustees' shares for this tier's counties (followers; federal stored them at upload).
  const targets = basisShareTargets(basis, scope);
  if (!isFederal && targets.length > 0 && view !== null) {
    await storeVerifiedShares(ctx, memory, electionId, cc.manifest, basis, basisHash, view, report);
  }

  // 4. Results.
  await storeResults(ctx, electionId, cc.manifest, basis, basisHash, stored.checks, report);
  return seen;
}

async function storeVerifiedShares(
  ctx: TierContext,
  memory: CountMemory,
  electionId: string,
  manifest: ElectionManifest,
  basis: CountBasis,
  basisHash: string,
  view: CountView,
  report: ElectionReport,
): Promise<void> {
  const scope = ctx.tier.scope;
  const inScope = new Set(scope);
  const targets = basisShareTargets(basis, scope);
  const order = new Map(targets.map((t, i) => [`${t.countyId}/${t.contestId}/${t.optionId}`, i]));
  const storedTrustees = new Set(
    (await listStoredShares(ctx.pool, electionId))
      .filter((r) => inScope.has(r.share.countyId))
      .map((r) => r.trusteeId),
  );
  for (const trustee of manifest.trustees) {
    const trusteeId = trustee.trusteeId;
    if (storedTrustees.has(trusteeId)) continue;
    const served = view.trustees.find((t) => t.trusteeId === trusteeId);
    if (served === undefined || served.shares === null) continue; // waiting
    const check = verifyTrusteeShares({
      electionId,
      manifest,
      basis,
      trusteeId,
      shares: served.shares,
      countyIds: scope,
    });
    if (!check.ok) {
      memory.refuseShares(electionId, trusteeId, check.reason);
      ctx.log('error', 'count: decryption shares refused', {
        electionId,
        trusteeId,
        reason: check.reason,
        countyId: check.countyId,
        contestId: check.contestId,
        optionId: check.optionId,
      });
      report.sharesRefused.push({ trusteeId, reason: check.reason });
      continue;
    }
    const mine: DecryptionShareWire[] = served.shares
      .filter((s) => inScope.has(s.countyId))
      .sort(
        (a, b) =>
          (order.get(`${a.countyId}/${a.contestId}/${a.optionId}`) ?? 0) -
          (order.get(`${b.countyId}/${b.contestId}/${b.optionId}`) ?? 0),
      );
    const wrote = await withTransaction(ctx.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [ELECTION_LOCK_KEY]);
      const { rows } = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM decryption_shares
          WHERE election_id = $1 AND trustee_id = $2 AND county_id = ANY($3::text[])`,
        [electionId, trusteeId, [...scope]],
      );
      if ((rows[0]?.n ?? 0) > 0) return false;
      await storeTrusteeShares(client, ctx.board, {
        electionId,
        trusteeId,
        basisHash,
        shares: mine,
        storedAt: ctx.now(),
      });
      return true;
    });
    memory.clearShares(electionId, trusteeId);
    if (wrote) {
      ctx.log('info', 'count: decryption shares stored', {
        electionId,
        trusteeId,
        shares: mine.length,
      });
      report.sharesStored.push(trusteeId);
    }
  }
}

async function storeResults(
  ctx: TierContext,
  electionId: string,
  manifest: ElectionManifest,
  basis: CountBasis,
  basisHash: string,
  checks: readonly BasisCheck[],
  report: ElectionReport,
): Promise<void> {
  const have = new Set((await listStoredResults(ctx.pool, electionId)).map((r) => r.countyId));
  const missing = ctx.tier.scope.filter((c) => !have.has(c));
  if (missing.length === 0) return;
  const allShares = (await listStoredShares(ctx.pool, electionId)).map((r) => r.share);
  for (const countyId of missing) {
    const county = basis.counties.find((c) => c.countyId === countyId);
    if (county === undefined) {
      ctx.log('error', 'count: the count basis has no county of this scope', {
        electionId,
        countyId,
      });
      continue;
    }
    // Waiting for shares where this tier already knows its own totals are the agreed ones: nothing
    // to decide yet, so no snapshot digest (review F5). A follower recorded that in its re-check;
    // federal's own database cannot change after record 5, so its observation tells.
    if (county.outcome !== 'withheld' && county.agreed !== null) {
      const fed = county.observations[2];
      const knownAgreed =
        ctx.tier.kind === 'federal'
          ? fed.status === 'ok' && fed.digest !== null && digestsEqual(fed.digest, county.agreed)
          : checks.some((c) => c.countyId === countyId && c.ownTotals === 'agreed');
      const targets = basisShareTargets(basis, [countyId]);
      if (knownAgreed && targets.length > 0) {
        const shares = allShares.filter((s) => s.countyId === countyId);
        const complete = manifest.trustees.every(
          (t) => shares.filter((s) => s.trusteeId === t.trusteeId).length === targets.length,
        );
        if (!complete) continue; // waiting for shares
      }
    }
    const own = await snapshotDigestWith(ctx.pool, electionId, countyId);
    let body: ResultBody;
    if (county.outcome === 'withheld' || county.agreed === null) {
      body = {
        format: RESULT_FORMAT,
        electionId,
        countyId,
        tier: ctx.tier.id,
        basisHash,
        status: 'withheld',
        totalsHash: own.totalsHash,
        ballotCount: own.ballotCount,
        contests: null,
        reason: county.reason ?? 'no_majority',
      };
    } else if (own.totalsHash !== county.agreed.totalsHash) {
      body = {
        format: RESULT_FORMAT,
        electionId,
        countyId,
        tier: ctx.tier.id,
        basisHash,
        status: 'disputed',
        totalsHash: own.totalsHash,
        ballotCount: own.ballotCount,
        contests: null,
        reason: 'totals_differ',
      };
    } else {
      const targets = basisShareTargets(basis, [countyId]);
      const shares = allShares.filter((s) => s.countyId === countyId);
      if (targets.length > 0) {
        const complete = manifest.trustees.every(
          (t) => shares.filter((s) => s.trusteeId === t.trusteeId).length === targets.length,
        );
        if (!complete) continue; // waiting for shares
      }
      let contests: ContestCounts;
      try {
        contests = decryptCountyResult({ electionId, manifest, basis, countyId, shares });
      } catch (error) {
        if (error instanceof TallyError || error instanceof RangeError) {
          ctx.log('error', 'count: decryption failed', {
            electionId,
            countyId,
            code: error instanceof TallyError ? error.code : 'range',
          });
          continue;
        }
        throw error;
      }
      body = {
        format: RESULT_FORMAT,
        electionId,
        countyId,
        tier: ctx.tier.id,
        basisHash,
        status: 'counted',
        totalsHash: county.agreed.totalsHash,
        ballotCount: county.agreed.ballotCount,
        contests,
        reason: null,
      };
    }
    const decided = body;
    const wrote = await withTransaction(ctx.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [ELECTION_LOCK_KEY]);
      const { rows } = await client.query(
        'SELECT 1 FROM results WHERE election_id = $1 AND county_id = $2',
        [electionId, countyId],
      );
      if (rows.length > 0) return false;
      await storeResult(client, ctx.board, { body: decided, storedAt: ctx.now() });
      return true;
    });
    if (wrote) {
      ctx.log('info', 'count: result stored', { electionId, countyId, status: decided.status });
      report.results.push({ countyId, status: decided.status });
    }
  }
}

function emptyReport(electionId: string): ElectionReport {
  return {
    electionId,
    basis: 'none',
    refusal: null,
    sharesStored: [],
    sharesRefused: [],
    results: [],
  };
}

/**
 * One count pass at this tier (every election in its work list, or only `electionId`). Peer and
 * verification problems never throw; a database error is logged and rethrown after the other
 * elections had their turn.
 */
export async function runCountSync(deps: {
  ctx: TierContext;
  peers: PeerClient;
  memory?: CountMemory;
  electionId?: string;
  /** Honour the per-election back-off (the background loop's own passes only). */
  backoff?: boolean;
}): Promise<CountSyncReport> {
  const { ctx, peers } = deps;
  const memory = deps.memory ?? new CountMemory();
  const report: CountSyncReport = { elections: [] };
  const work =
    deps.electionId !== undefined
      ? [deps.electionId]
      : await listCountWork(ctx.pool, ctx.tier.scope.length);
  const errors: unknown[] = [];
  for (const electionId of work) {
    if (deps.backoff === true && !memory.due(electionId, ctx.now().getTime())) continue;
    const r = emptyReport(electionId);
    report.elections.push(r);
    try {
      const seen = await countElection(ctx, peers, memory, electionId, r);
      const progressed = r.basis === 'stored' || r.sharesStored.length > 0 || r.results.length > 0;
      memory.afterPass(electionId, ctx.now().getTime(), progressed, seen);
    } catch (error) {
      ctx.log('error', 'count: count step failed', { electionId, error: describe(error) });
      errors.push(error);
    }
  }
  if (errors.length > 0) throw errors[0];
  return report;
}
