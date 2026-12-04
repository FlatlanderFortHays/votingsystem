import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { z } from 'zod';
import {
  ApplicationCreatedSchema,
  ApplicationRequestSchema,
  ApplicationStatusViewSchema,
  AuthenticationResponseJsonSchema,
  CROCKFORD_ALPHABET,
  crockfordFromRandomBytes,
  DmvVerifyRequestSchema,
  DmvVerifyResponseSchema,
  EmptyRequestSchema,
  EnrollmentCodeSchema,
  FingerprintFlagsResponseSchema,
  FingerprintRequestSchema,
  FingerprintResponseSchema,
  formatEnrollmentCode,
  groupChars,
  LoginOptionsRequestSchema,
  LoginOptionsResponseSchema,
  LoginVerifyRequestSchema,
  LoginVerifyResponseSchema,
  normalizeCodeInput,
  OkSchema,
  parseEnrollmentCode,
  PasskeyListSchema,
  PasskeyRegisterOptionsRequestSchema,
  PasskeyRegisterOptionsResponseSchema,
  PasskeyRegisterVerifyRequestSchema,
  PasskeyRegisterVerifyResponseSchema,
  RecoveryRequestSchema,
  RegistrarActionResponseSchema,
  RegistrarQueueSchema,
  RegistrationResponseJsonSchema,
  RegistryEventsResponseSchema,
  RegistryRequestSchema,
  RegistryResponseSchema,
  RejectRequestSchema,
  SessionViewSchema,
  StatesFpKeyFileSchema,
  StatewideIdSchema,
  SyncPageQuerySchema,
  UuidSchema,
  VIA_FOR_PURPOSE,
  VoterRegistrationViewSchema,
  CredentialEnrollViaSchema,
  EnrollmentPurposeSchema,
  APPLICATION_REGISTRATION_FORMAT,
  ApplicationReasonSchema,
  ApplicationRegistrationViewSchema,
  RECOVER_ACCOUNT_FORMAT,
  RecoverAccountResponseSchema,
  StateRejectReasonSchema,
  VOTER_REGISTRATIONS_FORMAT,
  VoterRegistrationsViewSchema,
  type IdentityInput,
} from '../src/index.js';

const K = 'A'.repeat(43); // canonical 32 bytes
const UUID = '0b7c6f1e-3a2d-4c5b-8e9f-1a2b3c4d5e6f';
const T0 = '2026-12-01T00:00:00.000Z';
const T1 = '2026-12-01T00:15:00.000Z';
const CRED = 'AAECAwQFBgcICQoLDA0ODw'; // 16 bytes
const SWID = '0123-4567-89AB-CDEF';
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

describe('codes', () => {
  it('crockfordFromRandomBytes maps each byte to alphabet[b & 31]', () => {
    assert.equal(CROCKFORD_ALPHABET.length, 32);
    assert.equal(crockfordFromRandomBytes(Uint8Array.from([0, 31, 32, 255, 10, 18])), '0Z0ZAJ');
    assert.equal(crockfordFromRandomBytes(new Uint8Array(0)), '');
  });

  it('groupChars', () => {
    assert.equal(groupChars('ABCDEFGHJKMN'), 'ABCD-EFGH-JKMN');
    assert.equal(groupChars('ABCDE', 2), 'AB-CD-E');
    assert.equal(groupChars(''), '');
  });

  it('normalizeCodeInput is forgiving and never throws', () => {
    assert.equal(normalizeCodeInput(' abcd-efgh jkmn '), 'ABCDEFGHJKMN');
    assert.equal(normalizeCodeInput('oOiIlL'), '001111');
    assert.equal(normalizeCodeInput('ＡＢ -cd'), 'ABCD'); // fullwidth, NBSP
    assert.equal(normalizeCodeInput(''), '');
    assert.equal(normalizeCodeInput(undefined as unknown as string), '');
  });

  it('parseEnrollmentCode / formatEnrollmentCode', () => {
    assert.equal(parseEnrollmentCode('abcd-efgh-jkmn'), 'ABCDEFGHJKMN');
    assert.equal(parseEnrollmentCode('ABCD EFGH JKMO'), 'ABCDEFGHJKM0');
    assert.equal(parseEnrollmentCode('ABCDEFGHJKMNP'), null); // 13 chars
    assert.equal(parseEnrollmentCode('ABCDEFGHJKMU'), null); // U is not in the alphabet
    assert.equal(parseEnrollmentCode('ABCD-EFGH-JK!N'), null);
    assert.equal(parseEnrollmentCode(''), null);
    assert.equal(formatEnrollmentCode('ABCDEFGHJKMN'), 'ABCD-EFGH-JKMN');
    assert.throws(() => formatEnrollmentCode('abcd'), RangeError);
    ok(EnrollmentCodeSchema, formatEnrollmentCode('0123456789AB'));
    bad(EnrollmentCodeSchema, '0123456789AB');
    bad(EnrollmentCodeSchema, 'ABCD-EFGH-JKMU');
  });

  it('a random 12-byte draw always yields a valid code', () => {
    for (let i = 0; i < 50; i++) {
      const bytes = crypto.getRandomValues(new Uint8Array(12));
      const canonical = crockfordFromRandomBytes(bytes);
      assert.equal(parseEnrollmentCode(canonical), canonical);
      ok(EnrollmentCodeSchema, formatEnrollmentCode(canonical));
      ok(
        StatewideIdSchema,
        groupChars(crockfordFromRandomBytes(crypto.getRandomValues(new Uint8Array(16)))),
      );
    }
  });

  it('StatewideIdSchema', () => {
    ok(StatewideIdSchema, SWID);
    bad(StatewideIdSchema, '0123-4567-89AB');
    bad(StatewideIdSchema, '0123-4567-89AB-CDEI');
    bad(StatewideIdSchema, '0123456789ABCDEF');
  });
});

