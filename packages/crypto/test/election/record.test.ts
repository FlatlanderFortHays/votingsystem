// @vs/crypto/election lifecycle records (Phase 3 spec 4.6, 16.1): build the chain DRAFT..CERTIFIED,
// sign and verify, every RecordRejectReason (forged, replayed, regressed or reordered lifecycle
// steps: THREAT_MODEL A4 / A1), the valid-prefix rule of a chain, and tag separation.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { ELECTION_STATE_ORDER, type ElectionRecord, type SignedElectionRecord } from '@vs/shared';
import {
  buildElectionRecord,
  ELECTION_HASH_TAGS,
  electionRecordHash,
  signElectionRecord,
  signerFromSecretKey,
  verifyElectionRecordChain,
  verifyElectionRecordSignature,
  verifyNextElectionRecord,
  type RecordChainHead,
  type RecordRejectReason,
} from '../../src/election/index.js';
import {
  bytesToB64u,
  canonicalize,
  canonicalizeToBytes,
  ed25519Keygen,
  SIG_TAGS,
} from '../../src/ledger/index.js';

const ELECTION = 'e2e-phase3';
const MANIFEST_HASH = bytesToB64u(new Uint8Array(32).fill(7));
const at = (i: number): string => new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString();

const fedKeys = ed25519Keygen();
const FEDERAL_KEY = bytesToB64u(fedKeys.publicKey);
const federal = signerFromSecretKey(fedKeys.secretKey);
const rogue = signerFromSecretKey(ed25519Keygen().secretKey);

/** The whole lifecycle, DRAFT..CERTIFIED, signed by federal. */
function chain(): { records: ElectionRecord[]; signed: SignedElectionRecord[] } {
  const records: ElectionRecord[] = [];
  let prev: ElectionRecord | null = null;
  for (let i = 0; i < ELECTION_STATE_ORDER.length; i++) {
    const to = ELECTION_STATE_ORDER[i]!;
    const needs = to !== 'DRAFT' && to !== 'KEY_CEREMONY';
    prev = buildElectionRecord({
      electionId: ELECTION,
      prev,
      at: at(i),
      manifestHash: needs ? MANIFEST_HASH : null,
    });
    records.push(prev);
  }
  return { records, signed: records.map((r) => signElectionRecord(r, federal)) };
}

const { records, signed } = chain();
const headAfter = (n: number): RecordChainHead | null =>
  n === 0
    ? null
    : {
        seq: n,
        state: records[n - 1]!.to,
        recordHash: electionRecordHash(records[n - 1]!),
      };

const verifyAt = (value: unknown, n: number, manifestHash: string | null = MANIFEST_HASH) =>
  verifyNextElectionRecord(value, {
    federalPublicKey: FEDERAL_KEY,
    electionId: ELECTION,
    head: headAfter(n),
    manifestHash,
  });

function expectReject(
  check: ReturnType<typeof verifyNextElectionRecord>,
  reason: RecordRejectReason,
): void {
  assert.equal(check.ok, false, `expected ${reason}`);
  if (!check.ok) assert.equal(check.reason, reason, check.detail);
}

describe('buildElectionRecord', () => {
  it('builds the linear chain DRAFT..CERTIFIED', () => {
    assert.deepEqual(
      records.map((r) => [r.seq, r.from, r.to]),
      [
        [1, null, 'DRAFT'],
        [2, 'DRAFT', 'KEY_CEREMONY'],
        [3, 'KEY_CEREMONY', 'OPEN'],
        [4, 'OPEN', 'CLOSED'],
        [5, 'CLOSED', 'TALLYING'],
        [6, 'TALLYING', 'CERTIFIED'],
      ],
    );
    assert.equal(records[0]!.prevRecordHash, null);
    for (let i = 1; i < records.length; i++) {
      assert.equal(records[i]!.prevRecordHash, electionRecordHash(records[i - 1]!));
    }
    assert.equal(records[1]!.manifestHash, null);
    assert.equal(records[2]!.manifestHash, MANIFEST_HASH);
  });

  it('throws RangeError after CERTIFIED, for another election, and for a wrong manifest hash', () => {
    const build =
      (prev: ElectionRecord | null, manifestHash: string | null, electionId = ELECTION) =>
      () =>
        buildElectionRecord({ electionId, prev, at: at(9), manifestHash });
    assert.throws(build(records[5]!, MANIFEST_HASH), RangeError);
    assert.throws(build(records[0]!, null, 'other-election'), RangeError);
    assert.throws(build(records[1]!, null), RangeError); // OPEN needs the manifest hash
    assert.throws(build(null, MANIFEST_HASH), RangeError); // DRAFT must not carry one
    assert.throws(build(records[0]!, MANIFEST_HASH), RangeError); // nor KEY_CEREMONY
  });

  it('validates the result with the schema', () => {
    assert.throws(() =>
      buildElectionRecord({
        electionId: ELECTION,
        prev: null,
        at: 'yesterday',
        manifestHash: null,
      }),
    );
  });
});

describe('sign / verify', () => {
  it('round-trips every record of the chain', () => {
    signed.forEach((s, i) => {
      const check = verifyAt(s, i);
      assert.equal(check.ok, true, check.ok ? '' : check.detail);
      if (check.ok) assert.equal(check.recordHash, electionRecordHash(records[i]!));
      assert.equal(verifyElectionRecordSignature(s, FEDERAL_KEY).ok, true);
    });
  });

  it('a signature with SIG_TAGS.manifest over the same bytes is refused (tag separation)', () => {
    const wrongTag: SignedElectionRecord = {
      record: records[0]!,
      signature: bytesToB64u(federal.sign(SIG_TAGS.manifest, canonicalizeToBytes(records[0]!))),
    };
    expectReject(verifyAt(wrongTag, 0), 'bad_signature');
  });

  it('verifyElectionRecordSignature: malformed and bad_signature, never throws', () => {
    for (const junk of [null, [], 'x', { record: {}, signature: 1 }, { ...signed[0], extra: 1 }]) {
      const check = verifyElectionRecordSignature(junk, FEDERAL_KEY);
      assert.equal(check.ok, false);
      if (!check.ok) assert.equal(check.reason, 'malformed');
    }
    const check = verifyElectionRecordSignature(signed[0], 'not-a-key');
    assert.equal(check.ok, false);
    if (!check.ok) assert.equal(check.reason, 'bad_signature');
  });
});

