import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { z } from 'zod';
import {
  ApplicationRequestSchema,
  EnrollmentCodeIssueSchema,
  EnrollmentCodeSchema,
  ENROLLMENT_CODE_CHARS,
  formatEnrollmentCode,
  isLongEnrollmentCode,
  LONG_ENROLLMENT_CODE_CHARS,
  parseEnrollmentCode,
  PASSPHRASE_CHALLENGE_FORMAT,
  PASSPHRASE_KDF,
  PasskeyRegisterOptionsRequestSchema,
  PassphraseChallengeRequestSchema,
  PassphraseChallengeResponseSchema,
  PassphraseKdfSchema,
  PassphraseKeySchema,
  PassphraseProofSchema,
  RecoveryRequestSchema,
  RegistrarCodeRequestSchema,
  SimCheckInRequestSchema,
  SimMyCodeRequestSchema,
  SimRecoveryCheckInRequestSchema,
  type IdentityInput,
} from '../src/index.js';

const K = 'A'.repeat(43); // 32 bytes
const SIG = 'A'.repeat(86); // 64 bytes
const SALT = 'AAECAwQFBgcICQoLDA0ODw'; // 16 bytes
const UUID = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
const T0 = '2026-12-04T12:02:00.000Z';
const KDF = { ...PASSPHRASE_KDF, salt: SALT };
const KEY = { publicKey: K, kdf: KDF };
const PROOF = { challengeId: UUID, challenge: K, signature: SIG };
const identity: IdentityInput = {
  givenName: 'Avery',
  familyName: 'Ashdown',
  dateOfBirth: '1970-01-01',
  addressLine1: '1 Maple St',
  city: 'Pine Falls',
  postalCode: '12345',
  licenceNumber: 'AU01000001',
  ssn4: '1234',
};

const ok = (schema: z.ZodType, value: unknown): void => {
  const r = schema.safeParse(value);
  assert.ok(r.success, r.success ? '' : r.error.message);
};
const bad = (schema: z.ZodType, value: unknown): void => {
  assert.equal(schema.safeParse(value).success, false, JSON.stringify(value));
};

describe('enrollment codes: 12 or 16 characters', () => {
  it('constants', () => {
    assert.equal(ENROLLMENT_CODE_CHARS, 12);
    assert.equal(LONG_ENROLLMENT_CODE_CHARS, 16);
  });
  it('parse', () => {
    assert.equal(parseEnrollmentCode('abcd-efgh-jkmn'), 'ABCDEFGHJKMN');
    assert.equal(parseEnrollmentCode('abcd efgh jkmn pqrs'), 'ABCDEFGHJKMNPQRS');
    assert.equal(parseEnrollmentCode('ABCD-EFGH-JKMN-PQRO'), 'ABCDEFGHJKMNPQR0');
    for (const n of [11, 13, 14, 15, 17, 20]) {
      assert.equal(parseEnrollmentCode('A'.repeat(n)), null, `${n} chars`);
    }
    assert.equal(parseEnrollmentCode('ABCDEFGHJKMNPQRU'), null); // U is not in the alphabet
  });
  it('format and isLong', () => {
    assert.equal(formatEnrollmentCode('ABCDEFGHJKMN'), 'ABCD-EFGH-JKMN');
    assert.equal(formatEnrollmentCode('ABCDEFGHJKMNPQRS'), 'ABCD-EFGH-JKMN-PQRS');
    assert.throws(() => formatEnrollmentCode('ABCDEFGHJKMNP'), RangeError);
    assert.throws(() => formatEnrollmentCode('ABCDEFGHJKMNPQR'), RangeError);
    assert.equal(isLongEnrollmentCode('ABCDEFGHJKMNPQRS'), true);
    assert.equal(isLongEnrollmentCode('ABCDEFGHJKMN'), false);
    assert.equal(isLongEnrollmentCode('ABCD-EFGH-JKMN-PQRS'), false); // not canonical
  });
  it('schema', () => {
    ok(EnrollmentCodeSchema, 'ABCD-EFGH-JKMN');
    ok(EnrollmentCodeSchema, 'ABCD-EFGH-JKMN-PQRS');
    bad(EnrollmentCodeSchema, 'ABCD-EFGH-JKMN-P');
    bad(EnrollmentCodeSchema, 'ABCD-EFGH-JKMN-PQR');
    bad(EnrollmentCodeSchema, 'ABCD-EFGH-JKMN-PQRS-TVWX');
    bad(EnrollmentCodeSchema, 'ABCDEFGHJKMNPQRS');
    ok(EnrollmentCodeIssueSchema, {
      code: 'ABCD-EFGH-JKMN-PQRS',
      expiresAt: T0,
      purpose: 'initial',
    });
  });
});

