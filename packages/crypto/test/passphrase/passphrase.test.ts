import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { PASSPHRASE_KDF } from '@vs/shared';
import {
  b64uToBytes,
  bytesToB64u,
  bytesToHex,
  concatBytes,
  ed25519Verify,
  hexToBytes,
  lpUtf8,
  sha256,
  SIG_TAGS,
  verifyTagged,
} from '../../src/ledger/index.js';
import {
  derivePassphraseSeed,
  derivePassphraseSeedAsync,
  ENROLL_PROOF_CODE_TAG,
  ENROLL_PROOF_PURPOSE,
  enrollProofCodeBinding,
  enrollProofPayload,
  isValidPassphrasePublicKey,
  kdfParamsInBounds,
  PASSPHRASE_KDF_TAG,
  passphraseKdfInput,
  passphraseKeyFor,
  passphrasePublicKey,
  provePassphrase,
  signEnrollProof,
  verifyEnrollProof,
  type EnrollProofInput,
  type PassphraseKdfParams,
} from '../../src/passphrase/index.js';

// Spec 2.8: computed with the installed @noble/hashes and @noble/curves 2.4.0.
const PASSPHRASE = 'correct horse battery staple';
const SALT = Uint8Array.from({ length: 16 }, (_, i) => i);
const FULL: PassphraseKdfParams = { ...PASSPHRASE_KDF };
const MIN: PassphraseKdfParams = { ...PASSPHRASE_KDF, memoryKiB: 19456, iterations: 2 };
const KDF_PASSWORD_HEX =
  '0000001476732f706173737068726173652d6b64662f76310000001c636f727265637420686f727365206261747465727920737461706c65';
const SEED_FULL = '3cdacb1b51ffc34b579cd699f1c9ddaf814af584b3be6c8bd16443f29989da37';
const SEED_MIN = 'bda2a6e82910d6e63c4d9c34c5ec32bcc7464d9e812bd348cc4efede7307b0e2';
const PUBLIC_HEX = '610a5f6c6616b3df36e32a81074cdddc44123f84b6dd815da678580ed890d624';
const PUBLIC_B64U = 'YQpfbGYWs9824yqBB0zd3EQSP4S23YFdpnhYDtiQ1iQ';

const PROOF: EnrollProofInput = {
  countyId: 'pine',
  challengeId: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b',
  challenge: Uint8Array.from({ length: 32 }, (_, i) => 0x20 + i),
  expiresAtMs: Date.parse('2026-12-04T12:02:00.000Z'),
  canonicalCode: 'ABCDEFGHJKMNPQRS',
};
const CODE_BINDING = '737d24b00d7cd6423a62aecb29a8106e324c85465ed2567e3da2bddcead8cbd5';
const PAYLOAD_HEX =
  '0000000470696e6500000012706173736b65792d656e726f6c6c6d656e740000002436663163326133622d346435652d346636302d386137622d396330643165326633613462202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f000001a240eec6c0737d24b00d7cd6423a62aecb29a8106e324c85465ed2567e3da2bddcead8cbd5';
const SIGNATURE_HEX =
  '8411a24096601f0f8aa0317207cf2da4c7deb72b2abc941c4bf85fadccdd512b01d97bcf91b9794b04cbadeaefeb7c54189f33a47efc5f1ed5287402e75a6e0f';
const SIGNATURE_B64U =
  'hBGiQJZgHw-KoDFyB88tpMfetysqvJQcS_hfrczdUSsB2XvPkbl5SwTLrerv63xUGJ8zpH78Xx7VKHQC51puDw';
const PROOF_CHALLENGE_HASH = '7e559146db2044fdd3ddcf852765dd603c105aefa39ad4bfde6de6e1f87e3b8f';

