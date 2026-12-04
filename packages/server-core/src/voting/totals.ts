// Sealed running totals and counters (DESIGN 11.1; spec 4.6), updated inside the intake
// transaction after its board append. Every append at a tier queues on the board_head row lock,
// so the plain read-modify-write here is serialised. For every (contest, option) of the new
// ballot: new = current + (alpha, beta), minus the superseded ballot's ciphertext on a re-vote.
// Canonical ristretto encodings and commutative point addition make tiers that hold the same
// active ballots hold byte-identical rows, in whatever order the ballots arrived.
import {
  addCiphertexts,
  ciphertextFromBytes,
  ciphertextFromJson,
  ciphertextToBytes,
  subtractCiphertexts,
  ZERO_CIPHERTEXT,
  type Ciphertext,
} from '@vs/crypto/ballot';
import type { EncryptedBallotWire } from '@vs/shared';
import type { PoolClient } from '../db.js';

export interface TotalsUpdate {
  electionId: string;
  countyId: string;
  ballot: EncryptedBallotWire;
  /** The alias's previous active ballot (seq - 1), or null for its first ballot. */
  superseded: EncryptedBallotWire | null;
  now: Date;
}

function selectionsOf(ballot: EncryptedBallotWire): Map<string, Ciphertext> {
  const out = new Map<string, Ciphertext>();
  for (const contest of ballot.contests) {
    for (const sel of contest.selections) {
      out.set(`${contest.contestId}\u0000${sel.optionId}`, ciphertextFromJson(sel));
    }
  }
  return out;
}

export async function applyBallotToTotals(client: PoolClient, u: TotalsUpdate): Promise<void> {
  const old = u.superseded === null ? null : selectionsOf(u.superseded);
  const first = u.superseded === null;
  for (const contest of u.ballot.contests) {
    for (const sel of contest.selections) {
      const { rows } = await client.query<{ alpha: Buffer; beta: Buffer; ballot_count: number }>(
        `SELECT alpha, beta, ballot_count FROM totals
          WHERE election_id = $1 AND county_id = $2 AND contest_id = $3 AND option_id = $4`,
        [u.electionId, u.countyId, contest.contestId, sel.optionId],
      );
      const row = rows[0];
      const current =
        row === undefined
          ? ZERO_CIPHERTEXT
          : ciphertextFromBytes({
              alpha: Uint8Array.from(row.alpha),
              beta: Uint8Array.from(row.beta),
            });
      let next = addCiphertexts(current, ciphertextFromJson(sel));
      if (old !== null) {
        const prior = old.get(`${contest.contestId}\u0000${sel.optionId}`);
        if (prior === undefined) {
          throw new Error('totals: the superseded ballot has a different style');
        }
        next = subtractCiphertexts(next, prior);
      }
      const bytes = ciphertextToBytes(next);
      const count = (row?.ballot_count ?? 0) + (first ? 1 : 0);
      await client.query(
        `INSERT INTO totals (election_id, county_id, contest_id, option_id, alpha, beta, ballot_count, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (election_id, county_id, contest_id, option_id) DO UPDATE
           SET alpha = EXCLUDED.alpha, beta = EXCLUDED.beta, ballot_count = EXCLUDED.ballot_count,
               updated_at = EXCLUDED.updated_at`,
        [
          u.electionId,
          u.countyId,
          contest.contestId,
          sel.optionId,
          Buffer.from(bytes.alpha),
          Buffer.from(bytes.beta),
          count,
          u.now,
        ],
      );
    }
  }
  await client.query(
    `INSERT INTO counters (election_id, county_id, ballot_count, submission_count, updated_at)
     VALUES ($1, $2, $3, 1, $4)
     ON CONFLICT (election_id, county_id) DO UPDATE
       SET ballot_count = counters.ballot_count + $3,
           submission_count = counters.submission_count + 1, updated_at = $4`,
    [u.electionId, u.countyId, first ? 1 : 0, u.now],
  );
}

export interface TotalsAdjustment {
  electionId: string;
  countyId: string;
  add: readonly EncryptedBallotWire[];
  remove: readonly EncryptedBallotWire[];
  /** Added to counters.ballot_count and to ballot_count of every totals row touched. */
  ballotCountDelta: number;
  /** Added to counters.submission_count. */
  submissionCountDelta: number;
  now: Date;
}

