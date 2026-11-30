import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { bytesToHex, EncodingError, hexToBytes } from '../../src/ledger/index.js';
import {
  BASE_POINT,
  decodeNonIdentityPoint,
  decodePoint,
  decodeScalar,
  encodePoint,
  encodeScalar,
  GROUP_ORDER,
  IDENTITY_POINT,
  mul,
  mulBase,
  mulPublic,
  pointFromBytes,
  pointToBytes,
  randomScalar,
  scalarAdd,
  scalarFromBytes,
  scalarFromWideBytes,
  scalarMul,
  scalarSub,
  scalarToBytes,
} from '../../src/ballot/index.js';

const L_HEX = '1000000000000000000000000000000014def9dea2f79cd65812631a5cf5d3ed';
const L_B64U = '7dP1XBpjEljWnPei3vneFAAAAAAAAAAAAAAAAAAAABA';
const L_MINUS_1_B64U = '7NP1XBpjEljWnPei3vneFAAAAAAAAAAAAAAAAAAAABA';
const G_B64U = '4vKuCmq8TnGohKlhxQBRX1jjC2qlgt2NtqZZReCNLXY';
const G_HEX = 'e2f2ae0a6abc4e71a884a961c500515f58e30b6aa582dd8db6a65945e08d2d76';
const TWO_G_HEX = '6a493210f7499cd17fecb510ae0cea23a110e8d5b901f8acadd3095c73a3b919';
const IDENTITY_B64U = 'A'.repeat(43);
const INVALID_POINTS = [
  'AP________________________________________8',
  '_________________________________________38',
  '8________________________________________38',
  '7f_______________________________________38',
  'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  'Af_______________________________________38',
  '7Vf_2MkU-yAUcdHD0kXOPHRvy-Y6NnnVG2pRbr6-DiA',
  'w0xOGCbl1AO3jiRuiKoFHDbM8Kr-v_4TfRSKK_kQRWI',
  'JpSNNcpi5kPiaoMXczLmtq_rnQjkJotlDx9bvY2B03E',
];

describe('scalars', () => {
  test('group order', () => {
    assert.equal(GROUP_ORDER, BigInt('0x' + L_HEX));
  });

  test('l is rejected, l-1 accepted', () => {
    assert.throws(() => decodeScalar(L_B64U), EncodingError);
    assert.equal(decodeScalar(L_MINUS_1_B64U), GROUP_ORDER - 1n);
    assert.equal(encodeScalar(GROUP_ORDER - 1n), L_MINUS_1_B64U);
  });

  test('all-0xff 32 bytes rejected; wrong lengths rejected', () => {
    assert.throws(() => scalarFromBytes(new Uint8Array(32).fill(0xff)), EncodingError);
    assert.throws(() => scalarFromBytes(new Uint8Array(31)), EncodingError);
    assert.throws(() => scalarFromBytes(new Uint8Array(33)), EncodingError);
    assert.equal(scalarFromBytes(new Uint8Array(32)), 0n);
  });

  test('non-canonical base64url rejected', () => {
    // Same bytes as a canonical zero scalar but with nonzero leftover bits in the last char.
    assert.throws(() => decodeScalar('A'.repeat(42) + 'B'), EncodingError);
    assert.throws(() => decodeScalar('A'.repeat(42) + 'A='), EncodingError);
    assert.throws(() => decodeScalar('A'.repeat(42)), EncodingError);
    assert.throws(() => decodeScalar('A'.repeat(44)), EncodingError);
  });

  test('scalarToBytes range', () => {
    assert.throws(() => scalarToBytes(-1n), RangeError);
    assert.throws(() => scalarToBytes(GROUP_ORDER), RangeError);
    assert.equal(bytesToHex(scalarToBytes(1n)), '01' + '00'.repeat(31));
  });

  test('wide reduction vector', () => {
    const s = scalarFromWideBytes(new Uint8Array(64).fill(0xff));
    assert.equal(encodeScalar(s), 'AA-cROMRBqRHk4VopxsO0GW-9RfSc-zOPZowfBtBmQM');
    assert.throws(() => scalarFromWideBytes(new Uint8Array(63)), RangeError);
    assert.throws(() => scalarFromWideBytes(new Uint8Array(65)), RangeError);
    assert.equal(scalarFromWideBytes(new Uint8Array(64)), 0n);
  });

  test('randomScalar: 1000 samples in [1, l)', () => {
    for (let i = 0; i < 1000; i++) {
      const s = randomScalar();
      assert.ok(s >= 1n && s < GROUP_ORDER);
    }
  });

  test('randomScalar redraws zero', () => {
    let calls = 0;
    const rng = (n: number) => {
      calls++;
      const out = new Uint8Array(n);
      if (calls > 1) out[0] = 7;
      return out;
    };
    assert.equal(randomScalar(rng), 7n);
    assert.equal(calls, 2);
  });

  test('scalar arithmetic is mod l', () => {
    assert.equal(scalarAdd(GROUP_ORDER - 1n, 2n), 1n);
    assert.equal(scalarSub(1n, 2n), GROUP_ORDER - 1n);
    assert.equal(scalarMul(GROUP_ORDER - 1n, GROUP_ORDER - 1n), 1n);
  });
});

