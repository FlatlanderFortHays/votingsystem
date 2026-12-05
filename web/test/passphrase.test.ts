// web/src/lib/passphrase.ts (the enrollment passphrase, DESIGN 5, 6, 15): the register and prove
// tasks reproduce the crypto vectors (spec 2.8) with the fixed salt, in both modes; the county's
// parameters are re-checked before any Argon2 work (out of bounds, wrong salt); the answers hold
// public data only; the field errors, the strength line and the texts.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { b64uToBytes, bytesToB64u } from '@vs/crypto';
import { verifyEnrollProof } from '@vs/crypto/passphrase';
import {
  PASSPHRASE_CHALLENGE_FORMAT,
  PASSPHRASE_KDF,
  PassphraseKeySchema,
  PassphraseProofSchema,
  type PassphraseChallengeRequired,
} from '@vs/shared';
import {
  PASSPHRASE_CHECK_IN_NOTE,
  PASSPHRASE_ENROLL_HINT,
  PASSPHRASE_ENTRY_LIMIT_HINT,
  PASSPHRASE_ENTRY_MISMATCH,
  PASSPHRASE_KEY_FAILED,
  PASSPHRASE_MEASURE,
  PASSPHRASE_NOTE,
  PASSPHRASE_PREPARING,
  PASSPHRASE_PROOF_NOTE,
  PASSPHRASE_RECOVER_NOTE,
  passphraseFieldErrors,
  passphraseLegend,
  PassphraseParamsError,
  PASSPHRASE_RECOVERY_CODE_HINT,
  REGISTRAR_LONG_CODE_NOTE,
  runPassphraseTask,
  strengthLine,
} from '../src/lib/passphrase.js';

const PASSPHRASE = 'correct horse battery staple';
const SALT = Uint8Array.from({ length: 16 }, (_, i) => i);
const SALT_B64U = 'AAECAwQFBgcICQoLDA0ODw';
const PUBLIC_KEY = 'YQpfbGYWs9824yqBB0zd3EQSP4S23YFdpnhYDtiQ1iQ';
const CHALLENGE_B64U = 'ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8';
const SIGNATURE =
  'hBGiQJZgHw-KoDFyB88tpMfetysqvJQcS_hfrczdUSsB2XvPkbl5SwTLrerv63xUGJ8zpH78Xx7VKHQC51puDw';
const CODE = 'ABCDEFGHJKMNPQRS';

const challenge = (over: Partial<PassphraseChallengeRequired['kdf']> = {}) =>
  ({
    format: PASSPHRASE_CHALLENGE_FORMAT,
    countyId: 'pine',
    passphraseRequired: true,
    challengeId: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b',
    challenge: CHALLENGE_B64U,
    expiresAt: '2026-12-04T12:02:00.000Z',
    kdf: { ...PASSPHRASE_KDF, salt: SALT_B64U, ...over },
  }) as PassphraseChallengeRequired;

