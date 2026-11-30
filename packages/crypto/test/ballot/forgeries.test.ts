// Forgeries that correct code must REJECT. Each one would verify if a specific guard were removed
// (a transcript field, a verification equation, an id comparison or an identity-key check), so the
// suite fails if any of those guards is lost.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ristretto255 } from '@noble/curves/ed25519.js';
import {
  combineJointKey,
  computeDecryptionShare,
  encodePoint,
  encodeScalar,
  encryptExp,
  fiatShamirChallenge,
  generateTrusteeKey,
  IDENTITY_POINT,
  mul,
  mulBase,
  randomScalar,
  scalarAdd,
  scalarMul,
  scalarSub,
  verifyDecryptionShare,
  verifyDecryptionShareProof,
  verifyZeroOne,
  type CiphertextJson,
} from '../../src/ballot/index.js';

const Fn = ristretto255.Point.Fn;
const ELECTION = 'demo-2026';
const K = mulBase(randomScalar()); // the forger never uses this discrete log
const CTX = { electionId: ELECTION, jointKey: K };
const SEL = {
  countyId: 'pine',
  alias: 'AAECAwQFBgcICQoLDA0ODw',
  contestId: 'president',
  optionId: 'rivers',
};
const SHARE_BIND = {
  trusteeId: 'pine',
  countyId: 'pine',
  contestId: 'president',
  optionId: 'rivers',
};

describe('forged proofs are rejected', () => {
  test('0-or-1 proof whose ciphertext is chosen after the challenge (weak Fiat–Shamir)', () => {
    // If α, β were left out of the vs/01 transcript, this proves a random μ ∉ {0, 1}.
    for (let attempt = 0; attempt < 64; attempt++) {
      const [a0, a1, g0, g1] = [randomScalar(), randomScalar(), randomScalar(), randomScalar()];
      const A0 = mulBase(a0);
      const B0 = mul(K, a0).add(mulBase(g0));
      const A1 = mulBase(a1);
      const B1 = mul(K, a1).add(mulBase(g1));
      const c = fiatShamirChallenge({
        tag: 'vs/01/v1',
        electionId: ELECTION,
        jointKey: K,
        context: [SEL.countyId, SEL.alias, SEL.contestId, SEL.optionId],
        statement: [],
        commitments: [A0, B0, A1, B1],
      });
      // Solve c0² + c0(g0 + g1 − c) − g0·c = 0 so that μ = −g0/c0 works for both branches.
      const bq = Fn.sub(Fn.add(g0, g1), c);
      const disc = Fn.add(Fn.mul(bq, bq), Fn.mul(4n, Fn.mul(g0, c)));
      let root: bigint;
      try {
        root = Fn.sqrt(disc);
      } catch {
        continue; // not a square; about half of all attempts
      }
      const c0 = Fn.div(Fn.sub(root, bq), 2n);
      const c1 = scalarSub(c, c0);
      if (c0 === 0n || c1 === 0n) continue;
      const mu = Fn.neg(Fn.div(g0, c0));
      assert.ok(mu !== 0n && mu !== 1n);
      const rho = randomScalar();
      const ct = { alpha: mulBase(rho), beta: mulBase(mu).add(mul(K, rho)) };
      const proof = {
        a0: encodePoint(A0),
        b0: encodePoint(B0),
        a1: encodePoint(A1),
        b1: encodePoint(B1),
        c0: encodeScalar(c0),
        c1: encodeScalar(c1),
        z0: encodeScalar(scalarAdd(a0, scalarMul(c0, rho))),
        z1: encodeScalar(scalarAdd(a1, scalarMul(c1, rho))),
      };
      assert.equal(verifyZeroOne(CTX, SEL, ct, proof), false);
      return;
    }
    assert.fail('no quadratic residue found in 64 attempts');
  });

  test('decryption share D chosen after the challenge (D left out of the transcript)', () => {
    const s = randomScalar();
    const Ki = mulBase(s);
    const ct = encryptExp(K, 3, randomScalar());
    const w = randomScalar();
    const delta = randomScalar();
    const a = mulBase(w);
    const b = mul(ct.alpha, w).add(mulBase(delta));
    const c = fiatShamirChallenge({
      tag: 'vs/dec/v1',
      electionId: ELECTION,
      jointKey: K,
      context: ['pine', 'pine', 'president', 'rivers'],
      statement: [Ki, ct.alpha, ct.beta],
      commitments: [a, b],
    });
    const z = scalarAdd(w, scalarMul(c, s));
    const D = mul(ct.alpha, s).subtract(mulBase(Fn.div(delta, c))); // shifts the count by δ/c
    const proof = { a: encodePoint(a), b: encodePoint(b), z: encodeScalar(z) };
    assert.equal(verifyDecryptionShareProof(CTX, SHARE_BIND, ct, Ki, D, proof), false);
  });

  test('decryption share proven with an exponent x ≠ s_i (K_i equation skipped)', () => {
    const Ki = mulBase(randomScalar());
    const x = randomScalar();
    const ct = encryptExp(K, 3, randomScalar());
    const D = mul(ct.alpha, x);
    const w = randomScalar();
    const a = mulBase(w);
    const b = mul(ct.alpha, w);
    const c = fiatShamirChallenge({
      tag: 'vs/dec/v1',
      electionId: ELECTION,
      jointKey: K,
      context: ['pine', 'pine', 'president', 'rivers'],
      statement: [Ki, ct.alpha, ct.beta, D],
      commitments: [a, b],
    });
    const proof = {
      a: encodePoint(a),
      b: encodePoint(b),
      z: encodeScalar(scalarAdd(w, scalarMul(c, x))),
    };
    assert.equal(verifyDecryptionShareProof(CTX, SHARE_BIND, ct, Ki, D, proof), false);
  });
});

