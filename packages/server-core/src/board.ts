// Public bulletin board: an append-only, signed hash chain per tier (DESIGN 13.2).
import {
  bytesToB64u,
  canonicalize,
  computeEntryHash,
  equalBytes,
  GENESIS_CURSOR,
  isBoardEntryType,
  JcsError,
  SIG_TAGS,
  verifyChainSegment,
  type BoardEntryType,
  type ChainCursor,
  type ChainEntry,
  type ChainProblem,
} from '@vs/crypto/ledger';
import { validateBoardBody, type BoardEntryWire } from '@vs/shared';
import { withTransaction, type Pool, type PoolClient, type Queryable } from './db.js';
import type { TierIdentity } from './identity.js';

export interface BoardEntryRow {
  seq: number;
  prevHash: Uint8Array;
  entryType: BoardEntryType;
  body: unknown;
  entryHash: Uint8Array;
  sig: Uint8Array;
  createdAt: Date;
}

export interface BoardHead {
  seq: number;
  entryHash: Uint8Array;
}

export class BoardError extends Error {
  constructor(
    readonly code: 'invalid_body' | 'non_canonical_body' | 'head_moved',
    message: string,
  ) {
    super(message);
    this.name = 'BoardError';
  }
}

export type ChainVerification =
  | { ok: true; length: number; headHash: Uint8Array }
  | { ok: false; length: number; problem: ChainProblem };

export interface BoardStore {
  readonly identity: TierIdentity;
  append(client: PoolClient, entryType: BoardEntryType, body: unknown): Promise<BoardEntryRow>;
  head(q: Queryable): Promise<BoardHead>;
  list(q: Queryable, after: number, limit: number): Promise<BoardEntryRow[]>;
  get(q: Queryable, seq: number): Promise<BoardEntryRow | null>;
  verifyChain(pool: Pool, options?: { batchSize?: number }): Promise<ChainVerification>;
}

interface EntryDbRow {
  seq: string;
  prev_hash: Buffer;
  entry_type: string;
  body: unknown;
  entry_hash: Buffer;
  sig: Buffer;
  created_at: Date;
}

const ENTRY_COLUMNS = 'seq, prev_hash, entry_type, body, entry_hash, sig, created_at';

function toSafeInt(value: string | number, what: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error(`${what} ${String(value)} is not a safe integer`);
  return n;
}

// Rows are read as stored, even a tampered entry type, so verifyChain can report it.
function rawEntry(row: EntryDbRow): ChainEntry & { createdAt: Date } {
  return {
    seq: toSafeInt(row.seq, 'board seq'),
    prevHash: Uint8Array.from(row.prev_hash),
    entryType: row.entry_type,
    body: row.body,
    entryHash: Uint8Array.from(row.entry_hash),
    sig: Uint8Array.from(row.sig),
    createdAt: row.created_at,
  };
}

function toRow(row: EntryDbRow): BoardEntryRow {
  const e = rawEntry(row);
  if (!isBoardEntryType(e.entryType)) {
    throw new Error(`board entry ${e.seq} has unknown type ${JSON.stringify(e.entryType)}`);
  }
  return { ...e, entryType: e.entryType };
}

async function readHead(q: Queryable, lock: boolean): Promise<BoardHead> {
  const { rows } = await q.query<{ seq: string; entry_hash: Buffer }>(
    `SELECT seq, entry_hash FROM board_head WHERE id = 1${lock ? ' FOR UPDATE' : ''}`,
  );
  const row = rows[0];
  if (!row) throw new Error('board_head row is missing (migrations not applied?)');
  return { seq: toSafeInt(row.seq, 'board head seq'), entryHash: Uint8Array.from(row.entry_hash) };
}

