import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { equalBytes } from '../../src/ledger/index.js';
import {
  addCiphertexts,
  ciphertextFromBytes,
  ciphertextFromJson,
  ciphertextToBytes,
  ciphertextToJson,
  decodePoint,
  decryptWithSecret,
  encodePoint,
  encryptExp,
  mulBase,
  randomScalar,
  subtractCiphertexts,
  sumCiphertexts,
  ZERO_CIPHERTEXT,
  type Ciphertext,
} from '../../src/ballot/index.js';

function shuffle<T>(items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

function sameBytes(a: Ciphertext, b: Ciphertext): boolean {
  const x = ciphertextToBytes(a);
  const y = ciphertextToBytes(b);
  return equalBytes(x.alpha, y.alpha) && equalBytes(x.beta, y.beta);
}

describe('exponential ElGamal', () => {
  test('vector: K = 7G, m = 1, r = 5', () => {
    const K = mulBase(7n);
    assert.equal(encodePoint(K), 'RPU1IJJuyB-9Wjh4Rb6334WpaiTs4Yc4vc-mp4IqF20');
    const ct = encryptExp(K, 1, 5n);
    assert.deepEqual(ciphertextToJson(ct), {
      alpha: '6IKxMQFrUsHTM3CAGHz3aEI-_Mu1F7tJWrgSxBYP9E4',
      beta: 'aredHXe58l48DskLb8Scu1drdsN18ePGhIrOm507-Go',
    });
  });

  test('round trip for m in {0, 1, 2, 7} with a real key', () => {
    const s = randomScalar();
    const K = mulBase(s);
    for (const m of [0, 1, 2, 7]) {
      const ct = encryptExp(K, m, randomScalar());
      assert.equal(decryptWithSecret(ct, s, 10), m);
      const json = ciphertextToJson(ct);
      assert.ok(sameBytes(ciphertextFromJson(json), ct));
      assert.ok(sameBytes(ciphertextFromBytes(ciphertextToBytes(ct)), ct));
    }
  });

  test('encryptExp rejects bad plaintexts', () => {
    const K = mulBase(3n);
    assert.throws(() => encryptExp(K, -1, 1n), RangeError);
    assert.throws(() => encryptExp(K, 1.5, 1n), RangeError);
    assert.throws(() => encryptExp(K, Number.MAX_SAFE_INTEGER + 1, 1n), RangeError);
  });

  test('add and subtract are homomorphic', () => {
    const s = randomScalar();
    const K = mulBase(s);
    const a = encryptExp(K, 3, randomScalar());
    const b = encryptExp(K, 4, randomScalar());
    const sum = addCiphertexts(a, b);
    assert.equal(decryptWithSecret(sum, s, 20), 7);
    const diff = subtractCiphertexts(sum, a);
    assert.equal(decryptWithSecret(diff, s, 20), 4);
    assert.ok(sameBytes(diff, b));
  });

  test('ZERO_CIPHERTEXT is neutral and decodes from the identity encoding', () => {
    const K = mulBase(randomScalar());
    const ct = encryptExp(K, 1, randomScalar());
    assert.ok(sameBytes(addCiphertexts(ct, ZERO_CIPHERTEXT), ct));
    assert.ok(sameBytes(addCiphertexts(ZERO_CIPHERTEXT, ct), ct));
    assert.ok(sameBytes(subtractCiphertexts(ct, ct), ZERO_CIPHERTEXT));
    assert.ok(sameBytes(sumCiphertexts([]), ZERO_CIPHERTEXT));
    const zeroJson = ciphertextToJson(ZERO_CIPHERTEXT);
    assert.deepEqual(zeroJson, { alpha: 'A'.repeat(43), beta: 'A'.repeat(43) });
    assert.ok(decodePoint(zeroJson.alpha).is0());
    assert.equal(decryptWithSecret(ZERO_CIPHERTEXT, 5n, 0), 0);
  });

  test('40 random 0/1 ciphertexts summed in 5 shuffled orders are byte-identical', () => {
    const s = randomScalar();
    const K = mulBase(s);
    const plain: number[] = [];
    const cts: Ciphertext[] = [];
    for (let i = 0; i < 40; i++) {
      const m = Math.random() < 0.5 ? 0 : 1;
      plain.push(m);
      cts.push(encryptExp(K, m, randomScalar()));
    }
    const expected = plain.reduce((a, b) => a + b, 0);
    const reference = ciphertextToJson(sumCiphertexts(cts));
    for (let round = 0; round < 5; round++) {
      const total = sumCiphertexts(shuffle(cts));
      assert.deepEqual(ciphertextToJson(total), reference);
      assert.equal(decryptWithSecret(total, s, 40), expected);
    }
  });
});
