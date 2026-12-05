// web/src/lib/enroll.ts (site restructure A6; the enrollment passphrase): a malformed code is
// refused before any request; a lower-case, spaced code is sent formatted; the device's passkey
// creator gets the tier's options; the verify call gets the challenge id and the created response;
// API errors propagate unchanged. A voter's code asks the county first: not required (or a 404 from
// a server before the passphrase) -> the code alone; required -> the prover, then the options with
// its proof; required with no passphrase -> PassphraseNeededError after only the challenge call;
// an answer for another county is refused. Staff codes never ask. The stage lines' marks.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  PASSPHRASE_CHALLENGE_FORMAT,
  PASSPHRASE_KDF,
  type PasskeyRegisterOptionsResponse,
  type PasskeyRegisterVerifyResponse,
  type PassphraseChallengeRequired,
  type PassphraseChallengeResponse,
  type PassphraseProof,
  type RegistrationResponseJson,
  type WebAuthnCreationOptionsJson,
} from '@vs/shared';
import { ApiError, type RegisterOptionsAuth } from '../src/lib/api.js';
import {
  ChallengeCountyError,
  codeNeedsPassphrase,
  ENROLLMENT_CODE_FORMAT_MESSAGE,
  EnrollmentCodeFormatError,
  enrollSteps,
  enrollWithCode,
  keepPassphraseAfterFailure,
  NO_PROVER,
  PassphraseNeededError,
  type EnrollOptions,
  type EnrollStage,
  type ProveTask,
} from '../src/lib/enroll.js';
import { describeError } from '../src/lib/messages.js';

const CHALLENGE = 'challenge-1';
const OPTIONS = {
  challenge: 'abc',
  rp: { name: 'test' },
} as unknown as WebAuthnCreationOptionsJson;
const CREATED = { id: 'cred', type: 'public-key' } as unknown as RegistrationResponseJson;
const VERIFIED = { role: 'voter', boardSeq: 3 } as unknown as PasskeyRegisterVerifyResponse;
const PROOF: PassphraseProof = {
  challengeId: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b',
  challenge: 'ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8',
  signature: 'A'.repeat(86),
};
const REQUIRED = (countyId = 'pine'): PassphraseChallengeRequired => ({
  format: PASSPHRASE_CHALLENGE_FORMAT,
  countyId,
  passphraseRequired: true,
  challengeId: PROOF.challengeId,
  challenge: PROOF.challenge,
  expiresAt: '2026-12-04T12:02:00.000Z',
  kdf: { ...PASSPHRASE_KDF, salt: 'AAECAwQFBgcICQoLDA0ODw' },
});
const NOT_REQUIRED = (countyId = 'pine'): PassphraseChallengeResponse => ({
  format: PASSPHRASE_CHALLENGE_FORMAT,
  countyId,
  passphraseRequired: false,
});

function stubApi(
  over: {
    options?: () => Promise<PasskeyRegisterOptionsResponse>;
    challenge?: () => Promise<PassphraseChallengeResponse>;
  } = {},
) {
  const calls: { kind: string; args: unknown[] }[] = [];
  const api = {
    passphraseChallenge: async (tierId: string, enrollmentCode: string) => {
      calls.push({ kind: 'challenge', args: [tierId, enrollmentCode] });
      if (over.challenge !== undefined) return over.challenge();
      return NOT_REQUIRED(tierId);
    },
    passkeyRegisterOptions: async (tierId: string, auth: RegisterOptionsAuth) => {
      calls.push({ kind: 'options', args: [tierId, auth] });
      if (over.options !== undefined) return over.options();
      return { challengeId: CHALLENGE, options: OPTIONS } as PasskeyRegisterOptionsResponse;
    },
    passkeyRegisterVerify: async (
      tierId: string,
      challengeId: string,
      response: RegistrationResponseJson,
    ) => {
      calls.push({ kind: 'verify', args: [tierId, challengeId, response] });
      return VERIFIED;
    },
  };
  return { api, calls };
}

const STAFF: EnrollOptions = { audience: 'staff', passphrase: null, prove: NO_PROVER };

function voter(over: Partial<EnrollOptions> = {}) {
  const proved: ProveTask[] = [];
  const stages: EnrollStage[] = [];
  const o: EnrollOptions = {
    audience: 'voter',
    passphrase: null,
    prove: async (task, onProgress) => {
      proved.push(task);
      onProgress(0.5);
      return PROOF;
    },
    onStage: (s) => stages.push(s),
    ...over,
  };
  return { o, proved, stages };
}