export function createBoardStore(identity: TierIdentity): BoardStore {
  return {
    identity,

    // Must run inside the caller's transaction, so the entry commits atomically with whatever
    // it records (a ballot row, an alert row, ...).
    async append(client, entryType, body) {
      const valid = validateBoardBody(entryType, body);
      if (!valid.ok) throw new BoardError('invalid_body', `${entryType}: ${valid.message}`);
      let json: string;
      try {
        json = canonicalize(body);
      } catch (error) {
        if (error instanceof JcsError) throw new BoardError('non_canonical_body', error.message);
        throw error;
      }
      // Row lock on the single head row: concurrent appenders queue here, so the chain cannot fork.
      const head = await readHead(client, true);
      const seq = head.seq + 1;
      const entryHash = computeEntryHash({ prevHash: head.entryHash, seq, entryType, body });
      const sig = identity.sign(SIG_TAGS.boardEntry, entryHash);
      const inserted = await client.query<{ created_at: Date }>(
        'INSERT INTO board_entries (seq, prev_hash, entry_type, body, entry_hash, sig) VALUES ($1, $2, $3, $4::jsonb, $5, $6) RETURNING created_at',
        [
          seq,
          Buffer.from(head.entryHash),
          entryType,
          json,
          Buffer.from(entryHash),
          Buffer.from(sig),
        ],
      );
      const updated = await client.query(
        'UPDATE board_head SET seq = $1, entry_hash = $2 WHERE id = 1 AND seq = $3',
        [seq, Buffer.from(entryHash), head.seq],
      );
      if (updated.rowCount !== 1) {
        throw new BoardError('head_moved', `board head moved while appending entry ${seq}`);
      }
      const createdAt = inserted.rows[0]?.created_at;
      if (!(createdAt instanceof Date)) throw new Error('INSERT did not return created_at');
      return {
        seq,
        prevHash: head.entryHash,
        entryType,
        body: JSON.parse(json) as unknown,
        entryHash,
        sig,
        createdAt,
      };
    },

    head(q) {
      return readHead(q, false);
    },

    async list(q, after, limit) {
      const { rows } = await q.query<EntryDbRow>(
        `SELECT ${ENTRY_COLUMNS} FROM board_entries WHERE seq > $1 ORDER BY seq LIMIT $2`,
        [after, limit],
      );
      return rows.map(toRow);
    },

    async get(q, seq) {
      const { rows } = await q.query<EntryDbRow>(
        `SELECT ${ENTRY_COLUMNS} FROM board_entries WHERE seq = $1`,
        [seq],
      );
      const row = rows[0];
      return row ? toRow(row) : null;
    },

    // Recomputes every hash and signature from the stored rows. This is what detects an insider
    // who edits SQL directly with triggers disabled (THREAT_MODEL S03).
    async verifyChain(pool, options = {}) {
      const batchSize = options.batchSize ?? 500;
      return withTransaction(
        pool,
        async (client): Promise<ChainVerification> => {
          let cursor: ChainCursor = GENESIS_CURSOR;
          for (;;) {
            const { rows } = await client.query<EntryDbRow>(
              `SELECT ${ENTRY_COLUMNS} FROM board_entries WHERE seq > $1 ORDER BY seq LIMIT $2`,
              [cursor.seq, batchSize],
            );
            if (rows.length === 0) break;
            const result = verifyChainSegment(rows.map(rawEntry), identity.publicKey, cursor);
            if (!result.ok) {
              return { ok: false, length: result.problem.seq - 1, problem: result.problem };
            }
            cursor = result.cursor;
            if (rows.length < batchSize) break;
          }
          const head = await readHead(client, false);
          if (head.seq !== cursor.seq || !equalBytes(head.entryHash, cursor.hash)) {
            return {
              ok: false,
              length: cursor.seq,
              problem: {
                seq: head.seq,
                kind: 'head_mismatch',
                detail: `board_head is at seq ${head.seq} but the last valid entry is ${cursor.seq}`,
              },
            };
          }
          return { ok: true, length: cursor.seq, headHash: cursor.hash };
        },
        { isolation: 'repeatable read', readOnly: true },
      );
    },
  };
}

export function boardEntryToWire(row: BoardEntryRow): BoardEntryWire {
  // The body was validated against its entry type on append; the cast only restores that pairing.
  return {
    seq: row.seq,
    prevHash: bytesToB64u(row.prevHash),
    entryType: row.entryType,
    body: row.body,
    entryHash: bytesToB64u(row.entryHash),
    sig: bytesToB64u(row.sig),
    createdAt: row.createdAt.toISOString(),
  } as BoardEntryWire;
}
