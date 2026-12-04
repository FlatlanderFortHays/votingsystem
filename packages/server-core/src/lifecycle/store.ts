// Election lifecycle storage at every tier (DESIGN 7; spec 5.2, 8). Federal stores the lifecycle
// records it signs and the manifest it finalizes; states and counties store the federal records and
// manifest they verified (the election follow loop). Both go through the same two writers, so every
// tier's board reads state_change / manifest entries in federal's order and GET /election-status
// reads the same tables everywhere. Write order (foreign keys): board entry -> election_state upsert
// -> election_records insert; board entry -> election_manifests insert -> election_state.manifest.
import { b64uToBytes, bytesToB64u } from '@vs/crypto/ledger';
import { electionRecordHash, manifestHash as computeManifestHash } from '@vs/crypto/election';
import {
  ElectionStateSchema,
  nextElectionState,
  SignedElectionRecordSchema,
  SignedManifestSchema,
  type ElectionState,
  type SignedElectionRecord,
  type SignedManifest,
} from '@vs/shared';
import type { BoardStore } from '../board.js';
import type { PoolClient, Queryable } from '../db.js';

/** pg_advisory_xact_lock key held by every lifecycle write (federal admin actions, follow applies). */
export const ELECTION_LOCK_KEY = 7_316_802_024;

/**
 * Federal's "count look" lock (Phase 5b review F3), on federal's database: start-count holds it as a
 * session lock from its look at the three databases until record 5 has committed, and the demo's
 * Simulate cheating callback holds it (transaction lock) from its check of federal's state until its
 * write at the cheated tier commits. A cheat therefore never lands between federal's look at a tier
 * and record 5, which would leave that tier refusing a basis that described it truthfully.
 */
export const COUNT_LOOK_LOCK_KEY = 7_316_802_026;

export interface StoredElectionRecord {
  seq: number;
  signed: SignedElectionRecord;
  recordHash: string; // b64u
  boardSeq: number;
  appliedAt: Date;
}

export interface StoredElectionManifest {
  signed: SignedManifest;
  manifestHash: string; // b64u
  boardSeq: number;
}

export interface ElectionHead {
  electionId: string;
  state: ElectionState;
  updatedAt: Date;
  manifest: StoredElectionManifest | null;
  last: StoredElectionRecord | null;
}

interface RecordDbRow {
  seq: number;
  record: unknown;
  record_hash: Buffer;
  signature: Buffer;
  board_seq: string;
  applied_at: Date;
}

const RECORD_COLUMNS = 'seq, record, record_hash, signature, board_seq, applied_at';

function toSafeInt(value: string | number, what: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error(`${what} ${String(value)} is not a safe integer`);
  return n;
}

// Rows were validated on the way in; parsing again turns a corrupted row into a loud error instead
// of a wrong answer.
function toStoredRecord(row: RecordDbRow): StoredElectionRecord {
  const signed = SignedElectionRecordSchema.parse({
    record: row.record,
    signature: bytesToB64u(Uint8Array.from(row.signature)),
  });
  return {
    seq: row.seq,
    signed,
    recordHash: bytesToB64u(Uint8Array.from(row.record_hash)),
    boardSeq: toSafeInt(row.board_seq, 'board seq'),
    appliedAt: row.applied_at,
  };
}

/** The current state, the stored manifest and the last applied record; null if unknown here. */
export async function readElectionHead(
  q: Queryable,
  electionId: string,
): Promise<ElectionHead | null> {
  const { rows } = await q.query<{ state: string; updated_at: Date }>(
    'SELECT state, updated_at FROM election_state WHERE election_id = $1',
    [electionId],
  );
  const row = rows[0];
  if (row === undefined) return null;
  const manifests = await q.query<{
    signed_manifest: unknown;
    manifest_hash: Buffer;
    board_seq: string;
  }>(
    'SELECT signed_manifest, manifest_hash, board_seq FROM election_manifests WHERE election_id = $1',
    [electionId],
  );
  const m = manifests.rows[0];
  const records = await q.query<RecordDbRow>(
    `SELECT ${RECORD_COLUMNS} FROM election_records WHERE election_id = $1 ORDER BY seq DESC LIMIT 1`,
    [electionId],
  );
  const last = records.rows[0];
  const state = ElectionStateSchema.parse(row.state);
  const lastRecord = last === undefined ? null : toStoredRecord(last);
  // election_state.state is only a mutable cache of the append-only, federal-signed chain. If the
  // two disagree (a bug, or a direct write with the app role's UPDATE grant), nothing may act on
  // either: federal would sign the next step from the wrong state, a follower would skip or
  // report a state no record supports. Fail loudly instead (a 500 / an 'apply failed' log).
  if (lastRecord !== null && lastRecord.signed.record.to !== state) {
    throw new Error(
      `election ${electionId}: election_state says ${state} but its last record (${lastRecord.seq}) moves to ${lastRecord.signed.record.to}`,
    );
  }
  return {
    electionId,
    state,
    updatedAt: row.updated_at,
    manifest:
      m === undefined
        ? null
        : {
            signed: SignedManifestSchema.parse(m.signed_manifest),
            manifestHash: bytesToB64u(Uint8Array.from(m.manifest_hash)),
            boardSeq: toSafeInt(m.board_seq, 'board seq'),
          },
    last: lastRecord,
  };
}

