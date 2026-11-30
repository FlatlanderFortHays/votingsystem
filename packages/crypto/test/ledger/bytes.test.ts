import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  b64uToBytes,
  bytesToB64u,
  bytesToHex,
  compareBytes,
  EncodingError,
  hexToBytes,
  lp,
  lpUtf8,
  u32be,
  u64be,
} from '../../src/ledger/index.js';

describe('u32be / u64be', () => {
  test('values', () => {
    assert.deepEqual(u32be(0), Uint8Array.of(0, 0, 0, 0));
    assert.deepEqual(u32be(0x01020304), Uint8Array.of(1, 2, 3, 4));
    assert.deepEqual(u32be(2 ** 32 - 1), Uint8Array.of(255, 255, 255, 255));
    assert.deepEqual(u64be(1), Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 1));
    assert.deepEqual(u64be(2 ** 53 - 1), hexToBytes('001fffffffffffff'));
    assert.deepEqual(u64be(2n ** 64n - 1n), hexToBytes('ffffffffffffffff'));
  });

  test('range errors', () => {
    for (const n of [-1, 2 ** 32, 1.5, Number.NaN]) assert.throws(() => u32be(n), RangeError);
    for (const n of [-1, 1.5, 2 ** 53]) assert.throws(() => u64be(n), RangeError);
    assert.throws(() => u64be(2n ** 64n), RangeError);
    assert.throws(() => u64be(-1n), RangeError);
  });
});

describe('length prefixes', () => {
  test('lp and lpUtf8', () => {
    assert.deepEqual(lp(Uint8Array.of(9, 8)), Uint8Array.of(0, 0, 0, 2, 9, 8));
    assert.deepEqual(lp(new Uint8Array(0)), Uint8Array.of(0, 0, 0, 0));
    assert.equal(bytesToHex(lpUtf8('ab')), '000000026162');
    // Multi-byte UTF-8: length counts bytes, not characters.
    assert.equal(bytesToHex(lpUtf8(String.fromCodePoint(0xe9))), '00000002c3a9');
  });
});

describe('compareBytes', () => {
  test('lexicographic, shorter prefix first', () => {
    assert.equal(compareBytes(Uint8Array.of(1, 2), Uint8Array.of(1, 2)), 0);
    assert.equal(compareBytes(Uint8Array.of(1, 2), Uint8Array.of(1, 3)), -1);
    assert.equal(compareBytes(Uint8Array.of(2), Uint8Array.of(1, 255)), 1);
    assert.equal(compareBytes(Uint8Array.of(1), Uint8Array.of(1, 0)), -1);
    assert.equal(compareBytes(Uint8Array.of(1, 0), Uint8Array.of(1)), 1);
    assert.equal(compareBytes(new Uint8Array(0), new Uint8Array(0)), 0);
  });
});

describe('hex', () => {
  test('round trip', () => {
    const b = Uint8Array.of(0, 1, 0xab, 0xff);
    assert.equal(bytesToHex(b), '0001abff');
    assert.deepEqual(hexToBytes('0001abff'), b);
    assert.deepEqual(hexToBytes('0001ABFF'), b);
    assert.deepEqual(hexToBytes(''), new Uint8Array(0));
  });

  test('errors', () => {
    assert.throws(() => hexToBytes('abc'), EncodingError);
    assert.throws(() => hexToBytes('zz'), EncodingError);
    assert.throws(() => hexToBytes('0x00'), EncodingError);
  });
});

describe('base64url', () => {
  test('vectors', () => {
    const vectors: [number[], string][] = [
      [[], ''],
      [[0xff], '_w'],
      [[0xfb, 0xff], '-_8'],
      [[1, 2, 3], 'AQID'],
    ];
    for (const [bytes, text] of vectors) {
      assert.equal(bytesToB64u(Uint8Array.from(bytes)), text);
      assert.deepEqual(b64uToBytes(text), Uint8Array.from(bytes));
    }
  });

  test('round trip of every length up to 70', () => {
    for (let n = 0; n <= 70; n++) {
      const b = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 0xff);
      assert.deepEqual(b64uToBytes(bytesToB64u(b), n), b);
    }
  });

  test('rejections', () => {
    for (const bad of ['AQID=', '_w==', 'a+b/', 'AQ ID', 'AQID\n', 'A', 'AQIDB', '_x', 'Ab']) {
      assert.throws(() => b64uToBytes(bad), EncodingError, bad);
    }
    assert.throws(() => b64uToBytes('AQID', 4), EncodingError);
    assert.throws(() => b64uToBytes('AQID', 2), EncodingError);
    assert.throws(() => b64uToBytes(42 as unknown as string), EncodingError);
    assert.throws(() => b64uToBytes(String.fromCodePoint(0xe9, 0xe9)), EncodingError);
  });
});