describe('primitives and enums', () => {
  it('UuidSchema', () => {
    ok(UuidSchema, crypto.randomUUID());
    ok(UuidSchema, UUID);
    bad(UuidSchema, 'not-a-uuid');
    bad(UuidSchema, '');
  });

  it('every enrollment purpose maps to a board via', () => {
    for (const p of EnrollmentPurposeSchema.options)
      ok(CredentialEnrollViaSchema, VIA_FOR_PURPOSE[p]);
  });

  it('StatesFpKeyFileSchema', () => {
    const file = {
      format: 'vs-states-fp-key/v1',
      algorithm: 'HMAC-SHA256',
      secretKey: K,
      createdAt: T0,
    };
    ok(StatesFpKeyFileSchema, file);
    bad(StatesFpKeyFileSchema, { ...file, secretKey: 'short' });
    bad(StatesFpKeyFileSchema, { ...file, tierId: 'aurora' });
  });
});

const registrationResponse = {
  id: CRED,
  rawId: CRED,
  type: 'public-key',
  response: {
    clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uY3JlYXRlIn0',
    attestationObject: 'o2NmbXRkbm9uZQ',
    transports: ['internal'],
    publicKeyAlgorithm: -7,
  },
  clientExtensionResults: {},
};
const authenticationResponse = {
  id: CRED,
  rawId: CRED,
  type: 'public-key',
  response: {
    clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uZ2V0In0',
    authenticatorData: 'A'.repeat(50),
    signature: 'MEUCIQ',
    userHandle: K,
  },
  authenticatorAttachment: 'platform',
  clientExtensionResults: {},
};
const session = {
  role: 'voter',
  countyId: 'pine',
  label: 'pine-voter-7kq2m9xd',
  createdAt: T0,
  expiresAt: T1,
  idleExpiresAt: T1,
};
const regApp = {
  applicationId: UUID,
  countyId: 'pine',
  status: 'registered',
  reason: null,
  identity,
  statewideId: SWID,
  submittedAt: T0,
  updatedAt: T1,
  decidedAt: T1,
  enrollment: { principalCreated: true, activePasskeys: 0, activeCodeExpiresAt: T1 },
};