/**
 * Every election with at least one applied record whose last record is not the final lifecycle
 * state, ascending id. The follow loop fetches these from federal even when federal's bounded list
 * no longer shows them, so an older election never silently stops propagating.
 */
export async function listUnfinishedElectionIds(q: Queryable): Promise<string[]> {
  const { rows } = await q.query<{ election_id: string; to_state: string }>(
    `SELECT DISTINCT ON (election_id) election_id, to_state
     FROM election_records
     ORDER BY election_id, seq DESC`,
  );
  return rows
    .filter((r) => nextElectionState(ElectionStateSchema.parse(r.to_state)) !== null)
    .map((r) => r.election_id)
    .sort();
}

/** Every applied record of one election, ascending seq. */
export async function listElectionRecords(
  q: Queryable,
  electionId: string,
): Promise<StoredElectionRecord[]> {
  const { rows } = await q.query<RecordDbRow>(
    `SELECT ${RECORD_COLUMNS} FROM election_records WHERE election_id = $1 ORDER BY seq`,
    [electionId],
  );
  return rows.map(toStoredRecord);
}

/**
 * Board 'state_change' (body { electionId, from, to, at, federal: signed }) -> election_state
 * upsert -> election_records insert. Runs in the caller's transaction, which must hold
 * ELECTION_LOCK_KEY and must already have verified `signed` (signature, sequence, chain).
 */
export async function applyElectionRecord(
  client: PoolClient,
  board: BoardStore,
  input: { signed: SignedElectionRecord; recordHash: string; appliedAt: Date },
): Promise<{ boardSeq: number }> {
  const { signed, recordHash, appliedAt } = input;
  const r = signed.record;
  if (electionRecordHash(r) !== recordHash) {
    throw new Error(`record hash for ${r.electionId}/${r.seq} does not match the record`);
  }
  const entry = await board.append(client, 'state_change', {
    electionId: r.electionId,
    from: r.from,
    to: r.to,
    at: r.at,
    federal: signed,
  });
  // Never touches `manifest`: storeElectionManifest owns it.
  await client.query(
    `INSERT INTO election_state (election_id, state, updated_at) VALUES ($1, $2, $3)
     ON CONFLICT (election_id) DO UPDATE SET state = EXCLUDED.state, updated_at = EXCLUDED.updated_at`,
    [r.electionId, r.to, appliedAt],
  );
  await client.query(
    `INSERT INTO election_records
       (election_id, seq, from_state, to_state, record, record_hash, signature, board_seq, applied_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)`,
    [
      r.electionId,
      r.seq,
      r.from,
      r.to,
      JSON.stringify(r),
      Buffer.from(b64uToBytes(recordHash, 32)),
      Buffer.from(b64uToBytes(signed.signature, 64)),
      entry.seq,
      appliedAt,
    ],
  );
  return { boardSeq: entry.seq };
}

/**
 * Board 'manifest' (body = signed) -> election_manifests insert -> election_state.manifest =
 * signed. Runs in the caller's transaction (holding ELECTION_LOCK_KEY); the election_state row must
 * exist (record 1 applied) and `signed` must already be verified.
 */
export async function storeElectionManifest(
  client: PoolClient,
  board: BoardStore,
  input: { signed: SignedManifest; manifestHash: string; storedAt: Date },
): Promise<{ boardSeq: number }> {
  const { signed, manifestHash, storedAt } = input;
  const electionId = signed.manifest.electionId;
  if (computeManifestHash(signed.manifest) !== manifestHash) {
    throw new Error(`manifest hash for ${electionId} does not match the manifest`);
  }
  const entry = await board.append(client, 'manifest', signed);
  const json = JSON.stringify(signed);
  await client.query(
    `INSERT INTO election_manifests (election_id, signed_manifest, manifest_hash, board_seq, stored_at)
     VALUES ($1, $2::jsonb, $3, $4, $5)`,
    [electionId, json, Buffer.from(b64uToBytes(manifestHash, 32)), entry.seq, storedAt],
  );
  const updated = await client.query(
    'UPDATE election_state SET manifest = $2::jsonb, updated_at = $3 WHERE election_id = $1',
    [electionId, json, storedAt],
  );
  if (updated.rowCount !== 1) {
    throw new Error(`no election_state row for ${electionId}; apply record 1 first`);
  }
  return { boardSeq: entry.seq };
}