describe('verifyNextElectionRecord reject reasons', () => {
  it('malformed', () => {
    expectReject(verifyAt({ record: records[0] }, 0), 'malformed');
    expectReject(verifyAt(undefined, 0), 'malformed');
  });

  it('bad_signature: another key, or a field changed after signing', () => {
    expectReject(verifyAt(signElectionRecord(records[0]!, rogue), 0), 'bad_signature');
    expectReject(
      verifyAt({ ...signed[0]!, record: { ...records[0]!, at: at(30) } }, 0),
      'bad_signature',
    );
  });

  it('wrong_election', () => {
    const other = signElectionRecord(
      buildElectionRecord({
        electionId: 'other-election',
        prev: null,
        at: at(0),
        manifestHash: null,
      }),
      federal,
    );
    expectReject(verifyAt(other, 0), 'wrong_election');
  });

  it('replay: record 2 again at head 3', () => {
    expectReject(verifyAt(signed[1], 3), 'replay');
  });

  it('gap: record 4 at head 2', () => {
    expectReject(verifyAt(signed[3], 2), 'gap');
  });

  it('broken_chain: a record whose prevRecordHash is not the head', () => {
    const forked = signElectionRecord(
      { ...records[1]!, prevRecordHash: bytesToB64u(new Uint8Array(32)) },
      federal,
    );
    expectReject(verifyAt(forked, 1), 'broken_chain');
  });

  it('bad_transition: a validly signed regression OPEN -> DRAFT', () => {
    const regression = signElectionRecord(
      {
        version: 1,
        electionId: ELECTION,
        seq: 4,
        from: 'OPEN',
        to: 'DRAFT',
        at: at(40),
        manifestHash: null,
        prevRecordHash: electionRecordHash(records[2]!),
      },
      federal,
    );
    expectReject(verifyAt(regression, 3), 'bad_transition');
    // A `from` that is not the head's state.
    const wrongFrom = signElectionRecord({ ...records[3]!, from: 'KEY_CEREMONY' }, federal);
    expectReject(verifyAt(wrongFrom, 3), 'bad_transition');
  });

  it('manifest_mismatch: missing, different, unverified or unexpected manifest hash', () => {
    expectReject(verifyAt(signed[2], 2, null), 'manifest_mismatch');
    expectReject(
      verifyAt(signed[2], 2, bytesToB64u(new Uint8Array(32).fill(8))),
      'manifest_mismatch',
    );
    expectReject(
      verifyAt(signElectionRecord({ ...records[2]!, manifestHash: null }, federal), 2),
      'manifest_mismatch',
    );
    expectReject(
      verifyAt(signElectionRecord({ ...records[1]!, manifestHash: MANIFEST_HASH }, federal), 1),
      'manifest_mismatch',
    );
  });
});

describe('verifyElectionRecordChain', () => {
  const input = {
    federalPublicKey: FEDERAL_KEY,
    electionId: ELECTION,
    manifestHash: MANIFEST_HASH,
  };

  it('accepts the full chain from an empty head', () => {
    const check = verifyElectionRecordChain(signed, input);
    assert.equal(check.ok, true);
    assert.equal(check.verified.length, 6);
    assert.deepEqual(check.head, headAfter(6));
  });

  it('continues from a given head', () => {
    const check = verifyElectionRecordChain(signed.slice(3), { ...input, head: headAfter(3) });
    assert.equal(check.ok, true);
    assert.deepEqual(
      check.verified.map((v) => v.record.seq),
      [4, 5, 6],
    );
  });

  it('a valid prefix followed by a forged record keeps the prefix', () => {
    const forged = signElectionRecord(records[3]!, rogue);
    const check = verifyElectionRecordChain([...signed.slice(0, 3), forged, signed[4]], input);
    assert.equal(check.ok, false);
    if (!check.ok) {
      assert.equal(check.index, 3);
      assert.equal(check.reason, 'bad_signature');
      assert.deepEqual(
        check.verified.map((v) => v.record.seq),
        [1, 2, 3],
      );
      assert.deepEqual(check.head, headAfter(3));
    }
  });

  it('an empty list is ok and keeps the head; junk never throws', () => {
    const check = verifyElectionRecordChain([], { ...input, head: headAfter(2) });
    assert.equal(check.ok, true);
    assert.deepEqual(check.head, headAfter(2));
    const junk = verifyElectionRecordChain('nope' as never, input);
    assert.equal(junk.ok, false);
    const junk2 = verifyElectionRecordChain([null, 1, {}], input);
    assert.equal(junk2.ok, false);
    if (!junk2.ok) assert.equal(junk2.index, 0);
  });
});

describe('electionRecordHash', () => {
  it("equals SHA-256(lp('vs/election-record/v1') || JCS(record)) computed with node:crypto", () => {
    const tag = Buffer.from(ELECTION_HASH_TAGS.record, 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(tag.length);
    for (const r of records) {
      const independent = createHash('sha256')
        .update(Buffer.concat([len, tag, Buffer.from(canonicalize(r), 'utf8')]))
        .digest('base64url');
      assert.equal(electionRecordHash(r), independent);
    }
  });
});
