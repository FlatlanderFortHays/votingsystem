import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { b64uToBytes, bytesToB64u, EncodingError } from '../../src/ledger/index.js';
import {
  BASE_POINT,
  decodePoint,
  decodeScalar,
  encodePoint,
  encodeScalar,
  encryptExp,
  GROUP_ORDER,
  IDENTITY_POINT,
  mul,
  mulBase,
  proveContestSum,
  proveDecryptionShare,
  proveKeyPossession,
  proveZeroOne,
  randomScalar,
  scalarAdd,
  verifyContestSum,
  verifyDecryptionShareProof,
  verifyKeyPossession,
  verifyZeroOne,
  type Ciphertext,
  type ContestBinding,
  type ProofContext,
  type SelectionBinding,
  type ShareBinding,
  type ZeroOneProofJson,
} from '../../src/ballot/index.js';

const ELECTION = 'demo-2026';
const ALIAS = 'AAECAwQFBgcICQoLDA0ODw';
const OTHER_ALIAS = 'BBECAwQFBgcICQoLDA0ODw';

const jointSecret = randomScalar();
const K = mulBase(jointSecret);
const CTX: ProofContext = { electionId: ELECTION, jointKey: K };
const SEL: SelectionBinding = {
  countyId: 'pine',
  alias: ALIAS,
  contestId: 'sheriff-pine',
  optionId: 'bark',
};

function flipByte(s: string, index: number): string {
  const bytes = b64uToBytes(s, 32);
  bytes[index] = (bytes[index] as number) ^ 0x01;
  return bytesToB64u(bytes);
}

// A tampered field may fail to decode (EncodingError) or fail verification; both are rejections.
function rejected(check: () => boolean): boolean {
  try {
    return check() === false;
  } catch (e) {
    return e instanceof EncodingError;
  }
}

describe('Schnorr proof of key possession', () => {
  const s = randomScalar();
  const Ki = mulBase(s);
  const proof = proveKeyPossession(ELECTION, 'pine', s);

  test('valid', () => {
    assert.ok(verifyKeyPossession(ELECTION, 'pine', Ki, proof));
  });

  test('rejects other trusteeId, electionId, key, identity key', () => {
    assert.equal(verifyKeyPossession(ELECTION, 'cedar', Ki, proof), false);
    assert.equal(verifyKeyPossession('demo-2027', 'pine', Ki, proof), false);
    assert.equal(verifyKeyPossession(ELECTION, 'pine', mulBase(randomScalar()), proof), false);
  });

  test('rejects the identity key even with a proof that satisfies the equation', () => {
    // z·G = A + c·identity holds for any z when A = z·G, so only the identity guard rejects this.
    const z = randomScalar();
    const forged = { a: encodePoint(mulBase(z)), z: encodeScalar(z) };
    assert.equal(verifyKeyPossession(ELECTION, 'pine', IDENTITY_POINT, forged), false);
  });

  test('rejects tampered or malformed proofs without throwing', () => {
    for (let i = 0; i < 32; i++) {
      assert.equal(
        verifyKeyPossession(ELECTION, 'pine', Ki, { ...proof, a: flipByte(proof.a, i) }),
        false,
      );
      assert.equal(
        verifyKeyPossession(ELECTION, 'pine', Ki, { ...proof, z: flipByte(proof.z, i) }),
        false,
      );
    }
    assert.equal(verifyKeyPossession(ELECTION, 'pine', Ki, { a: 'x', z: proof.z }), false);
    assert.equal(
      verifyKeyPossession(ELECTION, 'pine', Ki, { a: proof.a, z: encodeScalar(0n) }),
      false,
    );
  });
});