describe('auth wire shapes', () => {
  it('samples parse', () => {
    ok(PasskeyRegisterOptionsRequestSchema, { enrollmentCode: 'abcd-efgh-jkmn' });
    ok(PasskeyRegisterOptionsRequestSchema, {});
    ok(PasskeyRegisterOptionsResponseSchema, {
      challengeId: UUID,
      role: 'voter',
      via: 'enrollment_code',
      options: {
        challenge: K,
        rp: { name: 'Pine County', id: 'localhost' },
        user: { id: K, name: 'pine-voter-7kq2m9xd', displayName: 'Pine County voter' },
        pubKeyCredParams: [{ type: 'public-key', alg: -8 }],
        timeout: 120_000,
      },
    });
    ok(PasskeyRegisterVerifyRequestSchema, { challengeId: UUID, response: registrationResponse });
    ok(PasskeyRegisterVerifyResponseSchema, {
      credentialId: CRED,
      role: 'registrar',
      via: 'bootstrap_code',
      boardSeq: 1,
    });
    ok(LoginOptionsRequestSchema, {});
    ok(LoginOptionsResponseSchema, {
      challengeId: UUID,
      options: { challenge: K, rpId: 'localhost', userVerification: 'required' },
    });
    ok(LoginVerifyRequestSchema, { challengeId: UUID, response: authenticationResponse });
    ok(LoginVerifyResponseSchema, { token: K, session });
    ok(SessionViewSchema, session);
    ok(PasskeyListSchema, {
      passkeys: [
        {
          credentialId: CRED,
          createdAt: T0,
          lastUsedAt: null,
          deviceType: 'singleDevice',
          backedUp: false,
          transports: [],
        },
      ],
    });
    ok(EmptyRequestSchema, {});
    ok(OkSchema, { ok: true });
  });

  it('browser responses: unknown keys are stripped, not rejected', () => {
    const r = RegistrationResponseJsonSchema.parse({ ...registrationResponse, extra: 1 });
    assert.equal('extra' in r, false);
    ok(AuthenticationResponseJsonSchema, { ...authenticationResponse, somethingNew: true });
  });

  it('rejections', () => {
    bad(PasskeyRegisterOptionsRequestSchema, { enrollmentCode: '' });
    bad(PasskeyRegisterOptionsRequestSchema, { enrollmentCode: 'x'.repeat(33) });
    bad(PasskeyRegisterOptionsRequestSchema, { token: 'x' });
    bad(RegistrationResponseJsonSchema, { ...registrationResponse, id: 'short' });
    bad(RegistrationResponseJsonSchema, { ...registrationResponse, type: 'password' });
    bad(AuthenticationResponseJsonSchema, {
      ...authenticationResponse,
      response: { ...authenticationResponse.response, authenticatorData: 'A'.repeat(49) },
    });
    bad(LoginVerifyRequestSchema, { challengeId: 'x', response: authenticationResponse });
    bad(LoginOptionsRequestSchema, { username: 'x' });
    bad(LoginVerifyResponseSchema, { token: 'short', session });
    bad(SessionViewSchema, { ...session, role: 'root' });
    bad(SessionViewSchema, { ...session, label: 'Ada Lovelace' });
    bad(PasskeyListSchema, {
      passkeys: Array.from({ length: 11 }, () => ({
        credentialId: CRED,
        createdAt: T0,
        lastUsedAt: null,
        deviceType: 'singleDevice',
        backedUp: false,
        transports: [],
      })),
    });
    bad(EmptyRequestSchema, { a: 1 });
    bad(OkSchema, { ok: false });
  });
});