describe('runPassphraseTask', () => {
  it('register: the vector public key, the full parameters and the salt; nothing secret', async () => {
    const progress: number[] = [];
    const result = await runPassphraseTask(
      { kind: 'register', passphrase: PASSPHRASE, salt: SALT },
      { mode: 'sync', onProgress: (f) => progress.push(f) },
    );
    assert.deepEqual(result, {
      kind: 'register',
      passphraseKey: {
        publicKey: PUBLIC_KEY,
        kdf: {
          algorithm: 'argon2id',
          version: 19,
          memoryKiB: 32768,
          iterations: 3,
          parallelism: 1,
          salt: SALT_B64U,
        },
      },
    });
    assert.ok(
      PassphraseKeySchema.safeParse(result.kind === 'register' && result.passphraseKey).success,
    );
    assert.ok(progress.length > 0 && progress.every((f) => f >= 0 && f <= 1));
    assert.ok(!JSON.stringify(result).includes('correct'));
    // Normalization: extra spaces don't matter; capitals do.
    const spaced = await runPassphraseTask(
      { kind: 'register', passphrase: '  correct   horse battery\tstaple ', salt: SALT },
      { mode: 'sync' },
    );
    assert.equal(spaced.kind === 'register' && spaced.passphraseKey.publicKey, PUBLIC_KEY);
    const capital = await runPassphraseTask(
      { kind: 'register', passphrase: 'Correct horse battery staple', salt: SALT },
      { mode: 'sync' },
    );
    assert.notEqual(capital.kind === 'register' && capital.passphraseKey.publicKey, PUBLIC_KEY);
  });

  it('prove: the vector signature over the county, challenge, expiry and code (async = sync)', async () => {
    for (const mode of ['sync', 'async'] as const) {
      const result = await runPassphraseTask(
        { kind: 'prove', passphrase: PASSPHRASE, challenge: challenge(), canonicalCode: CODE },
        { mode },
      );
      assert.deepEqual(
        result,
        {
          kind: 'prove',
          proof: {
            challengeId: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b',
            challenge: CHALLENGE_B64U,
            signature: SIGNATURE,
          },
        },
        mode,
      );
      assert.ok(PassphraseProofSchema.safeParse(result.kind === 'prove' && result.proof).success);
    }
    assert.ok(
      verifyEnrollProof(
        b64uToBytes(PUBLIC_KEY, 32),
        {
          countyId: 'pine',
          challengeId: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b',
          challenge: b64uToBytes(CHALLENGE_B64U, 32),
          expiresAtMs: Date.parse('2026-12-04T12:02:00.000Z'),
          canonicalCode: CODE,
        },
        b64uToBytes(SIGNATURE, 64),
      ),
    );
  });

  it('prove with a wrong passphrase makes a signature the stored key does not verify', async () => {
    const result = await runPassphraseTask(
      {
        kind: 'prove',
        passphrase: 'correct horse battery stapler',
        challenge: challenge({ memoryKiB: 19456, iterations: 2 }),
        canonicalCode: CODE,
      },
      { mode: 'sync' },
    );
    assert.ok(result.kind === 'prove');
    assert.notEqual(result.kind === 'prove' && result.proof.signature, SIGNATURE);
  });

  it('refuses the county parameters out of bounds before any Argon2 work', async () => {
    for (const over of [
      { memoryKiB: 65537 },
      { memoryKiB: 19455 },
      { memoryKiB: 1 << 22 },
      { iterations: 1 },
      { iterations: 9 },
      { parallelism: 2 },
      { version: 16 },
      { algorithm: 'argon2i' },
    ] as Partial<PassphraseChallengeRequired['kdf']>[]) {
      const started = Date.now();
      await assert.rejects(
        runPassphraseTask(
          {
            kind: 'prove',
            passphrase: PASSPHRASE,
            challenge: challenge(over),
            canonicalCode: CODE,
          },
          { mode: 'sync' },
        ),
        PassphraseParamsError,
        JSON.stringify(over),
      );
      assert.ok(Date.now() - started < 50, 'no Argon2 work');
    }
  });

  it('refuses a bad salt, an empty passphrase or a bad code before any Argon2 work', async () => {
    const started = Date.now();
    await assert.rejects(
      runPassphraseTask(
        { kind: 'register', passphrase: PASSPHRASE, salt: new Uint8Array(15) },
        { mode: 'sync' },
      ),
      RangeError,
    );
    await assert.rejects(
      runPassphraseTask({ kind: 'register', passphrase: '  ', salt: SALT }, { mode: 'async' }),
      RangeError,
    );
    await assert.rejects(
      runPassphraseTask(
        { kind: 'prove', passphrase: PASSPHRASE, challenge: challenge(), canonicalCode: 'ABC' },
        { mode: 'sync' },
      ),
      RangeError,
    );
    await assert.rejects(
      runPassphraseTask(
        {
          kind: 'prove',
          passphrase: PASSPHRASE,
          challenge: challenge({ salt: bytesToB64u(new Uint8Array(15)) }),
          canonicalCode: CODE,
        },
        { mode: 'sync' },
      ),
    );
    assert.ok(Date.now() - started < 200, 'no Argon2 work');
  });
});