describe('points', () => {
  test('G, 2G and identity vectors', () => {
    assert.equal(encodePoint(BASE_POINT), G_B64U);
    assert.equal(bytesToHex(pointToBytes(BASE_POINT)), G_HEX);
    assert.equal(bytesToHex(pointToBytes(mulBase(2n))), TWO_G_HEX);
    assert.ok(pointFromBytes(hexToBytes(TWO_G_HEX)).equals(BASE_POINT.add(BASE_POINT)));
    assert.equal(encodePoint(IDENTITY_POINT), IDENTITY_B64U);
    assert.ok(decodePoint(IDENTITY_B64U).is0());
    assert.ok(decodePoint(G_B64U).equals(BASE_POINT));
  });

  test('all RFC 9496 invalid encodings are rejected', () => {
    for (const s of INVALID_POINTS) {
      assert.throws(() => decodePoint(s), EncodingError, s);
    }
  });

  test('wrong lengths and non-canonical base64url are rejected', () => {
    assert.throws(() => pointFromBytes(new Uint8Array(31)), EncodingError);
    assert.throws(() => pointFromBytes(new Uint8Array(33)), EncodingError);
    assert.throws(() => decodePoint(G_B64U.slice(0, 42) + 'Z'), EncodingError);
    assert.throws(() => decodePoint(G_B64U + 'A'), EncodingError);
  });

  test('decodeNonIdentityPoint rejects identity', () => {
    assert.throws(() => decodeNonIdentityPoint(IDENTITY_B64U), /identity point not allowed/);
    assert.ok(decodeNonIdentityPoint(G_B64U).equals(BASE_POINT));
  });

  test('multiplication by zero gives identity', () => {
    assert.ok(mulBase(0n).is0());
    assert.ok(mul(mulBase(5n), 0n).is0());
    assert.ok(mulPublic(BASE_POINT, 0n).is0());
    assert.ok(mulPublic(mulBase(9n), 0n).is0());
    assert.throws(() => mulBase(GROUP_ORDER), RangeError);
    assert.throws(() => mulPublic(BASE_POINT, -1n), RangeError);
  });

  test('identity times a scalar is identity', () => {
    assert.ok(mul(IDENTITY_POINT, 12345n).is0());
    assert.ok(mulPublic(IDENTITY_POINT, 12345n).is0());
  });

  test('mul and mulPublic agree', () => {
    const p = mulBase(randomScalar());
    const k = randomScalar();
    assert.ok(mul(p, k).equals(mulPublic(p, k)));
    assert.ok(mulBase(k).equals(mulPublic(BASE_POINT, k)));
  });
});
