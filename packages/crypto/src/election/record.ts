// Federal's signed lifecycle records (DESIGN 7, 9): record n moves an election into the n-th state
// of the linear lifecycle and carries the hash of record n - 1, so the records of one election form
// a hash chain signed under 'vs/sig/election-state/v1'. Followers and the browser accept a record
// only as the valid next link after the head they hold. Browser-safe: no Node APIs.
import {
  ElectionRecordSchema,
  nextElectionState,
  SignedElectionRecordSchema,
  stateRequiresManifest,
  type ElectionRecord,
  type ElectionState,
  type SignedElectionRecord,
} from '@vs/shared';
import {
  b64uToBytes,
  bytesToB64u,
  canonicalizeToBytes,
  SIG_TAGS,
  verifyTagged,
} from '../ledger/index.js';
import { electionRecordHash } from './hashes.js';
import type { TaggedSigner } from './signer.js';

export interface RecordChainHead {
  seq: number;
  state: ElectionState;
  recordHash: string;
}

export interface VerifiedElectionRecord {
  signed: SignedElectionRecord;
  record: ElectionRecord;
  recordHash: string;
}

/**
 * The next record after `prev` (null: record 1, DRAFT). Throws RangeError if `prev` is the last
 * state, belongs to another election, or the manifest hash is missing where required (to >= OPEN)
 * or present where it must be null. Validates with ElectionRecordSchema.parse.
 */
export function buildElectionRecord(input: {
  electionId: string;
  prev: ElectionRecord | null;
  at: string;
  manifestHash: string | null;
}): ElectionRecord {
  const { electionId, prev, at, manifestHash } = input;
  if (prev !== null && prev.electionId !== electionId) {
    throw new RangeError(
      `previous record belongs to election ${prev.electionId}, not ${electionId}`,
    );
  }
  const from = prev === null ? null : prev.to;
  const to = nextElectionState(from);
  if (to === null) throw new RangeError(`no lifecycle state follows ${String(from)}`);
  if (stateRequiresManifest(to) && manifestHash === null) {
    throw new RangeError(`a record moving to ${to} needs the manifest hash`);
  }
  if (!stateRequiresManifest(to) && manifestHash !== null) {
    throw new RangeError(`a record moving to ${to} must not carry a manifest hash`);
  }
  return ElectionRecordSchema.parse({
    version: 1,
    electionId,
    seq: prev === null ? 1 : prev.seq + 1,
    from,
    to,
    at,
    manifestHash,
    prevRecordHash: prev === null ? null : electionRecordHash(prev),
  });
}

/** { record, signature: b64u(signer.sign(SIG_TAGS.electionState, canonicalizeToBytes(record))) } */
export function signElectionRecord(
  record: ElectionRecord,
  signer: TaggedSigner,
): SignedElectionRecord {
  return {
    record,
    signature: bytesToB64u(signer.sign(SIG_TAGS.electionState, canonicalizeToBytes(record))),
  };
}