describe('passphrase KDF (spec 2.4, 2.8)', () => {
  test('tags', () => {
    assert.equal(PASSPHRASE_KDF_TAG, 'vs/passphrase-kdf/v1');
    assert.equal(ENROLL_PROOF_CODE_TAG, 'vs/enroll-proof-code/v1');
    assert.equal(ENROLL_PROOF_PURPOSE, 'passkey-enrollment');
    assert.equal(SIG_TAGS.enrollProof, 'vs/sig/enroll-proof/v1');
    const sigTags = Object.values(SIG_TAGS);
    assert.equal(new Set(sigTags).size, sigTags.length);
    const all = [
      ...sigTags,
      PASSPHRASE_KDF_TAG,
      ENROLL_PROOF_CODE_TAG,
      'vs/key/enrollment-code-hash/v1',
      'vs/enrollment-code/v1',
      'vs/enrollment-code/v2',
      'vs/enroll-proof-challenge/v1',
    ];
    assert.equal(new Set(all).size, all.length);
  });

  test('the salt vector', () => {
    assert.equal(bytesToB64u(SALT), 'AAECAwQFBgcICQoLDA0ODw');
  });

  test('kdfPassword bytes', () => {
    assert.equal(bytesToHex(passphraseKdfInput(PASSPHRASE)), KDF_PASSWORD_HEX);
  });

  test('full parameters: seed and public key', () => {
    const seed = derivePassphraseSeed(PASSPHRASE, SALT, FULL);
    assert.equal(bytesToHex(seed), SEED_FULL);
    const pk = passphrasePublicKey(seed);
    assert.equal(bytesToHex(pk), PUBLIC_HEX);
    assert.equal(bytesToB64u(pk), PUBLIC_B64U);
  });

  test('minimum parameters: seed', () => {
    assert.equal(bytesToHex(derivePassphraseSeed(PASSPHRASE, SALT, MIN)), SEED_MIN);
  });

  test('normalization: spacing does not matter, case does', () => {
    const messy = derivePassphraseSeed('  correct   horse battery\tstaple ', SALT, MIN);
    assert.equal(bytesToHex(messy), SEED_MIN);
    const capital = derivePassphraseSeed('Correct horse battery staple', SALT, MIN);
    assert.notEqual(bytesToHex(capital), SEED_MIN);
  });

  test('async equals sync, and reports progress', async () => {
    const seen: number[] = [];
    const seed = await derivePassphraseSeedAsync(PASSPHRASE, SALT, MIN, {
      onProgress: (f) => seen.push(f),
    });
    assert.equal(bytesToHex(seed), SEED_MIN);
    assert.ok(seen.length > 0);
    for (const f of seen) assert.ok(f >= 0 && f <= 1);
  });

  test('passphraseKeyFor matches the vector in both modes', async () => {
    assert.equal(bytesToB64u(await passphraseKeyFor(PASSPHRASE, SALT, FULL)), PUBLIC_B64U);
    assert.equal(
      bytesToB64u(await passphraseKeyFor(PASSPHRASE, SALT, FULL, { mode: 'async' })),
      PUBLIC_B64U,
    );
  });

  test('bad input throws RangeError before any Argon2 work', async () => {
    const cases: Array<[string, Uint8Array, PassphraseKdfParams]> = [
      [PASSPHRASE, SALT, { ...FULL, memoryKiB: 19455 }],
      [PASSPHRASE, SALT, { ...FULL, memoryKiB: 65537 }],
      [PASSPHRASE, SALT, { ...FULL, iterations: 1 }],
      [PASSPHRASE, SALT, { ...FULL, iterations: 9 }],
      [PASSPHRASE, SALT, { ...FULL, parallelism: 2 as 1 }],
      [PASSPHRASE, SALT, { ...FULL, version: 16 as 19 }],
      [PASSPHRASE, SALT, { ...FULL, algorithm: 'argon2i' as 'argon2id' }],
      [PASSPHRASE, SALT.slice(0, 15), FULL],
      ['  \t ', SALT, FULL],
      ['', SALT, FULL],
    ];
    for (const [p, s, k] of cases) {
      const t0 = performance.now();
      assert.throws(() => derivePassphraseSeed(p, s, k), RangeError);
      await assert.rejects(derivePassphraseSeedAsync(p, s, k), RangeError);
      await assert.rejects(passphraseKeyFor(p, s, k), RangeError);
      await assert.rejects(provePassphrase(p, s, k, PROOF), RangeError);
      assert.ok(performance.now() - t0 < 50, 'refused before Argon2 runs');
    }
  });

  test('kdfParamsInBounds', () => {
    assert.equal(kdfParamsInBounds(FULL), true);
    assert.equal(kdfParamsInBounds(MIN), true);
    assert.equal(kdfParamsInBounds({ ...FULL, memoryKiB: 65536, iterations: 8 }), true);
    assert.equal(kdfParamsInBounds({ ...FULL, memoryKiB: 32768.5 }), false);
    assert.equal(kdfParamsInBounds({ ...FULL, iterations: 9 }), false);
    assert.equal(kdfParamsInBounds(null as unknown as PassphraseKdfParams), false);
  });
});

