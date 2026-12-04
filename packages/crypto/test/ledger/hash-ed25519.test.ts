import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  bytesToB64u,
  bytesToHex,
  computeEntryHash,
  ed25519Keygen,
  ed25519PublicKey,
  ed25519Sign,
  ed25519Verify,
  GENESIS_HASH,
  hexToBytes,
  sha256,
  sha512,
  SIG_TAGS,
  signTagged,
  utf8Encode,
  verifyTagged,
} from '../../src/ledger/index.js';

const RFC_SECRET = hexToBytes('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60');
const RFC_PUBLIC = 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a';
const RFC_SIG =
  'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b';
const ED25519_L = (1n << 252n) + 27742317777372353535851937790883648493n;

describe('hashes', () => {
  test('sha256 and sha512 of "abc"', () => {
    assert.equal(
      bytesToHex(sha256(utf8Encode('abc'))),
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    assert.equal(
      bytesToHex(sha512(utf8Encode('abc'))),
      'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f',
    );
  });
});

describe('ed25519 (RFC 8032 section 7.1 test 1)', () => {
  test('public key, signature, verify', () => {
    const pub = ed25519PublicKey(RFC_SECRET);
    assert.equal(bytesToHex(pub), RFC_PUBLIC);
    assert.equal(bytesToB64u(pub), '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo');
    const sig = ed25519Sign(new Uint8Array(0), RFC_SECRET);
    assert.equal(bytesToHex(sig), RFC_SIG);
    assert.equal(ed25519Verify(sig, new Uint8Array(0), pub), true);
    assert.equal(ed25519Verify(sig, Uint8Array.of(0), pub), false);
  });

  test('strict verification rejects S + l (malleability)', () => {
    const sig = hexToBytes(RFC_SIG);
    let s = 0n;
    for (let i = 63; i >= 32; i--) s = (s << 8n) | BigInt(sig[i] as number);
    s += ED25519_L;
    const mauled = sig.slice();
    for (let i = 32; i < 64; i++) {
      mauled[i] = Number(s & 0xffn);
      s >>= 8n;
    }
    assert.equal(s, 0n); // still fits in 32 bytes
    assert.equal(ed25519Verify(mauled, new Uint8Array(0), hexToBytes(RFC_PUBLIC)), false);
  });

  test('strict mode: small-order key and R are rejected (ZIP-215 would accept)', () => {
    // A = identity (01 00..00), R = identity, S = 0: R + S·B = R = identity = R + h·A for every
    // message. ZIP-215 (noble's ed25519 default) accepts this; RFC 8032 strict mode must not.
    const identity = Uint8Array.of(1, ...new Uint8Array(31));
    const sig = Uint8Array.of(1, ...new Uint8Array(63));
    for (const msg of [new Uint8Array(0), utf8Encode('any message')]) {
      assert.equal(ed25519Verify(sig, msg, identity), false);
    }
  });

  test('strict mode: a non-canonical public key encoding (y >= p) is rejected', () => {
    // y = p + 1 is the second spelling of y = 1 (the identity), accepted only by ZIP-215.
    const p = (1n << 255n) - 19n;
    let y = p + 1n;
    const nonCanonical = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
      nonCanonical[i] = Number(y & 0xffn);
      y >>= 8n;
    }
    const sig = Uint8Array.of(1, ...new Uint8Array(63));
    assert.equal(ed25519Verify(sig, new Uint8Array(0), nonCanonical), false);
  });

  test('verify never throws on malformed input', () => {
    const pub = hexToBytes(RFC_PUBLIC);
    const sig = hexToBytes(RFC_SIG);
    const msg = new Uint8Array(0);
    assert.equal(ed25519Verify(sig.slice(0, 63), msg, pub), false);
    assert.equal(ed25519Verify(new Uint8Array(65), msg, pub), false);
    assert.equal(ed25519Verify(sig, msg, pub.slice(0, 31)), false);
    assert.equal(ed25519Verify(new Uint8Array(64).fill(0xff), msg, pub), false);
    assert.equal(ed25519Verify(sig, msg, new Uint8Array(32).fill(0xff)), false);
    assert.equal(ed25519Verify('x' as unknown as Uint8Array, msg, pub), false);
  });

  test('secret key length is checked', () => {
    assert.throws(() => ed25519PublicKey(new Uint8Array(31)), RangeError);
    assert.throws(() => ed25519Sign(new Uint8Array(0), new Uint8Array(33)), RangeError);
  });

  test('keygen produces a working pair', () => {
    const { secretKey, publicKey } = ed25519Keygen();
    assert.equal(secretKey.length, 32);
    assert.deepEqual(ed25519PublicKey(secretKey), publicKey);
    const msg = utf8Encode('hello');
    assert.equal(ed25519Verify(ed25519Sign(msg, secretKey), msg, publicKey), true);
  });
});

describe('tagged signatures', () => {
  test('board entry 1 vector', () => {
    const entryHash = computeEntryHash({
      prevHash: GENESIS_HASH,
      seq: 1,
      entryType: 'state_change',
      body: { electionId: 'demo-2026', from: null, to: 'DRAFT', at: '2026-12-01T00:00:00.000Z' },
    });
    const sig = signTagged(SIG_TAGS.boardEntry, entryHash, RFC_SECRET);
    assert.equal(
      bytesToHex(sig),
      'cc010d9e6e0d107876edfaa511a40d873a4620605fe4ac5833bc0f52319079a63ac9dd93b2124de72671c2ae09235d3deb36fab8df4376d684d5bd8e3c177f0b',
    );
    assert.equal(verifyTagged(SIG_TAGS.boardEntry, entryHash, sig, hexToBytes(RFC_PUBLIC)), true);
  });

  test('the count basis tag (Phase 5b) is present and distinct', () => {
    assert.equal(SIG_TAGS.countBasis, 'vs/sig/count-basis/v1');
    const tags = Object.values(SIG_TAGS);
    assert.equal(new Set(tags).size, tags.length);
  });

  test('a signature made with one tag fails under every other tag', () => {
    const { secretKey, publicKey } = ed25519Keygen();
    const payload = utf8Encode('payload');
    const tags = Object.values(SIG_TAGS);
    for (const a of tags) {
      const sig = signTagged(a, payload, secretKey);
      for (const b of tags) {
        assert.equal(verifyTagged(b, payload, sig, publicKey), a === b, `${a} vs ${b}`);
      }
      // Untagged verification of the payload must fail too.
      assert.equal(ed25519Verify(sig, payload, publicKey), false);
    }
  });
});