describe('0-or-1 proof', () => {
  test('valid for m = 0 and m = 1', () => {
    for (const m of [0, 1] as const) {
      const r = randomScalar();
      const ct = encryptExp(K, m, r);
      const proof = proveZeroOne(CTX, SEL, ct, m, r);
      assert.ok(verifyZeroOne(CTX, SEL, ct, proof), `m = ${m}`);
    }
  });

  test('an encryption of 2 cannot be proven as 0 or 1', () => {
    const r = randomScalar();
    const ct = encryptExp(K, 2, r);
    for (const m of [0, 1] as const) {
      const proof = proveZeroOne(CTX, SEL, ct, m, r);
      assert.equal(verifyZeroOne(CTX, SEL, ct, proof), false, `as if m = ${m}`);
    }
  });

  test('flipping bit 0x01 of every byte of every field is rejected', () => {
    const r = randomScalar();
    const ct = encryptExp(K, 1, r);
    const proof = proveZeroOne(CTX, SEL, ct, 1, r);
    const alpha = encodePoint(ct.alpha);
    const beta = encodePoint(ct.beta);
    assert.ok(verifyZeroOne(CTX, SEL, ct, proof));
    const proofFields = ['a0', 'b0', 'a1', 'b1', 'c0', 'c1', 'z0', 'z1'] as const;
    let checked = 0;
    for (let i = 0; i < 32; i++) {
      for (const which of ['alpha', 'beta'] as const) {
        const ok = rejected(() => {
          const tampered: Ciphertext = {
            alpha: decodePoint(which === 'alpha' ? flipByte(alpha, i) : alpha),
            beta: decodePoint(which === 'beta' ? flipByte(beta, i) : beta),
          };
          return verifyZeroOne(CTX, SEL, tampered, proof);
        });
        assert.ok(ok, `${which} byte ${i}`);
        checked++;
      }
      for (const field of proofFields) {
        const tampered: ZeroOneProofJson = { ...proof, [field]: flipByte(proof[field], i) };
        assert.equal(verifyZeroOne(CTX, SEL, ct, tampered), false, `${field} byte ${i}`);
        checked++;
      }
    }
    assert.equal(checked, 320);
  });

  test('changing any binding, the election or the joint key fails', () => {
    const r = randomScalar();
    const ct = encryptExp(K, 0, r);
    const proof = proveZeroOne(CTX, SEL, ct, 0, r);
    assert.ok(verifyZeroOne(CTX, SEL, ct, proof));
    assert.equal(verifyZeroOne(CTX, { ...SEL, countyId: 'cedar' }, ct, proof), false);
    assert.equal(verifyZeroOne(CTX, { ...SEL, alias: OTHER_ALIAS }, ct, proof), false);
    assert.equal(verifyZeroOne(CTX, { ...SEL, contestId: 'president' }, ct, proof), false);
    assert.equal(verifyZeroOne(CTX, { ...SEL, optionId: 'skip' }, ct, proof), false);
    assert.equal(verifyZeroOne({ ...CTX, electionId: 'demo-2027' }, SEL, ct, proof), false);
    assert.equal(
      verifyZeroOne({ ...CTX, jointKey: mulBase(randomScalar()) }, SEL, ct, proof),
      false,
    );
  });

  test('z0 = 0 returns false without throwing', () => {
    const r = randomScalar();
    const ct = encryptExp(K, 1, r);
    const proof = proveZeroOne(CTX, SEL, ct, 1, r);
    const zero = encodeScalar(0n);
    assert.equal(verifyZeroOne(CTX, SEL, ct, { ...proof, z0: zero }), false);
    assert.equal(verifyZeroOne(CTX, SEL, ct, { ...proof, c0: zero, c1: zero }), false);
  });

  test('non-canonical scalars and garbage are rejected without throwing', () => {
    const r = randomScalar();
    const ct = encryptExp(K, 1, r);
    const proof = proveZeroOne(CTX, SEL, ct, 1, r);
    // z0 + l is the same residue but a second spelling: rejected, never reduced.
    // Every scalar below 2^256 - l has such a second spelling.
    let value = decodeScalar(proof.z0) + GROUP_ORDER;
    if (value < 1n << 256n) {
      const plusL = new Uint8Array(32);
      for (let i = 0; i < 32; i++) {
        plusL[i] = Number(value & 0xffn);
        value >>= 8n;
      }
      assert.equal(verifyZeroOne(CTX, SEL, ct, { ...proof, z0: bytesToB64u(plusL) }), false);
    }
    assert.equal(verifyZeroOne(CTX, SEL, ct, { ...proof, a0: 'not base64!' }), false);
    assert.equal(verifyZeroOne(CTX, SEL, ct, { ...proof, a0: proof.a0 + 'A' }), false);
  });
});