describe('passphrase key schemas', () => {
  it('PassphraseKdfSchema bounds', () => {
    ok(PassphraseKdfSchema, KDF);
    ok(PassphraseKdfSchema, { ...KDF, memoryKiB: 19456, iterations: 2 });
    ok(PassphraseKdfSchema, { ...KDF, memoryKiB: 65536, iterations: 8 });
    bad(PassphraseKdfSchema, { ...KDF, memoryKiB: 19455 });
    bad(PassphraseKdfSchema, { ...KDF, memoryKiB: 65537 });
    bad(PassphraseKdfSchema, { ...KDF, iterations: 1 });
    bad(PassphraseKdfSchema, { ...KDF, iterations: 9 });
    bad(PassphraseKdfSchema, { ...KDF, iterations: 2.5 });
    bad(PassphraseKdfSchema, { ...KDF, parallelism: 2 });
    bad(PassphraseKdfSchema, { ...KDF, version: 16 });
    bad(PassphraseKdfSchema, { ...KDF, algorithm: 'scrypt' });
    bad(PassphraseKdfSchema, { ...KDF, salt: 'AAECAwQFBgcICQoLDA0ODw8' }); // 17 bytes
    bad(PassphraseKdfSchema, { ...KDF, salt: 'AAECAwQFBgcICQoLDA0ODx' }); // non-canonical
    bad(PassphraseKdfSchema, { ...KDF, extra: 1 });
    const { salt: _salt, ...noSalt } = KDF;
    bad(PassphraseKdfSchema, noSalt);
  });
  it('PassphraseKeySchema', () => {
    ok(PassphraseKeySchema, KEY);
    bad(PassphraseKeySchema, { ...KEY, publicKey: 'A'.repeat(42) });
    bad(PassphraseKeySchema, { publicKey: K });
    bad(PassphraseKeySchema, { ...KEY, seed: K });
  });
  it('ApplicationRequestSchema with and without a key', () => {
    ok(ApplicationRequestSchema, { countyId: 'pine', identity });
    ok(ApplicationRequestSchema, { countyId: 'pine', identity, registrationYear: 2027 });
    ok(ApplicationRequestSchema, { countyId: 'pine', identity, passphraseKey: KEY });
    bad(ApplicationRequestSchema, { countyId: 'pine', identity, passphraseKey: null });
    bad(ApplicationRequestSchema, {
      countyId: 'pine',
      identity,
      passphraseKey: { ...KEY, kdf: { ...KDF, memoryKiB: 1024 } },
    });
    bad(ApplicationRequestSchema, { countyId: 'pine', identity, passphrase: 'secret words here' });
  });
});