describe('enrollWithCode', () => {
  it('refuses a malformed code without any request or device prompt', async () => {
    for (const bad of [
      '',
      'ABCD',
      'ABCD-EFGH-JKM',
      'ABCD-EFGH-JKMN-P',
      'ABCD-EFGH-JKMN-PQR',
      'ABCD-EFGH-JKMN-PQRS-T',
      '!!!!-????-****',
    ]) {
      for (const o of [STAFF, voter().o]) {
        const { api, calls } = stubApi();
        let created = 0;
        await assert.rejects(
          enrollWithCode(
            api,
            'pine',
            bad,
            async () => {
              created++;
              return CREATED;
            },
            o,
          ),
          (err: unknown) => {
            assert.ok(err instanceof EnrollmentCodeFormatError);
            assert.equal(err.name, 'EnrollmentCodeFormatError');
            assert.equal(err.message, ENROLLMENT_CODE_FORMAT_MESSAGE);
            return true;
          },
          bad,
        );
        assert.equal(calls.length, 0);
        assert.equal(created, 0);
      }
    }
    assert.equal(
      ENROLLMENT_CODE_FORMAT_MESSAGE,
      'Enter the code exactly as you received it: 16 characters from a letter (XXXX-XXXX-XXXX-XXXX) or 12 from the office (XXXX-XXXX-XXXX).',
    );
  });

  it('staff: sends the code formatted (no challenge call), creates the passkey, then verifies', async () => {
    const { api, calls } = stubApi();
    const seen: WebAuthnCreationOptionsJson[] = [];
    const result = await enrollWithCode(
      api,
      'little-river',
      ' abcd efgh jkmn ',
      async (o) => {
        seen.push(o);
        return CREATED;
      },
      STAFF,
    );
    assert.equal(result, VERIFIED);
    assert.deepEqual(seen, [OPTIONS]);
    assert.deepEqual(calls, [
      { kind: 'options', args: ['little-river', { enrollmentCode: 'ABCD-EFGH-JKMN' }] },
      { kind: 'verify', args: ['little-river', CHALLENGE, CREATED] },
    ]);
  });

  it('voter, legacy code: asks the county, then the code alone (the prover never runs)', async () => {
    const { api, calls } = stubApi();
    const { o, proved, stages } = voter({ passphrase: 'ignored passphrase here' });
    const result = await enrollWithCode(api, 'pine', ' abcd efgh jkmn ', async () => CREATED, o);
    assert.equal(result, VERIFIED);
    assert.deepEqual(calls, [
      { kind: 'challenge', args: ['pine', 'ABCD-EFGH-JKMN'] },
      { kind: 'options', args: ['pine', { enrollmentCode: 'ABCD-EFGH-JKMN' }] },
      { kind: 'verify', args: ['pine', CHALLENGE, CREATED] },
    ]);
    assert.equal(proved.length, 0);
    assert.deepEqual(stages, ['challenge', 'options', 'passkey', 'verify']);
  });

  it('voter, a server before the passphrase (404): the code alone', async () => {
    const { api, calls } = stubApi({
      challenge: () => Promise.reject(new ApiError(404, 'not_found', 'no route')),
    });
    const { o, proved } = voter();
    assert.equal(
      await enrollWithCode(api, 'pine', 'ABCD-EFGH-JKMN', async () => CREATED, o),
      VERIFIED,
    );
    assert.deepEqual(
      calls.map((c) => c.kind),
      ['challenge', 'options', 'verify'],
    );
    assert.equal(proved.length, 0);
  });

  it('voter, required: the prover gets the passphrase, the answer and the canonical code', async () => {
    const challenge = REQUIRED();
    const { api, calls } = stubApi({ challenge: async () => challenge });
    const progress: number[] = [];
    const { o, proved, stages } = voter({
      passphrase: 'correct horse battery staple',
      onProgress: (f) => progress.push(f),
    });
    const code = 'abcd-efgh-jkmn-pqrs';
    assert.equal(await enrollWithCode(api, 'pine', code, async () => CREATED, o), VERIFIED);
    assert.deepEqual(proved, [
      {
        kind: 'prove',
        passphrase: 'correct horse battery staple',
        challenge,
        canonicalCode: 'ABCDEFGHJKMNPQRS',
      },
    ]);
    assert.deepEqual(calls, [
      { kind: 'challenge', args: ['pine', 'ABCD-EFGH-JKMN-PQRS'] },
      {
        kind: 'options',
        args: ['pine', { enrollmentCode: 'ABCD-EFGH-JKMN-PQRS', passphraseProof: PROOF }],
      },
      { kind: 'verify', args: ['pine', CHALLENGE, CREATED] },
    ]);
    assert.deepEqual(stages, ['challenge', 'passphrase', 'options', 'passkey', 'verify']);
    assert.deepEqual(progress, [0.5]);
  });

  it('voter, required with no passphrase: PassphraseNeededError after the challenge call only', async () => {
    for (const passphrase of [null, '', '   \t ']) {
      const { api, calls } = stubApi({ challenge: async () => REQUIRED() });
      const { o, proved } = voter({ passphrase });
      let created = 0;
      await assert.rejects(
        enrollWithCode(
          api,
          'pine',
          'ABCD-EFGH-JKMN-PQRS',
          async () => {
            created++;
            return CREATED;
          },
          o,
        ),
        PassphraseNeededError,
      );
      assert.deepEqual(
        calls.map((c) => c.kind),
        ['challenge'],
      );
      assert.equal(proved.length, 0);
      assert.equal(created, 0);
    }
  });

  it('refuses an answer for another county (nothing more is sent)', async () => {
    for (const answer of [REQUIRED('cedar'), NOT_REQUIRED('cedar')]) {
      const { api, calls } = stubApi({ challenge: async () => answer });
      const { o, proved } = voter({ passphrase: 'correct horse battery staple' });
      await assert.rejects(
        enrollWithCode(api, 'pine', 'ABCD-EFGH-JKMN-PQRS', async () => CREATED, o),
        ChallengeCountyError,
      );
      assert.deepEqual(
        calls.map((c) => c.kind),
        ['challenge'],
      );
      assert.equal(proved.length, 0);
    }
  });

  it('lets API, prover and device errors through unchanged', async () => {
    const refused = new ApiError(400, 'invalid_code', 'no');
    const { api, calls } = stubApi({ options: () => Promise.reject(refused) });
    await assert.rejects(
      enrollWithCode(api, 'pine', 'ABCD-EFGH-JKMN', async () => CREATED, STAFF),
      (e: unknown) => e === refused,
    );
    assert.equal(calls.length, 1);

    // The challenge refused (an invalid code): no options call.
    const challengeRefused = stubApi({ challenge: () => Promise.reject(refused) });
    await assert.rejects(
      enrollWithCode(
        challengeRefused.api,
        'pine',
        'ABCD-EFGH-JKMN-PQRS',
        async () => CREATED,
        voter({ passphrase: 'x y z w' }).o,
      ),
      (e: unknown) => e === refused,
    );
    assert.deepEqual(
      challengeRefused.calls.map((c) => c.kind),
      ['challenge'],
    );

    // A wrong passphrase: the county's generic answer comes back from the options call.
    const mismatch = new ApiError(
      400,
      'passphrase_mismatch',
      'That passphrase does not match this code',
    );
    const wrong = stubApi({
      challenge: async () => REQUIRED(),
      options: () => Promise.reject(mismatch),
    });
    await assert.rejects(
      enrollWithCode(
        wrong.api,
        'pine',
        'ABCD-EFGH-JKMN-PQRS',
        async () => CREATED,
        voter({ passphrase: 'not the right one' }).o,
      ),
      (e: unknown) => e === mismatch,
    );
    assert.equal(describeError(mismatch), 'That passphrase does not match this code.');

    const broken = new RangeError('bounds');
    const proverFails = stubApi({ challenge: async () => REQUIRED() });
    await assert.rejects(
      enrollWithCode(proverFails.api, 'pine', 'ABCD-EFGH-JKMN-PQRS', async () => CREATED, {
        ...voter().o,
        passphrase: 'correct horse battery staple',
        prove: () => Promise.reject(broken),
      }),
      (e: unknown) => e === broken,
    );
    assert.deepEqual(
      proverFails.calls.map((c) => c.kind),
      ['challenge'],
    );

    const cancelled = Object.assign(new Error('cancelled'), { name: 'NotAllowedError' });
    const second = stubApi();
    await assert.rejects(
      enrollWithCode(second.api, 'pine', 'ABCD-EFGH-JKMN', () => Promise.reject(cancelled), STAFF),
      (e: unknown) => e === cancelled,
    );
    assert.deepEqual(
      second.calls.map((c) => c.kind),
      ['options'],
    );
  });

  it('maps the passphrase error codes to their texts', () => {
    const texts: Record<string, string> = {
      invalid_code:
        'This enrollment code is not valid. It may be mistyped, already used, replaced by a newer code, expired (a code from a letter lasts 14 days, one from the office 15 minutes) or cancelled after 5 wrong passphrases. Ask your county registrar for a new one.',
      passphrase_mismatch: 'That passphrase does not match this code.',
      passphrase_required: 'This code needs the passphrase chosen when registering.',
      passphrase_challenge_invalid:
        "The county's one-time challenge expired or was already used. Please try again.",
      long_code_not_accepted:
        'This page is out of date for this registration. Reload the page and try again.',
      invalid_passphrase_key:
        'The county could not use the passphrase key this page made. Reload the page and try again.',
    };
    for (const [code, text] of Object.entries(texts)) {
      assert.equal(describeError(new ApiError(400, code, 'server text')), text, code);
    }
  });

  it('codeNeedsPassphrase: exactly the well-formed 16-character codes', () => {
    assert.equal(codeNeedsPassphrase('abcd efgh jkmn pqrs'), true);
    assert.equal(codeNeedsPassphrase('ABCD-EFGH-JKMN'), false);
    assert.equal(codeNeedsPassphrase('ABCD-EFGH-JKMN-PQR'), false);
    assert.equal(codeNeedsPassphrase(''), false);
  });
});

