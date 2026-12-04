import { b64uToBytes } from './base64url.js';
import { bytesToHex, concatBytes, equalBytes, lp, lpUtf8, u64be } from './bytes.js';
import { signTagged, SIG_TAGS, verifyTagged } from './ed25519.js';
import { JcsError } from './errors.js';
import { sha256 } from './hash.js';
import { canonicalizeToBytes } from './jcs.js';

// DESIGN 13.2. Same order and values as BOARD_ENTRY_TYPES in @vs/shared (a test asserts it).
export const BOARD_ENTRY_TYPES = [
  'manifest',
  'state_change',
  'roster_entry',
  'credential_enroll',
  'credential_revoke',
  'ballot_cast',
  'ballot_spoiled',
  'alert',
  'decryption_share',
  'result',
  'alias_links_deleted',
  'demo_year',
  'count_basis',
] as const;
export type BoardEntryType = (typeof BOARD_ENTRY_TYPES)[number];

const ENTRY_TYPE_SET: ReadonlySet<string> = new Set(BOARD_ENTRY_TYPES);

export function isBoardEntryType(x: string): x is BoardEntryType {
  return ENTRY_TYPE_SET.has(x);
}

export const GENESIS_HASH: Uint8Array = new Uint8Array(32);

export interface ChainCursor {
  seq: number;
  hash: Uint8Array;
}

export const GENESIS_CURSOR: ChainCursor = { seq: 0, hash: GENESIS_HASH };

export interface EntryHashInput {
  prevHash: Uint8Array;
  seq: number;
  entryType: BoardEntryType;
  body: unknown;
}

const BOARD_DOMAIN = 'vs/board/v1';

export function entryHashPreimage(input: EntryHashInput): Uint8Array {
  if (input.prevHash.length !== 32) throw new RangeError('prevHash must be 32 bytes');
  if (!Number.isSafeInteger(input.seq) || input.seq < 1) {
    throw new RangeError('seq must be a safe integer >= 1');
  }
  return concatBytes(
    lpUtf8(BOARD_DOMAIN),
    input.prevHash,
    u64be(input.seq),
    lpUtf8(input.entryType),
    lp(canonicalizeToBytes(input.body)),
  );
}

export function computeEntryHash(input: EntryHashInput): Uint8Array {
  return sha256(entryHashPreimage(input));
}

export function signEntryHash(entryHash: Uint8Array, secretKey: Uint8Array): Uint8Array {
  return signTagged(SIG_TAGS.boardEntry, entryHash, secretKey);
}

export function verifyEntrySignature(
  entryHash: Uint8Array,
  sig: Uint8Array,
  publicKey: Uint8Array,
): boolean {
  return verifyTagged(SIG_TAGS.boardEntry, entryHash, sig, publicKey);
}

export interface ChainEntry {
  seq: number;
  prevHash: Uint8Array;
  entryType: string;
  body: unknown;
  entryHash: Uint8Array;
  sig: Uint8Array;
}

export type ChainProblemKind =
  | 'seq_gap'
  | 'prev_hash_mismatch'
  | 'unknown_entry_type'
  | 'non_canonical_body'
  | 'entry_hash_mismatch'
  | 'bad_signature'
  | 'head_mismatch';

export interface ChainProblem {
  seq: number;
  kind: ChainProblemKind;
  detail: string;
}

export type ChainSegmentResult =
  { ok: true; cursor: ChainCursor } | { ok: false; problem: ChainProblem };

// Verifies entries that continue from `start`; stops at the first problem so the reported seq is
// where the chain first breaks.
export function verifyChainSegment(
  entries: readonly ChainEntry[],
  publicKey: Uint8Array,
  start: ChainCursor,
): ChainSegmentResult {
  let cursor = start;
  for (const entry of entries) {
    const fail = (kind: ChainProblemKind, detail: string): ChainSegmentResult => ({
      ok: false,
      problem: { seq: entry.seq, kind, detail },
    });
    if (entry.seq !== cursor.seq + 1) {
      return fail('seq_gap', `expected seq ${cursor.seq + 1}, got ${entry.seq}`);
    }
    if (!equalBytes(entry.prevHash, cursor.hash)) {
      return fail(
        'prev_hash_mismatch',
        `prev_hash ${bytesToHex(entry.prevHash)} does not equal ${bytesToHex(cursor.hash)}`,
      );
    }
    if (!isBoardEntryType(entry.entryType)) {
      return fail('unknown_entry_type', `unknown entry type ${JSON.stringify(entry.entryType)}`);
    }
    let hash: Uint8Array;
    try {
      hash = computeEntryHash({
        prevHash: entry.prevHash,
        seq: entry.seq,
        entryType: entry.entryType,
        body: entry.body,
      });
    } catch (error) {
      if (error instanceof JcsError) return fail('non_canonical_body', error.message);
      throw error;
    }
    if (!equalBytes(hash, entry.entryHash)) {
      return fail(
        'entry_hash_mismatch',
        `stored ${bytesToHex(entry.entryHash)}, recomputed ${bytesToHex(hash)}`,
      );
    }
    if (!verifyEntrySignature(entry.entryHash, entry.sig, publicKey)) {
      return fail('bad_signature', 'signature does not verify with the tier public key');
    }
    cursor = { seq: entry.seq, hash: entry.entryHash };
  }
  return { ok: true, cursor };
}

/**
 * One board entry as served (b64u fields): recomputes entryHash from (prevHash, seq, entryType,
 * body) and verifies sig under the tier key (b64u 32 bytes). False for an unknown entry type, bad
 * encoding, a non-canonical body. Never throws.
 */
export function verifyBoardEntry(
  entry: {
    seq: number;
    prevHash: string;
    entryType: string;
    body: unknown;
    entryHash: string;
    sig: string;
  },
  publicKey: string,
): boolean {
  try {
    if (!isBoardEntryType(entry.entryType)) return false;
    const prevHash = b64uToBytes(entry.prevHash, 32);
    const entryHash = b64uToBytes(entry.entryHash, 32);
    const sig = b64uToBytes(entry.sig, 64);
    const key = b64uToBytes(publicKey, 32);
    const hash = computeEntryHash({
      prevHash,
      seq: entry.seq,
      entryType: entry.entryType,
      body: entry.body,
    });
    if (!equalBytes(hash, entryHash)) return false;
    return verifyEntrySignature(entryHash, sig, key);
  } catch {
    return false;
  }
}
