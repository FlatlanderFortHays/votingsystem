// Is a stored ballot row still the ballot that was cast? (THREAT_MODEL S03.) The tracking-code
// lists, the snapshots and the regenerated confirmations all read the alias, seq and tc COLUMNS,
// so a superuser who rewrites the stored request (the ciphertexts) and leaves the tc column alone
// would change nothing they compare. This recomputes the tc from the stored request and checks
// every column against it. Used by the intake before a re-vote subtracts the superseded ballot,
// by Check my vote, and by the reconciler's own-row sweep; a bad row becomes a
// stored_ballot_invalid alert naming its tc.
import { bytesToB64u, computeTrackingCode } from '@vs/crypto/ledger';
import { CastRequestSchema, type CastRequestWire } from '@vs/shared';
import { recordAlert } from '../alerts.js';
import type { BoardStore } from '../board.js';
import type { Pool, Queryable } from '../db.js';

export interface StoredBallotRowFull {
  election_id: string;
  county_id: string;
  alias: string;
  seq: number;
  tc: Buffer;
  board_seq: string;
  request: unknown;
}

/** The SELECT list that fills StoredBallotRowFull. */
export const STORED_BALLOT_COLUMNS = 'election_id, county_id, alias, seq, tc, board_seq, request';

/**
 * The stored request when it is a valid cast request whose own fields and recomputed tracking
 * code equal the row's columns; null otherwise.
 */
export function verifiedStoredRequest(row: StoredBallotRowFull): CastRequestWire | null {
  const parsed = CastRequestSchema.safeParse(row.request);
  if (!parsed.success) return null;
  const req = parsed.data;
  const tc = bytesToB64u(Uint8Array.from(row.tc));
  if (
    req.electionId !== row.election_id ||
    req.countyId !== row.county_id ||
    req.alias !== row.alias ||
    req.seq !== row.seq ||
    req.tc !== tc
  ) {
    return null;
  }
  let recomputed: string;
  try {
    recomputed = bytesToB64u(computeTrackingCode(req.ballot));
  } catch {
    return null;
  }
  return recomputed === tc ? req : null;
}

/** Records (once per tc) that this tier's stored ballot row no longer matches its tracking code. */
export async function recordStoredBallotInvalid(
  pool: Pool,
  board: BoardStore,
  observer: string,
  now: Date,
  row: StoredBallotRowFull,
): Promise<{ created: boolean }> {
  const result = await recordAlert(pool, board, {
    kind: 'stored_ballot_invalid',
    electionId: row.election_id,
    countyId: row.county_id,
    observer,
    detectedAt: now.toISOString(),
    alias: row.alias,
    seq: row.seq,
    tc: bytesToB64u(Uint8Array.from(row.tc)),
  });
  return { created: result.created };
}

/**
 * One step of the reconciler's sweep over this tier's own ballots: up to `limit` rows with
 * board_seq above `after`, in board order. Returns the rows that fail verifiedStoredRequest and
 * the cursor for the next step (0 again once the end was reached, so the sweep wraps around and
 * a row edited after it was checked is found on a later pass).
 */
export async function sweepStoredBallots(
  q: Queryable,
  after: number,
  limit: number,
): Promise<{ bad: StoredBallotRowFull[]; next: number }> {
  const { rows } = await q.query<StoredBallotRowFull>(
    `SELECT ${STORED_BALLOT_COLUMNS} FROM ballots WHERE board_seq > $1 ORDER BY board_seq LIMIT $2`,
    [after, limit],
  );
  const bad = rows.filter((r) => verifiedStoredRequest(r) === null);
  const last = rows.at(-1);
  return { bad, next: rows.length < limit || last === undefined ? 0 : Number(last.board_seq) };
}