describe('enrollSteps (the visible checks of a passphrase enrollment)', () => {
  const marks = (stage: EnrollStage | 'done', failed = false) =>
    enrollSteps(stage, 'Pine County', failed).map((r) => r.mark);

  it('names each check, with the county', () => {
    assert.deepEqual(
      enrollSteps('challenge', 'Pine County', false).map((r) => r.label),
      [
        'Asked Pine County for a one-time challenge',
        'Checked your passphrase in this browser (Argon2id)',
        'Signed the challenge with your passphrase key',
        'Pine County verified the signature against the key stored with your application',
        'Passkey created',
      ],
    );
  });

  it('marks the steps from the stage reached', () => {
    assert.deepEqual(marks('challenge'), ['current', 'pending', 'pending', 'pending', 'pending']);
    assert.deepEqual(marks('passphrase'), ['done', 'current', 'pending', 'pending', 'pending']);
    assert.deepEqual(marks('options'), ['done', 'done', 'done', 'current', 'pending']);
    assert.deepEqual(marks('passkey'), ['done', 'done', 'done', 'done', 'current']);
    assert.deepEqual(marks('verify'), ['done', 'done', 'done', 'done', 'current']);
    assert.deepEqual(marks('done'), ['done', 'done', 'done', 'done', 'done']);
  });

  it('a wrong passphrase fails the county check; a cancelled device fails the passkey', () => {
    assert.deepEqual(marks('options', true), ['done', 'done', 'done', 'failed', 'pending']);
    assert.deepEqual(marks('passkey', true), ['done', 'done', 'done', 'done', 'failed']);
    assert.deepEqual(marks('passphrase', true), [
      'done',
      'failed',
      'pending',
      'pending',
      'pending',
    ]);
  });
});