function selectionKeys(ballot: EncryptedBallotWire): string {
  return [...selectionsOf(ballot).keys()].sort().join('\u0001');
}

/**
 * Insider tooling (the demo's Simulate cheating, THREAT_MODEL S01-S03) and tests: changes one
 * county's sealed totals and counters by whole ballots with the intake's own arithmetic, in the
 * caller's transaction. For every (contest, option) of the added and removed ballots: current (or
 * the identity pair) + Σ add − Σ remove, ballot_count + ballotCountDelta. Throws Error if the
 * ballots' (contest, option) sets differ, a removed ballot's row does not exist, or a count would go
 * below 0 (the caller's transaction then rolls back).
 */
export async function adjustTotals(client: PoolClient, a: TotalsAdjustment): Promise<void> {
  if (!Number.isSafeInteger(a.ballotCountDelta) || !Number.isSafeInteger(a.submissionCountDelta)) {
    throw new Error('totals adjustment: the deltas must be integers');
  }
  const ballots = [...a.add, ...a.remove];
  const first = ballots[0];
  if (first !== undefined) {
    const shape = selectionKeys(first);
    for (const b of ballots) {
      if (selectionKeys(b) !== shape) {
        throw new Error('totals adjustment: the ballots have different (contest, option) sets');
      }
    }
    const added = a.add.map(selectionsOf);
    const removed = a.remove.map(selectionsOf);
    for (const [key] of selectionsOf(first)) {
      const [contestId, optionId] = key.split('\u0000') as [string, string];
      const { rows } = await client.query<{ alpha: Buffer; beta: Buffer; ballot_count: number }>(
        `SELECT alpha, beta, ballot_count FROM totals
          WHERE election_id = $1 AND county_id = $2 AND contest_id = $3 AND option_id = $4
          FOR UPDATE`,
        [a.electionId, a.countyId, contestId, optionId],
      );
      const row = rows[0];
      if (row === undefined && removed.length > 0) {
        throw new Error('totals adjustment: a removed ballot has no totals row');
      }
      let next =
        row === undefined
          ? ZERO_CIPHERTEXT
          : ciphertextFromBytes({
              alpha: Uint8Array.from(row.alpha),
              beta: Uint8Array.from(row.beta),
            });
      for (const sel of added) next = addCiphertexts(next, sel.get(key) as Ciphertext);
      for (const sel of removed) next = subtractCiphertexts(next, sel.get(key) as Ciphertext);
      const count = (row?.ballot_count ?? 0) + a.ballotCountDelta;
      if (count < 0) throw new Error('totals adjustment: a ballot count would go below 0');
      const bytes = ciphertextToBytes(next);
      await client.query(
        `INSERT INTO totals (election_id, county_id, contest_id, option_id, alpha, beta, ballot_count, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (election_id, county_id, contest_id, option_id) DO UPDATE
           SET alpha = EXCLUDED.alpha, beta = EXCLUDED.beta, ballot_count = EXCLUDED.ballot_count,
               updated_at = EXCLUDED.updated_at`,
        [
          a.electionId,
          a.countyId,
          contestId,
          optionId,
          Buffer.from(bytes.alpha),
          Buffer.from(bytes.beta),
          count,
          a.now,
        ],
      );
    }
  }
  const { rows } = await client.query<{ ballot_count: number; submission_count: number }>(
    `SELECT ballot_count, submission_count FROM counters
      WHERE election_id = $1 AND county_id = $2 FOR UPDATE`,
    [a.electionId, a.countyId],
  );
  const ballotCount = (rows[0]?.ballot_count ?? 0) + a.ballotCountDelta;
  const submissionCount = (rows[0]?.submission_count ?? 0) + a.submissionCountDelta;
  if (ballotCount < 0 || submissionCount < 0) {
    throw new Error('totals adjustment: a counter would go below 0');
  }
  await client.query(
    `INSERT INTO counters (election_id, county_id, ballot_count, submission_count, updated_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (election_id, county_id) DO UPDATE
       SET ballot_count = EXCLUDED.ballot_count, submission_count = EXCLUDED.submission_count,
           updated_at = EXCLUDED.updated_at`,
    [a.electionId, a.countyId, ballotCount, submissionCount, a.now],
  );
}