export type RecordSignatureCheck =
  | ({ ok: true } & VerifiedElectionRecord)
  | { ok: false; reason: 'malformed' | 'bad_signature'; detail: string };

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Shape + signature only (the browser checks another tier's lastRecord with it). Never throws. */
export function verifyElectionRecordSignature(
  signed: unknown,
  federalPublicKey: string,
): RecordSignatureCheck {
  try {
    const parsed = SignedElectionRecordSchema.safeParse(signed);
    if (!parsed.success) {
      return {
        ok: false,
        reason: 'malformed',
        detail: parsed.error.issues
          .map(
            (i) => `${i.path.length > 0 ? i.path.map(String).join('.') : '(root)'}: ${i.message}`,
          )
          .join('; '),
      };
    }
    const value = parsed.data;
    let ok: boolean;
    try {
      ok = verifyTagged(
        SIG_TAGS.electionState,
        canonicalizeToBytes(value.record),
        b64uToBytes(value.signature, 64),
        b64uToBytes(federalPublicKey, 32),
      );
    } catch {
      ok = false;
    }
    if (!ok) {
      return {
        ok: false,
        reason: 'bad_signature',
        detail: `record ${value.record.seq} does not verify under the pinned federal key`,
      };
    }
    return {
      ok: true,
      signed: value,
      record: value.record,
      recordHash: electionRecordHash(value.record),
    };
  } catch (error) {
    return { ok: false, reason: 'malformed', detail: describe(error) };
  }
}

export type RecordRejectReason =
  | 'malformed'
  | 'bad_signature'
  | 'wrong_election'
  | 'replay'
  | 'gap'
  | 'broken_chain'
  | 'bad_transition'
  | 'manifest_mismatch';

export type RecordCheck =
  | ({ ok: true } & VerifiedElectionRecord)
  | { ok: false; reason: RecordRejectReason; detail: string };

/** Is `signed` the valid next record after `head`? Never throws. */
export function verifyNextElectionRecord(
  signed: unknown,
  input: {
    federalPublicKey: string;
    electionId: string;
    head: RecordChainHead | null; // null: nothing applied yet
    manifestHash: string | null; // the verified manifest's hash the verifier holds, if any
  },
): RecordCheck {
  try {
    const sig = verifyElectionRecordSignature(signed, input.federalPublicKey);
    if (!sig.ok) return sig;
    const { record } = sig;
    if (record.electionId !== input.electionId) {
      return {
        ok: false,
        reason: 'wrong_election',
        detail: `record is for election ${record.electionId}, expected ${input.electionId}`,
      };
    }
    const expected = (input.head?.seq ?? 0) + 1;
    if (record.seq < expected) {
      return {
        ok: false,
        reason: 'replay',
        detail: `record ${record.seq} is already applied (next is ${expected})`,
      };
    }
    if (record.seq > expected) {
      return {
        ok: false,
        reason: 'gap',
        detail: `record ${record.seq} skips ahead (next is ${expected})`,
      };
    }
    if (record.prevRecordHash !== (input.head?.recordHash ?? null)) {
      return {
        ok: false,
        reason: 'broken_chain',
        detail: `record ${record.seq} does not link to the previous record`,
      };
    }
    if (
      record.from !== (input.head?.state ?? null) ||
      record.to !== nextElectionState(record.from)
    ) {
      return {
        ok: false,
        reason: 'bad_transition',
        detail: `record ${record.seq} moves ${String(record.from)} -> ${record.to}, which is not the next lifecycle step from ${String(input.head?.state ?? null)}`,
      };
    }
    if (stateRequiresManifest(record.to)) {
      if (
        record.manifestHash === null ||
        input.manifestHash === null ||
        record.manifestHash !== input.manifestHash
      ) {
        return {
          ok: false,
          reason: 'manifest_mismatch',
          detail: `record ${record.seq} (${record.to}) is not bound to the verified manifest`,
        };
      }
    } else if (record.manifestHash !== null) {
      return {
        ok: false,
        reason: 'manifest_mismatch',
        detail: `record ${record.seq} (${record.to}) must not carry a manifest hash`,
      };
    }
    return sig;
  } catch (error) {
    return { ok: false, reason: 'malformed', detail: describe(error) };
  }
}

export type RecordChainCheck =
  | { ok: true; verified: VerifiedElectionRecord[]; head: RecordChainHead | null }
  | {
      ok: false;
      index: number; // position in `records` of the first refused record
      reason: RecordRejectReason;
      detail: string;
      verified: VerifiedElectionRecord[]; // the valid prefix
      head: RecordChainHead | null; // head after the valid prefix
    };

/** verifyNextElectionRecord over `records` in the given order, starting at `head`. Never throws. */
export function verifyElectionRecordChain(
  records: readonly unknown[],
  input: {
    federalPublicKey: string;
    electionId: string;
    head?: RecordChainHead | null;
    manifestHash: string | null;
  },
): RecordChainCheck {
  let head: RecordChainHead | null = input.head ?? null;
  const verified: VerifiedElectionRecord[] = [];
  try {
    if (!Array.isArray(records)) {
      return {
        ok: false,
        index: 0,
        reason: 'malformed',
        detail: 'records is not an array',
        verified,
        head,
      };
    }
    for (let index = 0; index < records.length; index++) {
      const check = verifyNextElectionRecord(records[index], {
        federalPublicKey: input.federalPublicKey,
        electionId: input.electionId,
        head,
        manifestHash: input.manifestHash,
      });
      if (!check.ok) {
        return { ok: false, index, reason: check.reason, detail: check.detail, verified, head };
      }
      verified.push({ signed: check.signed, record: check.record, recordHash: check.recordHash });
      head = { seq: check.record.seq, state: check.record.to, recordHash: check.recordHash };
    }
    return { ok: true, verified, head };
  } catch (error) {
    return {
      ok: false,
      index: verified.length,
      reason: 'malformed',
      detail: describe(error),
      verified,
      head,
    };
  }
}