describe('passphrase challenge and proof', () => {
  it('challenge request', () => {
    ok(PassphraseChallengeRequestSchema, { enrollmentCode: 'ABCD-EFGH-JKMN-PQRS' });
    bad(PassphraseChallengeRequestSchema, { enrollmentCode: '' });
    bad(PassphraseChallengeRequestSchema, { enrollmentCode: 'x'.repeat(33) });
    bad(PassphraseChallengeRequestSchema, {});
    bad(PassphraseChallengeRequestSchema, { enrollmentCode: 'ABCD', extra: 1 });
  });
  it('challenge response union', () => {
    assert.equal(PASSPHRASE_CHALLENGE_FORMAT, 'vs-passphrase-challenge/v1');
    const notRequired = {
      format: PASSPHRASE_CHALLENGE_FORMAT,
      countyId: 'pine',
      passphraseRequired: false,
    };
    const required = {
      format: PASSPHRASE_CHALLENGE_FORMAT,
      countyId: 'pine',
      passphraseRequired: true,
      challengeId: UUID,
      challenge: K,
      expiresAt: T0,
      kdf: KDF,
    };
    ok(PassphraseChallengeResponseSchema, notRequired);
    ok(PassphraseChallengeResponseSchema, { ...notRequired, countyId: 'federal' });
    ok(PassphraseChallengeResponseSchema, required);
    bad(PassphraseChallengeResponseSchema, { ...notRequired, challengeId: UUID }); // strict
    bad(PassphraseChallengeResponseSchema, { ...required, passphraseRequired: false });
    bad(PassphraseChallengeResponseSchema, { ...notRequired, passphraseRequired: true });
    bad(PassphraseChallengeResponseSchema, { ...required, format: 'vs-passphrase-challenge/v2' });
    bad(PassphraseChallengeResponseSchema, { ...required, kdf: { ...KDF, iterations: 99 } });
    bad(PassphraseChallengeResponseSchema, { ...required, publicKey: K });
    const parsed = PassphraseChallengeResponseSchema.parse(required);
    assert.equal(parsed.passphraseRequired, true);
  });
  it('proof', () => {
    ok(PassphraseProofSchema, PROOF);
    bad(PassphraseProofSchema, { ...PROOF, signature: K });
    bad(PassphraseProofSchema, { ...PROOF, challengeId: 'not-a-uuid' });
    bad(PassphraseProofSchema, { ...PROOF, passphrase: 'x' });
  });
  it('options request union', () => {
    ok(PasskeyRegisterOptionsRequestSchema, { enrollmentCode: 'ABCD-EFGH-JKMN' });
    ok(PasskeyRegisterOptionsRequestSchema, {
      enrollmentCode: 'ABCD-EFGH-JKMN-PQRS',
      passphraseProof: PROOF,
    });
    ok(PasskeyRegisterOptionsRequestSchema, {});
    bad(PasskeyRegisterOptionsRequestSchema, { passphraseProof: PROOF }); // proof without a code
    bad(PasskeyRegisterOptionsRequestSchema, {
      enrollmentCode: 'ABCD-EFGH-JKMN',
      passphraseProof: { ...PROOF, signature: 'x' },
    });
    bad(PasskeyRegisterOptionsRequestSchema, {
      enrollmentCode: 'ABCD-EFGH-JKMN',
      passphraseProof: null,
    });
  });
});

describe('opt-in request bodies (old-site bodies stay valid)', () => {
  it('RegistrarCodeRequestSchema', () => {
    ok(RegistrarCodeRequestSchema, {});
    ok(RegistrarCodeRequestSchema, { acceptLongCodes: true });
    bad(RegistrarCodeRequestSchema, { acceptLongCodes: false });
    bad(RegistrarCodeRequestSchema, { acceptLongCodes: 'yes' });
    bad(RegistrarCodeRequestSchema, { other: 1 });
  });
  it('RecoveryRequestSchema old and new bodies', () => {
    ok(RecoveryRequestSchema, { identityReverified: true });
    ok(RecoveryRequestSchema, { identityReverified: true, acceptLongCodes: true });
    bad(RecoveryRequestSchema, { identityReverified: true, acceptLongCodes: false });
    bad(RecoveryRequestSchema, { acceptLongCodes: true });
  });
  it('the three sim request schemas', () => {
    const base = { countyId: 'pine', applicationId: UUID, statusToken: K };
    ok(SimMyCodeRequestSchema, base);
    ok(SimMyCodeRequestSchema, { ...base, acceptLongCodes: true });
    bad(SimMyCodeRequestSchema, { ...base, acceptLongCodes: false });
    // review PP-1: the code the page saw fail (12 or 16 characters, display form).
    ok(SimMyCodeRequestSchema, {
      ...base,
      acceptLongCodes: true,
      failedCode: 'ABCD-EFGH-JKMN-PQRS',
    });
    ok(SimMyCodeRequestSchema, { ...base, failedCode: 'ABCD-EFGH-JKMN' });
    bad(SimMyCodeRequestSchema, { ...base, failedCode: 'ABCD-EFGH-JKMN-P' });
    bad(SimMyCodeRequestSchema, { ...base, failedCode: null });
    ok(SimRecoveryCheckInRequestSchema, base);
    ok(SimRecoveryCheckInRequestSchema, { ...base, acceptLongCodes: true });
    bad(SimRecoveryCheckInRequestSchema, { ...base, acceptLongCodes: false });
    ok(SimCheckInRequestSchema, base);
    bad(SimCheckInRequestSchema, { ...base, acceptLongCodes: true }); // check-in stays strict
  });
});