describe('registration wire shapes', () => {
  it('samples parse', () => {
    ok(ApplicationRequestSchema, { countyId: 'pine', identity });
    ok(ApplicationCreatedSchema, {
      applicationId: UUID,
      countyId: 'pine',
      status: 'submitted',
      statusToken: K,
      submittedAt: T0,
    });
    ok(ApplicationStatusViewSchema, {
      applicationId: UUID,
      countyId: 'pine',
      status: 'rejected',
      reason: 'dmv_no_match',
      submittedAt: T0,
      updatedAt: T1,
    });
    ok(RegistrarQueueSchema, {
      countyId: 'pine',
      submitted: [{ ...regApp, status: 'submitted', statewideId: null, decidedAt: null }],
      recent: [regApp],
    });
    ok(RejectRequestSchema, { reason: 'identity_not_verified' });
    ok(RecoveryRequestSchema, { identityReverified: true });
    ok(RegistrarActionResponseSchema, {
      application: regApp,
      enrollmentCode: { code: 'ABCD-EFGH-JKMN', expiresAt: T1, purpose: 'initial' },
      stateContacted: true,
    });
    ok(RegistrarActionResponseSchema, {
      application: regApp,
      enrollmentCode: null,
      stateContacted: false,
    });
    ok(VoterRegistrationViewSchema, {
      countyId: 'pine',
      applicationId: UUID,
      status: 'pending_review',
      reason: 'cross_state_match',
      statewideId: SWID,
    });
    ok(DmvVerifyRequestSchema, { countyId: 'pine', identity });
    ok(DmvVerifyResponseSchema, { result: 'no_match' });
    ok(RegistryRequestSchema, {
      countyId: 'pine',
      applicationId: UUID,
      identity,
      registrationYear: 2026,
    });
    ok(RegistryResponseSchema, {
      applicationId: UUID,
      status: 'rejected',
      statewideId: null,
      reason: 'already_registered',
    });
    ok(RegistryResponseSchema, {
      applicationId: UUID,
      status: 'pending_review',
      statewideId: SWID,
      reason: 'same_name_and_dob',
    });
    ok(RegistryEventsResponseSchema, {
      stateId: 'aurora',
      countyId: 'pine',
      events: [
        {
          id: 1,
          countyId: 'pine',
          applicationId: UUID,
          statewideId: SWID,
          status: 'pending_federal',
          reason: null,
          at: T0,
        },
        {
          id: 2,
          countyId: 'pine',
          applicationId: UUID,
          statewideId: SWID,
          status: 'pending_review',
          reason: 'cross_state_match',
          at: T1,
        },
      ],
    });
    ok(FingerprintRequestSchema, {
      stateId: 'aurora',
      statewideId: SWID,
      fp: K,
      keyCheck: K,
      registrationYear: 2026,
    });
    ok(FingerprintResponseSchema, { statewideId: SWID, status: 'duplicate' });
    ok(FingerprintFlagsResponseSchema, {
      stateId: 'aurora',
      flags: [{ id: 3, statewideId: SWID, matchedStateId: 'borealis', at: T0 }],
    });
  });

  it('status / reason consistency in the discriminated unions', () => {
    bad(RegistryResponseSchema, {
      applicationId: UUID,
      status: 'registered',
      statewideId: SWID,
      reason: 'same_name_and_dob',
    });
    bad(RegistryResponseSchema, {
      applicationId: UUID,
      status: 'rejected',
      statewideId: SWID,
      reason: 'dmv_no_match',
    });
    bad(RegistryResponseSchema, {
      applicationId: UUID,
      status: 'pending_federal',
      statewideId: null,
      reason: null,
    });
    bad(RegistryEventsResponseSchema, {
      stateId: 'aurora',
      countyId: 'pine',
      events: [
        {
          id: 1,
          countyId: 'pine',
          applicationId: UUID,
          statewideId: SWID,
          status: 'rejected',
          reason: null,
          at: T0,
        },
      ],
    });
  });

  it('rejections', () => {
    bad(ApplicationRequestSchema, { countyId: 'Pine', identity });
    bad(ApplicationRequestSchema, { countyId: 'pine', identity: { ...identity, ssn4: '1' } });
    bad(ApplicationRequestSchema, { countyId: 'pine', identity, extra: 1 });
    bad(RejectRequestSchema, { reason: 'dmv_no_match' }); // state reasons are not the registrar's
    bad(RecoveryRequestSchema, { identityReverified: false });
    bad(RecoveryRequestSchema, {});
    // The public status view and the voter view never carry PII.
    bad(ApplicationStatusViewSchema, {
      applicationId: UUID,
      countyId: 'pine',
      status: 'submitted',
      reason: null,
      submittedAt: T0,
      updatedAt: T0,
      identity,
    });
    // Federal never receives PII.
    bad(FingerprintRequestSchema, {
      stateId: 'aurora',
      statewideId: SWID,
      fp: K,
      keyCheck: K,
      identity,
    });
    bad(FingerprintRequestSchema, { stateId: 'aurora', statewideId: SWID, fp: K });
    bad(FingerprintRequestSchema, {
      stateId: 'aurora',
      statewideId: SWID,
      fp: 'short',
      keyCheck: K,
    });
  });

  it('SyncPageQuerySchema coerces and defaults', () => {
    assert.deepEqual(SyncPageQuerySchema.parse({}), { after: 0, limit: 200 });
    assert.deepEqual(SyncPageQuerySchema.parse({ after: '5', limit: '500' }), {
      after: 5,
      limit: 500,
    });
    bad(SyncPageQuerySchema, { limit: '501' });
    bad(SyncPageQuerySchema, { after: '-1' });
    bad(SyncPageQuerySchema, { after: '1.5' });
    bad(SyncPageQuerySchema, { after: 'x' });
    bad(SyncPageQuerySchema, { other: '1' });
  });
});