describe('the passphrase fields', () => {
  const names = { givenName: 'Ana Maria', familyName: 'Lopez' };

  it('shows each rule and the confirm field next to its field (exact texts)', () => {
    assert.deepEqual(passphraseFieldErrors('', '', names), {
      passphrase: 'Choose a passphrase.',
      confirm: 'Type the passphrase again.',
    });
    assert.deepEqual(passphraseFieldErrors('cat dog', 'cat dog', names), {
      passphrase: 'Use at least 12 characters, or at least 3 words of 3 or more letters each.',
      confirm: null,
    });
    assert.deepEqual(passphraseFieldErrors('x'.repeat(201), 'x'.repeat(201), null), {
      passphrase: 'Use at most 200 characters.',
      confirm: null,
    });
    assert.deepEqual(passphraseFieldErrors('lopez ana maria', 'lopez ana maria', names), {
      passphrase: "Don't use your name as your passphrase.",
      confirm: null,
    });
    assert.deepEqual(passphraseFieldErrors(PASSPHRASE, 'correct horse battery', names), {
      passphrase: null,
      confirm: "The two passphrases don't match.",
    });
    // The confirm compares normalized forms; capitals count.
    assert.deepEqual(
      passphraseFieldErrors(PASSPHRASE, `  ${PASSPHRASE.replace(/ /g, '  ')} `, names),
      {
        passphrase: null,
        confirm: null,
      },
    );
    assert.equal(
      passphraseFieldErrors(PASSPHRASE, 'Correct horse battery staple', names).confirm,
      "The two passphrases don't match.",
    );
  });

  it('the strength line (a hint only, none while empty)', () => {
    assert.equal(strengthLine(''), null);
    assert.equal(strengthLine('   '), null);
    assert.equal(strengthLine('cat dog'), 'Strength: too short');
    assert.equal(
      strengthLine('cat dog sun'),
      'Strength: okay. Longer is stronger: 4 or more random words is better.',
    );
    assert.equal(strengthLine('abcdefghijklmnop'), 'Strength: good');
    assert.equal(strengthLine(PASSPHRASE), 'Strength: strong');
  });

  it('texts', () => {
    assert.equal(passphraseLegend('register'), 'Choose a passphrase');
    assert.equal(passphraseLegend('recover'), 'Choose a new passphrase');
    assert.equal(
      PASSPHRASE_NOTE,
      "You'll need it together with the code from your letter. Nobody can look it up for you: if you forget it, re-register in person (Lost your passkey?).",
    );
    assert.equal(
      PASSPHRASE_MEASURE,
      "Your passphrase never leaves this device. This browser turns it into a key (Argon2id, 32 MiB, about a second) and sends the county only the key's public half.",
    );
    assert.equal(PASSPHRASE_RECOVER_NOTE, 'Your recovery code will need this new passphrase.');
    assert.equal(PASSPHRASE_PREPARING, 'Preparing your passphrase key… (Argon2id in this browser)');
    assert.equal(
      PASSPHRASE_KEY_FAILED,
      'Your passphrase key could not be made in this browser. Try again.',
    );
    assert.equal(
      PASSPHRASE_CHECK_IN_NOTE,
      "Your application carries your passphrase key's public half; the county stores it with your application.",
    );
    assert.equal(
      PASSPHRASE_PROOF_NOTE,
      'In a real election the code arrives by mail. Your passphrase never leaves this device: it unlocks a key that signs a one-time challenge from the county.',
    );
    assert.equal(PASSPHRASE_ENTRY_MISMATCH, 'That passphrase does not match this code.');
    assert.equal(
      PASSPHRASE_ENTRY_LIMIT_HINT,
      'After 5 wrong passphrases the code is cancelled and you need a new code.',
    );
    assert.equal(
      PASSPHRASE_ENROLL_HINT,
      'Use the passphrase you chose when you registered. Only a code from Lost your passkey? needs the new one you chose there. Forgot it? Nobody can look it up: use Lost your passkey? to choose a new one.',
    );
    assert.equal(
      PASSPHRASE_RECOVERY_CODE_HINT,
      'Use the new passphrase you chose for this recovery, not the old one.',
    );
    assert.equal(
      REGISTRAR_LONG_CODE_NOTE,
      "This code needs the passphrase the voter chose when registering, not one set later in Lost your passkey?. In a real election it is mailed to the registered address; it expires in 14 days. The voter can't recover a forgotten passphrase here: they use Lost your passkey?, which sets a new one for its own code.",
    );
  });
});