describe('contest sum proof', () => {
  function encryptContest(ms: readonly number[]): { cts: Ciphertext[]; rSum: bigint } {
    const cts: Ciphertext[] = [];
    let rSum = 0n;
    for (const m of ms) {
      const r = randomScalar();
      cts.push(encryptExp(K, m, r));
      rSum = scalarAdd(rSum, r);
    }
    return { cts, rSum };
  }
  const bind = (limit: number): ContestBinding => ({
    countyId: 'pine',
    alias: ALIAS,
    contestId: 'sheriff-pine',
    limit,
  });

  test('valid for L = 1 and L = 2', () => {
    const one = encryptContest([0, 1, 0, 0]);
    assert.ok(
      verifyContestSum(CTX, bind(1), one.cts, proveContestSum(CTX, bind(1), one.cts, one.rSum)),
    );
    const two = encryptContest([1, 0, 1, 0]);
    assert.ok(
      verifyContestSum(CTX, bind(2), two.cts, proveContestSum(CTX, bind(2), two.cts, two.rSum)),
    );
  });

  test('two selections in an L = 1 contest fail', () => {
    const { cts, rSum } = encryptContest([1, 1, 0, 0]);
    assert.equal(
      verifyContestSum(CTX, bind(1), cts, proveContestSum(CTX, bind(1), cts, rSum)),
      false,
    );
  });

  test('zero selections fail', () => {
    const { cts, rSum } = encryptContest([0, 0, 0, 0]);
    assert.equal(
      verifyContestSum(CTX, bind(1), cts, proveContestSum(CTX, bind(1), cts, rSum)),
      false,
    );
  });

  test('a proof for L = 1 does not verify as L = 2, other alias or other county', () => {
    const { cts, rSum } = encryptContest([0, 0, 1]);
    const proof = proveContestSum(CTX, bind(1), cts, rSum);
    assert.equal(verifyContestSum(CTX, bind(2), cts, proof), false);
    assert.equal(verifyContestSum(CTX, { ...bind(1), alias: OTHER_ALIAS }, cts, proof), false);
    assert.equal(verifyContestSum(CTX, { ...bind(1), countyId: 'cedar' }, cts, proof), false);
    assert.equal(verifyContestSum(CTX, bind(1), [...cts].reverse().slice(1), proof), false);
  });

  test('flipping each byte of a, b, z fails', () => {
    const { cts, rSum } = encryptContest([0, 1, 0]);
    const proof = proveContestSum(CTX, bind(1), cts, rSum);
    for (let i = 0; i < 32; i++) {
      for (const field of ['a', 'b', 'z'] as const) {
        const tampered = { ...proof, [field]: flipByte(proof[field], i) };
        assert.equal(verifyContestSum(CTX, bind(1), cts, tampered), false, `${field} byte ${i}`);
      }
    }
  });
});

describe('decryption share proof', () => {
  const sA = randomScalar();
  const sB = randomScalar();
  const KA = mulBase(sA);
  const KB = mulBase(sB);
  const ct = encryptExp(K, 3, randomScalar());
  const other = encryptExp(K, 3, randomScalar());
  const bind: ShareBinding = {
    trusteeId: 'aurora',
    countyId: 'pine',
    contestId: 'president',
    optionId: 'rivers',
  };
  const share = mul(ct.alpha, sA);
  const proof = proveDecryptionShare(CTX, bind, ct, sA, share);

  test('valid', () => {
    assert.ok(verifyDecryptionShareProof(CTX, bind, ct, KA, share, proof));
  });

  test('false share D + G fails', () => {
    assert.equal(
      verifyDecryptionShareProof(CTX, bind, ct, KA, share.add(BASE_POINT), proof),
      false,
    );
    const forged = share.add(BASE_POINT);
    const forgedProof = proveDecryptionShare(CTX, bind, ct, sA, forged);
    assert.equal(verifyDecryptionShareProof(CTX, bind, ct, KA, forged, forgedProof), false);
  });

  test("trustee A's proof with trustee B's key fails", () => {
    assert.equal(verifyDecryptionShareProof(CTX, bind, ct, KB, share, proof), false);
    assert.equal(
      verifyDecryptionShareProof(CTX, { ...bind, trusteeId: 'borealis' }, ct, KA, share, proof),
      false,
    );
  });

  test('a share for another ciphertext fails', () => {
    assert.equal(verifyDecryptionShareProof(CTX, bind, other, KA, share, proof), false);
    const otherShare = mul(other.alpha, sA);
    assert.equal(verifyDecryptionShareProof(CTX, bind, ct, KA, otherShare, proof), false);
  });

  test('other bindings fail', () => {
    assert.equal(
      verifyDecryptionShareProof(CTX, { ...bind, optionId: 'summit' }, ct, KA, share, proof),
      false,
    );
    assert.equal(
      verifyDecryptionShareProof(CTX, { ...bind, countyId: 'cedar' }, ct, KA, share, proof),
      false,
    );
    assert.equal(
      verifyDecryptionShareProof({ ...CTX, electionId: 'demo-2027' }, bind, ct, KA, share, proof),
      false,
    );
  });

  test('works on the empty aggregate (identity ciphertext)', () => {
    const empty: Ciphertext = { alpha: IDENTITY_POINT, beta: IDENTITY_POINT };
    const d = mul(empty.alpha, sA);
    assert.ok(d.is0());
    const p = proveDecryptionShare(CTX, bind, empty, sA, d);
    assert.ok(verifyDecryptionShareProof(CTX, bind, empty, KA, d, p));
  });

  test('flipping each byte of a, b, z fails', () => {
    for (let i = 0; i < 32; i++) {
      for (const field of ['a', 'b', 'z'] as const) {
        const tampered = { ...proof, [field]: flipByte(proof[field], i) };
        assert.equal(verifyDecryptionShareProof(CTX, bind, ct, KA, share, tampered), false);
      }
    }
  });
});
