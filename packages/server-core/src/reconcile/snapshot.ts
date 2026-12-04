// Reconciler snapshots (DESIGN 11.2). All hashing and sorting comes from the ledger so
// three independently written databases compare byte for byte.
import {
  bytesToB64u,
  computeActiveSetHash,
  computeSubmissionSetHash,
  computeTotalsHash,
  selectActiveRefs,
  sortBallotRefs,
  type BallotRef,
  type TotalsRow,
} from '@vs/crypto/ledger';
import {
  RECONCILE_SUMMARY_FORMAT,
  ReconcileSummarySchema,
  type ReconcileSnapshot,
  type ReconcileSummary,
  type ReconcileTcList,
  type SnapshotDigest,
  type TierKind,
} from '@vs/shared';
import { withTransaction, type Pool, type Queryable } from '../db.js';

export async function listBallotRefs(
  q: Queryable,
  electionId: string,
  countyId: string,
): Promise<BallotRef[]> {
  const { rows } = await q.query<{ alias: string; seq: number; tc: Buffer }>(
    'SELECT alias, seq, tc FROM ballots WHERE election_id = $1 AND county_id = $2',
    [electionId, countyId],
  );
  return rows.map((r) => ({ alias: r.alias, seq: r.seq, tc: Uint8Array.from(r.tc) }));
}

export async function listTotalsRows(
  q: Queryable,
  electionId: string,
  countyId: string,
): Promise<TotalsRow[]> {
  const { rows } = await q.query<{
    contest_id: string;
    option_id: string;
    alpha: Buffer;
    beta: Buffer;
    ballot_count: number;
  }>(
    'SELECT contest_id, option_id, alpha, beta, ballot_count FROM totals WHERE election_id = $1 AND county_id = $2',
    [electionId, countyId],
  );
  return rows.map((r) => ({
    contestId: r.contest_id,
    optionId: r.option_id,
    alpha: Uint8Array.from(r.alpha),
    beta: Uint8Array.from(r.beta),
    ballotCount: r.ballot_count,
  }));
}

export async function listKnownElections(q: Queryable): Promise<string[]> {
  const { rows } = await q.query<{ election_id: string }>(
    'SELECT election_id FROM election_state UNION SELECT DISTINCT election_id FROM ballots',
  );
  return [...new Set(rows.map((r) => r.election_id))].sort();
}

async function snapshotTx<T>(
  pool: Pool,
  fn: (q: Queryable, asOf: string) => Promise<T>,
): Promise<T> {
  // One consistent view: the ballots, the totals and asOf all come from the same snapshot.
  return withTransaction(
    pool,
    async (client) => {
      const { rows } = await client.query<{ now: Date }>('SELECT now() AS now');
      const now = rows[0]?.now;
      if (!(now instanceof Date)) throw new Error('SELECT now() returned no timestamp');
      return fn(client, now.toISOString());
    },
    { isolation: 'repeatable read', readOnly: true },
  );
}

// The five digest fields and the snapshot of one county, on the caller's client / transaction.
async function snapshotWith(
  q: Queryable,
  tierId: string,
  electionId: string,
  countyId: string,
  asOf: string,
): Promise<ReconcileSnapshot> {
  const refs = await listBallotRefs(q, electionId, countyId);
  const totals = await listTotalsRows(q, electionId, countyId);
  return {
    tier: tierId,
    electionId,
    countyId,
    ballotCount: selectActiveRefs(refs).length,
    submissionCount: refs.length,
    activeSetHash: bytesToB64u(computeActiveSetHash(electionId, countyId, refs)),
    submissionSetHash: bytesToB64u(computeSubmissionSetHash(electionId, countyId, refs)),
    totalsHash: bytesToB64u(computeTotalsHash(electionId, countyId, totals)),
    asOf,
  };
}

// An unknown election or a county without ballots yields a valid zero snapshot (not a 404), so
// two empty tiers match.
export async function computeReconcileSnapshot(
  pool: Pool,
  tierId: string,
  electionId: string,
  countyId: string,
): Promise<ReconcileSnapshot> {
  return snapshotTx(pool, (q, asOf) => snapshotWith(q, tierId, electionId, countyId, asOf));
}

/**
 * Phase 5b (spec 7.2): the five digest fields of one county computed on the caller's client or
 * transaction, exactly as computeReconcileSnapshot computes them (federal's start-count re-checks
 * its own observation inside its transaction; the count step compares its own totals).
 */
export async function snapshotDigestWith(
  q: Queryable,
  electionId: string,
  countyId: string,
): Promise<SnapshotDigest> {
  return snapshotDigest(
    await snapshotWith(q, 'unused', electionId, countyId, new Date(0).toISOString()),
  );
}

/**
 * Phase 5b (spec 7.2): GET /reconcile/summary. Every county of this tier's scope (config order)
 * from one repeatable-read read-only snapshot: its ReconcileSnapshot (exactly
 * computeReconcileSnapshot's values) and the distinct aliases in its roster (roster_keys), so the
 * browser's cheating checks can compare the three tiers and the roster with the registered voters.
 * An unknown election gives zero snapshots, as GET /reconcile does. Parsed before it leaves.
 */
export async function computeReconcileSummary(
  pool: Pool,
  tier: { id: string; kind: TierKind; scope: readonly string[] },
  electionId: string,
): Promise<ReconcileSummary> {
  return snapshotTx(pool, async (q, asOf) => {
    const { rows } = await q.query<{ county_id: string; n: number }>(
      `SELECT county_id, count(DISTINCT alias)::int AS n FROM roster_keys
        WHERE election_id = $1 AND county_id = ANY($2::text[])
        GROUP BY county_id`,
      [electionId, [...tier.scope]],
    );
    const roster = new Map(rows.map((r) => [r.county_id, r.n]));
    const counties: ReconcileSummary['counties'] = [];
    for (const countyId of tier.scope) {
      counties.push({
        snapshot: await snapshotWith(q, tier.id, electionId, countyId, asOf),
        rosterAliases: roster.get(countyId) ?? 0,
      });
    }
    return ReconcileSummarySchema.parse({
      format: RECONCILE_SUMMARY_FORMAT,
      tier: tier.id,
      kind: tier.kind,
      electionId,
      asOf,
      counties,
    });
  });
}

export async function computeReconcileTcList(
  pool: Pool,
  tierId: string,
  electionId: string,
  countyId: string,
): Promise<ReconcileTcList> {
  return snapshotTx(pool, async (q, asOf) => {
    const refs = sortBallotRefs(await listBallotRefs(q, electionId, countyId));
    return {
      tier: tierId,
      electionId,
      countyId,
      entries: refs.map((r) => ({ alias: r.alias, seq: r.seq, tc: bytesToB64u(r.tc) })),
      asOf,
    };
  });
}

export function snapshotDigest(s: ReconcileSnapshot): SnapshotDigest {
  return {
    ballotCount: s.ballotCount,
    submissionCount: s.submissionCount,
    activeSetHash: s.activeSetHash,
    submissionSetHash: s.submissionSetHash,
    totalsHash: s.totalsHash,
  };
}

// Compares the five digest fields only: tier and asOf legitimately differ between tiers.
export function snapshotsMatch(a: ReconcileSnapshot, b: ReconcileSnapshot): boolean {
  return (
    a.ballotCount === b.ballotCount &&
    a.submissionCount === b.submissionCount &&
    a.activeSetHash === b.activeSetHash &&
    a.submissionSetHash === b.submissionSetHash &&
    a.totalsHash === b.totalsHash
  );
}
