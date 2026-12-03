// The cast challenge (DESIGN 10.2), the spoil challenge (DESIGN 8.5) and the confirmation
// signature (DESIGN 10.3 step 8).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';
import {
  bytesToB64u,
  bytesToHex,
  CAST_CHALLENGE_TAG,
  canonicalizeToBytes,
  computeCastChallenge,
  computeSpoilChallenge,
  confirmationPayload,
  ed25519Keygen,
  SIG_TAGS,
  signTagged,
  SPOIL_CHALLENGE_TAG,
  verifyConfirmationSignature,
  type ConfirmationFields,
} from '../../src/ledger/index.js';

const ALIAS = 'AAECAwQFBgcICQoLDA0ODw';
const TC = new Uint8Array(32).fill(0x07);

function lp(s: string): Buffer {
  const bytes = Buffer.from(s, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(bytes.length);
  return Buffer.concat([len, bytes]);
}

/** Hand-built preimage with node:crypto, independent of the ledger helpers. */
function expected(electionId: string, alias: string, seq: number, tc: Uint8Array): string {
  const seqBytes = Buffer.alloc(4);
  seqBytes.writeUInt32BE(seq);
  return createHash('sha256')
    .update(Buffer.concat([lp('vs/cast/v1'), lp(electionId), lp(alias), seqBytes, Buffer.from(tc)]))
    .digest('hex');
}

describe('computeCastChallenge', () => {
  test('known answers for seq 1 and 2', () => {
    assert.equal(CAST_CHALLENGE_TAG, 'vs/cast/v1');
    for (const seq of [1, 2]) {
      const got = computeCastChallenge({ electionId: 'e1', alias: ALIAS, seq, tc: TC });
      assert.equal(got.length, 32);
      assert.equal(bytesToHex(got), expected('e1', ALIAS, seq, TC));
    }
  });

  test('every input matters', () => {
    const base = { electionId: 'e1', alias: ALIAS, seq: 1, tc: TC };
    const h = bytesToHex(computeCastChallenge(base));
    const tc2 = Uint8Array.from(TC);
    tc2[31] = 0x08;
    const variants = [
      { ...base, electionId: 'e2' },
      { ...base, alias: 'AQECAwQFBgcICQoLDA0ODw' },
      { ...base, seq: 2 },
      { ...base, tc: tc2 },
    ];
    for (const v of variants) assert.notEqual(bytesToHex(computeCastChallenge(v)), h);
  });

  test('refusals', () => {
    const base = { electionId: 'e1', alias: ALIAS, seq: 1, tc: TC };
    for (const seq of [0, 1_000_001, 1.5, -1, Number.NaN]) {
      assert.throws(() => computeCastChallenge({ ...base, seq }), RangeError, String(seq));
    }
    assert.ok(computeCastChallenge({ ...base, seq: 1_000_000 }).length === 32);
    assert.throws(() => computeCastChallenge({ ...base, tc: new Uint8Array(31) }), RangeError);
    assert.throws(() => computeCastChallenge({ ...base, tc: new Uint8Array(33) }), RangeError);
    assert.throws(() => computeCastChallenge({ ...base, electionId: 'e\uD800' }), RangeError);
    assert.throws(() => computeCastChallenge({ ...base, alias: '\uDC00' }), RangeError);
  });
});

describe('computeSpoilChallenge', () => {
  test('the exact bytes, domain-separated from the cast challenge', () => {
    assert.equal(SPOIL_CHALLENGE_TAG, 'vs/spoil/v1');
    const got = computeSpoilChallenge({ electionId: 'e1', alias: ALIAS, tc: TC });
    const want = createHash('sha256')
      .update(Buffer.concat([lp('vs/spoil/v1'), lp('e1'), lp(ALIAS), Buffer.from(TC)]))
      .digest('hex');
    assert.equal(bytesToHex(got), want);
    for (const seq of [1, 2]) {
      assert.notEqual(bytesToHex(got), expected('e1', ALIAS, seq, TC));
    }
  });

  test('every input matters; refusals', () => {
    const base = { electionId: 'e1', alias: ALIAS, tc: TC };
    const h = bytesToHex(computeSpoilChallenge(base));
    const tc2 = Uint8Array.from(TC);
    tc2[0] = 0x08;
    for (const v of [
      { ...base, electionId: 'e2' },
      { ...base, alias: 'AQECAwQFBgcICQoLDA0ODw' },
      { ...base, tc: tc2 },
    ]) {
      assert.notEqual(bytesToHex(computeSpoilChallenge(v)), h);
    }
    assert.throws(() => computeSpoilChallenge({ ...base, tc: new Uint8Array(31) }), RangeError);
    assert.throws(() => computeSpoilChallenge({ ...base, tc: new Uint8Array(33) }), RangeError);
    assert.throws(() => computeSpoilChallenge({ ...base, electionId: 'e\uD800' }), RangeError);
    assert.throws(() => computeSpoilChallenge({ ...base, alias: '\uDC00' }), RangeError);
  });
});

describe('confirmations', () => {
  const fields: ConfirmationFields = {
    tier: 'aurora',
    electionId: 'e1',
    countyId: 'pine',
    alias: ALIAS,
    seq: 2,
    tc: bytesToB64u(TC),
    boardSeq: 42,
    receivedAt: '2026-12-02T10:00:00.123Z',
  };

  test('the payload is the JCS of exactly the eight fields', () => {
    const withExtra = { ...fields, extra: 'ignored' } as ConfirmationFields;
    const payload = confirmationPayload(withExtra);
    assert.deepEqual(payload, canonicalizeToBytes({ ...fields }));
    assert.equal(
      Buffer.from(payload).toString('utf8'),
      '{"alias":"AAECAwQFBgcICQoLDA0ODw","boardSeq":42,"countyId":"pine","electionId":"e1",' +
        `"receivedAt":"2026-12-02T10:00:00.123Z","seq":2,"tc":"${bytesToB64u(TC)}","tier":"aurora"}`,
    );
  });

  test('a tagged Ed25519 signature verifies; any change, another key or another tag fails', () => {
    const key = ed25519Keygen();
    const other = ed25519Keygen();
    const sig = bytesToB64u(
      signTagged(SIG_TAGS.confirmation, confirmationPayload(fields), key.secretKey),
    );
    const pub = bytesToB64u(key.publicKey);
    assert.equal(verifyConfirmationSignature(fields, sig, pub), true);
    for (const changed of [
      { ...fields, tier: 'federal' },
      { ...fields, seq: 3 },
      { ...fields, boardSeq: 43 },
      { ...fields, alias: 'AQECAwQFBgcICQoLDA0ODw' },
      { ...fields, receivedAt: '2026-12-02T10:00:00.124Z' },
    ]) {
      assert.equal(verifyConfirmationSignature(changed, sig, pub), false);
    }
    assert.equal(verifyConfirmationSignature(fields, sig, bytesToB64u(other.publicKey)), false);
    const otherTag = Object.values(SIG_TAGS).find((t) => t !== SIG_TAGS.confirmation);
    assert.ok(otherTag !== undefined);
    const wrongTag = bytesToB64u(signTagged(otherTag, confirmationPayload(fields), key.secretKey));
    assert.equal(verifyConfirmationSignature(fields, wrongTag, pub), false);
  });

  test('never throws on malformed input', () => {
    const key = ed25519Keygen();
    const pub = bytesToB64u(key.publicKey);
    assert.equal(verifyConfirmationSignature(fields, 'not base64url!', pub), false);
    assert.equal(verifyConfirmationSignature(fields, bytesToB64u(new Uint8Array(63)), pub), false);
    assert.equal(verifyConfirmationSignature(fields, bytesToB64u(new Uint8Array(64)), 'x'), false);
    // Restored from the scaffold's original version of this test.
    const sig = bytesToB64u(
      signTagged(SIG_TAGS.confirmation, confirmationPayload(fields), key.secretKey),
    );
    assert.equal(verifyConfirmationSignature(fields, sig.slice(1), pub), false);
    assert.equal(verifyConfirmationSignature(fields, sig, 'AAAA'), false);
    assert.equal(verifyConfirmationSignature(fields, sig, ''), false);
    assert.equal(
      verifyConfirmationSignature({ ...fields, seq: 1.5 } as ConfirmationFields, sig, pub),
      false,
    );
    assert.equal(
      verifyConfirmationSignature(null as unknown as ConfirmationFields, sig, pub),
      false,
    );
    assert.equal(verifyConfirmationSignature(fields, 42 as unknown as string, pub), false);
  });
});