// Phase 5a: registration per year.
describe('registration per year (Phase 5a)', () => {
  const view = {
    format: APPLICATION_REGISTRATION_FORMAT,
    applicationId: UUID,
    countyId: 'pine',
    registrationYear: 2027,
    status: 'registered',
    reason: null,
    account: 'renewal',
    passkeyEnrolled: true,
    submittedAt: T0,
    updatedAt: T1,
  };
  it('the new reason registration_year_passed', () => {
    assert.ok(StateRejectReasonSchema.options.includes('registration_year_passed'));
    assert.ok(ApplicationReasonSchema.options.includes('registration_year_passed'));
    ok(ApplicationStatusViewSchema, {
      applicationId: UUID,
      countyId: 'pine',
      status: 'rejected',
      reason: 'registration_year_passed',
      submittedAt: T0,
      updatedAt: T1,
    });
    ok(RegistryResponseSchema, {
      applicationId: UUID,
      status: 'rejected',
      statewideId: null,
      reason: 'registration_year_passed',
    });
  });
  it('the application request: the year is optional (the old site sends none)', () => {
    ok(ApplicationRequestSchema, { countyId: 'pine', identity });
    ok(ApplicationRequestSchema, { countyId: 'pine', identity, registrationYear: 2027 });
    bad(ApplicationRequestSchema, { countyId: 'pine', identity, registrationYear: 1999 });
    bad(ApplicationRequestSchema, { countyId: 'pine', identity, registrationYear: '2027' });
  });
  it('the tier-to-tier requests need the year', () => {
    bad(RegistryRequestSchema, { countyId: 'pine', applicationId: UUID, identity });
    bad(FingerprintRequestSchema, { stateId: 'aurora', statewideId: SWID, fp: K, keyCheck: K });
    bad(FingerprintRequestSchema, {
      stateId: 'aurora',
      statewideId: SWID,
      fp: K,
      keyCheck: K,
      registrationYear: 2027.5,
    });
  });
  it('GET /applications/:id/registration: account and passkeyEnrolled go together', () => {
    ok(ApplicationRegistrationViewSchema, view);
    ok(ApplicationRegistrationViewSchema, { ...view, account: 'new', passkeyEnrolled: false });
    ok(ApplicationRegistrationViewSchema, {
      ...view,
      status: 'pending_review',
      reason: 'same_name_and_dob',
    });
    ok(ApplicationRegistrationViewSchema, {
      ...view,
      status: 'submitted',
      account: null,
      passkeyEnrolled: null,
    });
    bad(ApplicationRegistrationViewSchema, { ...view, passkeyEnrolled: null });
    bad(ApplicationRegistrationViewSchema, { ...view, account: null });
    bad(ApplicationRegistrationViewSchema, { ...view, status: 'approved' }); // account shown
    bad(ApplicationRegistrationViewSchema, { ...view, identity }); // never PII
    bad(ApplicationRegistrationViewSchema, { ...view, account: 'transfer' });
  });
  it('GET /voter/registrations: newest year first, at most 20', () => {
    const row = {
      applicationId: UUID,
      registrationYear: 2027,
      status: 'registered',
      reason: null,
      statewideId: SWID,
    };
    const doc = {
      format: VOTER_REGISTRATIONS_FORMAT,
      countyId: 'pine',
      currentYear: 2027,
      registrations: [row, { ...row, registrationYear: 2026 }],
    };
    ok(VoterRegistrationsViewSchema, doc);
    bad(VoterRegistrationsViewSchema, { ...doc, registrations: Array(21).fill(row) });
    bad(VoterRegistrationsViewSchema, { ...doc, registrations: [{ ...row, identity }] });
  });
  it('recover-account: a code exactly unless revoked_held; no PII', () => {
    const code = { code: 'ABCD-EFGH-JKMN', expiresAt: T1, purpose: 'recovery' };
    const r = {
      format: RECOVER_ACCOUNT_FORMAT,
      applicationId: UUID,
      countyId: 'pine',
      registrationYear: 2027,
      outcome: 'recovered',
      enrollmentCode: code,
    };
    ok(RecoverAccountResponseSchema, r);
    ok(RecoverAccountResponseSchema, {
      ...r,
      outcome: 'code_issued',
      enrollmentCode: { ...code, purpose: 'initial' },
    });
    ok(RecoverAccountResponseSchema, { ...r, outcome: 'revoked_held', enrollmentCode: null });
    bad(RecoverAccountResponseSchema, { ...r, enrollmentCode: null });
    bad(RecoverAccountResponseSchema, { ...r, outcome: 'revoked_held' });
    bad(RecoverAccountResponseSchema, { ...r, identity });
    bad(RecoverAccountResponseSchema, { ...r, recoveredApplicationId: UUID });
  });
});
