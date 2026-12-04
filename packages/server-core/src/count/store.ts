// The count's storage at every tier (Phase 5b spec 6.1, 7.3.2; DESIGN 8.6, 12). count_basis holds
// federal's signed count basis (federal: the one it signed; states and counties: the one they
// re-checked), decryption_shares the trustees' shares this tier verified, results this tier's
// per-county results. Each write puts its statement on this tier's board first (count_basis,
// decryption_share, result) and then inserts the row that references that entry, in the caller's
// transaction, which holds ELECTION_LOCK_KEY. All three tables are append-only (VS001).
//
// Every reader parses the rows again with the shared schemas: a corrupted row is a loud error (a
// 500 or a failed pass), never a wrong answer.
import { z } from 'zod';
import { b64uToBytes, bytesToB64u } from '@vs/crypto/ledger';
import { countBasisHash } from '@vs/crypto/election';
import {
  BasisCheckSchema,
  DECRYPTION_SHARES_ENTRY_FORMAT,
  DecryptionShareSchema,
  ResultBodySchema,
  SignedCountBasisSchema,
  type BasisCheck,
  type DecryptionShareWire,
  type ResultBody,
  type SignedCountBasis,
} from '@vs/shared';
import type { BoardStore } from '../board.js';
import type { PoolClient, Queryable } from '../db.js';

export interface StoredBasis {
  signed: SignedCountBasis;
  basisHash: string; // b64u
  checks: BasisCheck[];
  boardSeq: number;
  storedAt: Date;
}

export interface StoredShareRow {
  trusteeId: string;
  share: DecryptionShareWire;
  boardSeq: number;
  storedAt: Date;
}

export interface StoredResult {
  countyId: string;
  body: ResultBody;
  boardSeq: number;
}

const ChecksSchema = z.array(BasisCheckSchema).max(256);

function toSafeInt(value: string | number, what: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error(`${what} ${String(value)} is not a safe integer`);
  return n;
}

/** Code-unit order (never a database collation): every tier sorts the same way. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The election's stored count basis, or null. Throws on a corrupted row. */
export async function readStoredBasis(
  q: Queryable,
  electionId: string,
): Promise<StoredBasis | null> {
  const { rows } = await q.query<{
    basis: unknown;
    basis_hash: Buffer;
    signature: Buffer;
    checks: unknown;
    board_seq: string;
    stored_at: Date;
  }>(
    `SELECT basis, basis_hash, signature, checks, board_seq, stored_at
       FROM count_basis WHERE election_id = $1`,
    [electionId],
  );
  const row = rows[0];
  if (row === undefined) return null;
  const signed = SignedCountBasisSchema.parse({
    basis: row.basis,
    signature: bytesToB64u(Uint8Array.from(row.signature)),
  });
  const basisHash = bytesToB64u(Uint8Array.from(row.basis_hash));
  if (countBasisHash(signed.basis) !== basisHash) {
    throw new Error(`count basis of ${electionId}: the stored hash does not match the basis`);
  }
  if (signed.basis.electionId !== electionId) {
    throw new Error(`count basis of ${electionId}: the stored basis is for another election`);
  }
  return {
    signed,
    basisHash,
    checks: ChecksSchema.parse(row.checks),
    boardSeq: toSafeInt(row.board_seq, 'board seq'),
    storedAt: row.stored_at,
  };
}

/**
 * Board 'count_basis' (body = signed, word for word) -> count_basis insert. Caller's transaction,
 * holding ELECTION_LOCK_KEY; `signed` already verified (federal: it signed it; a follower: its
 * re-check accepted it).
 */
export async function storeCountBasis(
  client: PoolClient,
  board: BoardStore,
  input: {
    signed: SignedCountBasis;
    basisHash: string;
    checks: readonly BasisCheck[];
    storedAt: Date;
  },
): Promise<{ boardSeq: number }> {
  const signed = SignedCountBasisSchema.parse(input.signed);
  if (countBasisHash(signed.basis) !== input.basisHash) {
    throw new Error(`count basis of ${signed.basis.electionId}: the hash does not match the basis`);
  }
  const checks = ChecksSchema.parse(input.checks);
  const entry = await board.append(client, 'count_basis', signed);
  await client.query(
    `INSERT INTO count_basis (election_id, basis, basis_hash, signature, checks, board_seq, stored_at)
     VALUES ($1, $2::jsonb, $3, $4, $5::jsonb, $6, $7)`,
    [
      signed.basis.electionId,
      JSON.stringify(signed.basis),
      Buffer.from(b64uToBytes(input.basisHash, 32)),
      Buffer.from(b64uToBytes(signed.signature, 64)),
      JSON.stringify(checks),
      entry.seq,
      input.storedAt,
    ],
  );
  return { boardSeq: entry.seq };
}