describe('keepPassphraseAfterFailure (review PP-9: cleared after use)', () => {
  it('clears the passphrase once an attempt signed a proof with it, whatever failed next', () => {
    const failures: unknown[] = [
      new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError'),
      new ApiError(400, 'passphrase_challenge_invalid', 'spent'),
      new ApiError(429, 'rate_limited', 'slow down'),
      new ApiError(400, 'registration_failed', 'no'),
      new TypeError('Failed to fetch'),
      new Error('the passphrase check took too long'),
    ];
    for (const err of failures) assert.equal(keepPassphraseAfterFailure(true, err), false);
  });

  it('clears it when the county refused it or the code is dead, even before a proof', () => {
    assert.equal(
      keepPassphraseAfterFailure(false, new ApiError(400, 'passphrase_mismatch', 'x')),
      false,
    );
    assert.equal(keepPassphraseAfterFailure(false, new ApiError(400, 'invalid_code', 'x')), false);
  });

  it('keeps it only when it was never used (a failure before the proof)', () => {
    assert.equal(keepPassphraseAfterFailure(false, new ApiError(429, 'rate_limited', 'x')), true);
    assert.equal(keepPassphraseAfterFailure(false, new TypeError('Failed to fetch')), true);
    assert.equal(keepPassphraseAfterFailure(false, new PassphraseNeededError()), true);
  });
});