describe('verifyDecryptionShare guards', () => {
  const trustees = ['a', 'b'].map((id) => generateTrusteeKey(ELECTION, id));
  const jointKey = combineJointKey(
    ELECTION,
    trustees.map((t) => t.json),
  );
  // Two empty aggregates share one ciphertext, so a share for one option is a valid share for the
  // other in every respect except its ids.
  const empty: CiphertextJson = {
    alpha: encodePoint(IDENTITY_POINT),
    beta: encodePoint(IDENTITY_POINT),
  };

  test('a valid share for another option is refused under the expected ids', () => {
    const t = trustees[0]!;
    const base = { electionId: ELECTION, jointKey, ciphertext: empty };
    const share = computeDecryptionShare({
      ...base,
      trusteeId: 'a',
      secret: t.secret,
      countyId: 'pine',
      contestId: 'president',
      optionId: 'summit',
    });
    const expected = { trusteeId: 'a', countyId: 'pine', contestId: 'president' };
    // Control: the share is valid for the option it was made for.
    assert.ok(
      verifyDecryptionShare({
        ...base,
        trusteePublicKey: t.publicKey,
        share,
        expected: { ...expected, optionId: 'summit' },
      }),
    );
    assert.equal(
      verifyDecryptionShare({
        ...base,
        trusteePublicKey: t.publicKey,
        share,
        expected: { ...expected, optionId: 'rivers' },
      }),
      false,
    );
  });

  test('an identity trustee key is refused', () => {
    // With K_i = identity and α = identity, a = z·G, b = identity, D = identity satisfies both
    // equations for any z: only the identity-key guard rejects it.
    const z = randomScalar();
    const share = {
      ...SHARE_BIND,
      share: encodePoint(IDENTITY_POINT),
      proof: { a: encodePoint(mulBase(z)), b: encodePoint(IDENTITY_POINT), z: encodeScalar(z) },
    };
    assert.equal(
      verifyDecryptionShare({
        electionId: ELECTION,
        jointKey,
        trusteePublicKey: IDENTITY_POINT,
        ciphertext: empty,
        share,
        expected: SHARE_BIND,
      }),
      false,
    );
  });
});