/**
 * Every stored share of the election (optionally of one trustee), sorted in TS by (trusteeId,
 * countyId, contestId, optionId), never by SQL collation. Throws on a corrupted row.
 */
export async function listStoredShares(
  q: Queryable,
  electionId: string,
  trusteeId?: string,
): Promise<StoredShareRow[]> {
  const { rows } = await q.query<{
    trustee_id: string;
    county_id: string;
    contest_id: string;
    option_id: string;
    share: Buffer;
    proof: unknown;
    board_seq: string;
    stored_at: Date;
  }>(
    `SELECT trustee_id, county_id, contest_id, option_id, share, proof, board_seq, stored_at
       FROM decryption_shares
      WHERE election_id = $1 AND ($2::text IS NULL OR trustee_id = $2)`,
    [electionId, trusteeId ?? null],
  );
  const out = rows.map((r): StoredShareRow => ({
    trusteeId: r.trustee_id,
    share: DecryptionShareSchema.parse({
      trusteeId: r.trustee_id,
      countyId: r.county_id,
      contestId: r.contest_id,
      optionId: r.option_id,
      share: bytesToB64u(Uint8Array.from(r.share)),
      proof: r.proof,
    }),
    boardSeq: toSafeInt(r.board_seq, 'board seq'),
    storedAt: r.stored_at,
  }));
  return out.sort(
    (a, b) =>
      compareText(a.trusteeId, b.trusteeId) ||
      compareText(a.share.countyId, b.share.countyId) ||
      compareText(a.share.contestId, b.share.contestId) ||
      compareText(a.share.optionId, b.share.optionId),
  );
}

/**
 * Board 'decryption_share' { format, electionId, trusteeId, basisHash, shares } -> one row per
 * share. Caller's transaction holding ELECTION_LOCK_KEY; shares already verified; non-empty.
 */
export async function storeTrusteeShares(
  client: PoolClient,
  board: BoardStore,
  input: {
    electionId: string;
    trusteeId: string;
    basisHash: string;
    shares: readonly DecryptionShareWire[];
    storedAt: Date;
  },
): Promise<{ boardSeq: number }> {
  if (input.shares.length === 0) {
    throw new Error(`no decryption shares of ${input.trusteeId} to store`);
  }
  const shares = input.shares.map((s) => DecryptionShareSchema.parse(s));
  const entry = await board.append(client, 'decryption_share', {
    format: DECRYPTION_SHARES_ENTRY_FORMAT,
    electionId: input.electionId,
    trusteeId: input.trusteeId,
    basisHash: input.basisHash,
    shares,
  });
  for (const s of shares) {
    await client.query(
      `INSERT INTO decryption_shares
         (election_id, trustee_id, county_id, contest_id, option_id, share, proof, board_seq, stored_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)`,
      [
        input.electionId,
        s.trusteeId,
        s.countyId,
        s.contestId,
        s.optionId,
        Buffer.from(b64uToBytes(s.share, 32)),
        JSON.stringify(s.proof),
        entry.seq,
        input.storedAt,
      ],
    );
  }
  return { boardSeq: entry.seq };
}

/** This tier's stored results of the election (no particular order). Throws on a corrupted row. */
export async function listStoredResults(q: Queryable, electionId: string): Promise<StoredResult[]> {
  const { rows } = await q.query<{
    county_id: string;
    status: string;
    body: unknown;
    board_seq: string;
  }>('SELECT county_id, status, body, board_seq FROM results WHERE election_id = $1', [electionId]);
  return rows.map((r): StoredResult => {
    const body = ResultBodySchema.parse(r.body);
    if (
      body.countyId !== r.county_id ||
      body.status !== r.status ||
      body.electionId !== electionId
    ) {
      throw new Error(`result row of ${electionId}/${r.county_id} does not match its body`);
    }
    return { countyId: r.county_id, body, boardSeq: toSafeInt(r.board_seq, 'board seq') };
  });
}

/** Board 'result' (body) -> results insert. Caller's transaction holding ELECTION_LOCK_KEY. */
export async function storeResult(
  client: PoolClient,
  board: BoardStore,
  input: { body: ResultBody; storedAt: Date },
): Promise<{ boardSeq: number }> {
  const body = ResultBodySchema.parse(input.body);
  const entry = await board.append(client, 'result', body);
  await client.query(
    `INSERT INTO results (election_id, county_id, status, body, board_seq, stored_at)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
    [body.electionId, body.countyId, body.status, JSON.stringify(body), entry.seq, input.storedAt],
  );
  return { boardSeq: entry.seq };
}
