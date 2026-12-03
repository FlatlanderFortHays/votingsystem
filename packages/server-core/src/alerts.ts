import { bytesToHex, canonicalizeToBytes, concatBytes, lpUtf8, sha256 } from '@vs/crypto/ledger';
import { AlertBodySchema, type AlertBody, type AlertRecord } from '@vs/shared';
import type { BoardStore } from './board.js';
import { isUniqueViolation, withTransaction, type Pool, type Queryable } from './db.js';

// Omit must distribute over the union, or the `kind` discriminant is lost.
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

// An alert body before it is recorded.
export type AlertDraft = DistributiveOmit<AlertBody, 'detectedAt'>;

const DEDUP_TAG = 'vs/alert-dedup/v1';

// The same problem seen again (by a later reconciler run or a restarted process) maps to the same
// key, so it is recorded once. detectedAt is excluded because it changes with every sighting.
// An equivocation is keyed by its (election, county, alias, seq) without the submitted tc: the
// first conflicting ballot already proves the alias's key signed two ballots for one number, and
// every fresh encryption has a new tc, so keying on it would let one voter append an unbounded
// number of alerts (THREAT_MODEL S33).
export function alertDedupKey(body: AlertBody | AlertDraft): string {
  const copy: Record<string, unknown> = { ...body };
  delete copy.detectedAt;
  if (copy.kind === 'equivocation') delete copy.tcSubmitted;
  return bytesToHex(sha256(concatBytes(lpUtf8(DEDUP_TAG), canonicalizeToBytes(copy))));
}

export async function recordAlert(
  pool: Pool,
  board: BoardStore,
  body: AlertBody,
): Promise<{ created: boolean; id: number | null; boardSeq: number | null }> {
  const key = alertDedupKey(body);
  try {
    return await withTransaction(pool, async (client) => {
      const existing = await client.query('SELECT 1 FROM alerts WHERE dedup_key = $1', [key]);
      if (existing.rowCount !== null && existing.rowCount > 0) {
        return { created: false, id: null, boardSeq: null };
      }
      const entry = await board.append(client, 'alert', body);
      const peer = 'peer' in body ? body.peer : null;
      const { rows } = await client.query<{ id: string }>(
        'INSERT INTO alerts (dedup_key, kind, election_id, county_id, peer_tier_id, body, board_seq) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7) RETURNING id',
        [key, body.kind, body.electionId, body.countyId, peer, JSON.stringify(body), entry.seq],
      );
      const id = Number(rows[0]?.id);
      if (!Number.isSafeInteger(id)) throw new Error('INSERT INTO alerts did not return an id');
      return { created: true, id, boardSeq: entry.seq };
    });
  } catch (error) {
    // A concurrent recorder won the race; its row and board entry stand, ours rolled back.
    if (isUniqueViolation(error, 'alerts_dedup_key_key')) {
      return { created: false, id: null, boardSeq: null };
    }
    throw error;
  }
}

interface AlertDbRow {
  id: string;
  status: string;
  created_at: Date;
  board_seq: string;
  body: unknown;
}

export async function listAlerts(
  q: Queryable,
  filter: { electionId?: string; countyId?: string; limit: number },
): Promise<AlertRecord[]> {
  const { rows } = await q.query<AlertDbRow>(
    `SELECT id, status, created_at, board_seq, body FROM alerts
      WHERE ($1::text IS NULL OR election_id = $1) AND ($2::text IS NULL OR county_id = $2)
      ORDER BY id DESC LIMIT $3`,
    [filter.electionId ?? null, filter.countyId ?? null, filter.limit],
  );
  return rows.map((r) => {
    const status = r.status;
    if (status !== 'open' && status !== 'acknowledged' && status !== 'resolved') {
      throw new Error(`alert ${r.id} has invalid status ${status}`);
    }
    return {
      id: Number(r.id),
      status,
      createdAt: r.created_at.toISOString(),
      boardSeq: Number(r.board_seq),
      body: AlertBodySchema.parse(r.body),
    };
  });
}