describe('the enrollment proof (spec 2.5, 2.8)', () => {
  const seed = hexToBytes(SEED_FULL);
  const pk = hexToBytes(PUBLIC_HEX);

  test('code binding, payload and signature vectors', () => {
    assert.equal(PROOF.expiresAtMs, 1796385720000);
    assert.equal(bytesToB64u(PROOF.challenge), 'ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8');
    assert.equal(bytesToHex(enrollProofCodeBinding(PROOF.canonicalCode)), CODE_BINDING);
    const payload = enrollProofPayload(PROOF);
    assert.equal(payload.length, 142);
    assert.equal(bytesToHex(payload), PAYLOAD_HEX);
    const sig = signEnrollProof(seed, PROOF);
    assert.equal(bytesToHex(sig), SIGNATURE_HEX);
    assert.equal(bytesToB64u(sig), SIGNATURE_B64U);
    assert.equal(verifyEnrollProof(pk, PROOF, sig), true);
  });

  test('provePassphrase matches the vector in both modes', async () => {
    assert.equal(bytesToHex(await provePassphrase(PASSPHRASE, SALT, FULL, PROOF)), SIGNATURE_HEX);
    const viaAsync = await provePassphrase(PASSPHRASE, SALT, FULL, PROOF, { mode: 'async' });
    assert.equal(bytesToHex(viaAsync), SIGNATURE_HEX);
  });

  test('the proof challenge hash vector (server-core HASH_TAGS.proofChallenge)', () => {
    const h = sha256(concatBytes(lpUtf8('vs/enroll-proof-challenge/v1'), PROOF.challenge));
    assert.equal(bytesToHex(h), PROOF_CHALLENGE_HASH);
  });

  test('does not verify untagged or under any other tag', () => {
    const sig = b64uToBytes(SIGNATURE_B64U, 64);
    const payload = enrollProofPayload(PROOF);
    assert.equal(ed25519Verify(sig, payload, pk), false);
    for (const tag of Object.values(SIG_TAGS)) {
      assert.equal(verifyTagged(tag, payload, sig, pk), tag === SIG_TAGS.enrollProof, tag);
    }
  });

  test('changing any one field fails verification', () => {
    const sig = hexToBytes(SIGNATURE_HEX);
    const flipped = PROOF.challenge.slice();
    flipped[5] = (flipped[5] as number) ^ 1;
    const variants: EnrollProofInput[] = [
      { ...PROOF, countyId: 'oak' },
      { ...PROOF, challengeId: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4c' },
      { ...PROOF, challenge: flipped },
      { ...PROOF, expiresAtMs: PROOF.expiresAtMs + 1 },
      { ...PROOF, expiresAtMs: PROOF.expiresAtMs - 1 },
      { ...PROOF, canonicalCode: 'ABCDEFGHJKMNPQRT' },
      { ...PROOF, canonicalCode: 'ABCDEFGHJKMN' },
    ];
    for (const v of variants) assert.equal(verifyEnrollProof(pk, v, sig), false);
    const otherKey = passphrasePublicKey(hexToBytes(SEED_MIN));
    assert.equal(verifyEnrollProof(otherKey, PROOF, sig), false);
  });

  test('bad proof input: RangeError to build, false to verify', () => {
    const sig = hexToBytes(SIGNATURE_HEX);
    const bad: EnrollProofInput[] = [
      { ...PROOF, countyId: 'Pine' },
      { ...PROOF, challengeId: '' },
      { ...PROOF, challengeId: 'x'.repeat(65) },
      { ...PROOF, challengeId: 'has space' },
      { ...PROOF, challenge: PROOF.challenge.slice(0, 31) },
      { ...PROOF, expiresAtMs: -1 },
      { ...PROOF, expiresAtMs: 1.5 },
      { ...PROOF, canonicalCode: 'ABCDEFGHJKMNP' },
      { ...PROOF, canonicalCode: 'abcdefghjkmnpqrs' },
    ];
    for (const b of bad) {
      assert.throws(() => enrollProofPayload(b), RangeError);
      assert.equal(verifyEnrollProof(pk, b, sig), false);
    }
    assert.equal(verifyEnrollProof(pk.slice(0, 31), PROOF, sig), false);
    assert.equal(verifyEnrollProof(pk, PROOF, sig.slice(0, 63)), false);
  });
});

describe('isValidPassphrasePublicKey', () => {
  test('the vector key is valid', () => {
    assert.equal(isValidPassphrasePublicKey(hexToBytes(PUBLIC_HEX)), true);
  });
  test('the identity point is small order', () => {
    const identity = new Uint8Array(32);
    identity[0] = 1;
    assert.equal(isValidPassphrasePublicKey(identity), false);
  });
  test('32 x 0xff is not a valid encoding', () => {
    assert.equal(isValidPassphrasePublicKey(new Uint8Array(32).fill(0xff)), false);
  });
  test('a 31-byte input', () => {
    assert.equal(isValidPassphrasePublicKey(hexToBytes(PUBLIC_HEX).slice(0, 31)), false);
    assert.equal(isValidPassphrasePublicKey('x' as unknown as Uint8Array), false);
  });
});
