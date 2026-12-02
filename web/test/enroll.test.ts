// web/src/lib/enroll.ts (site restructure A6): a malformed code is refused before any request; a
// lower-case, spaced code is sent formatted; the device's passkey creator gets the tier's options;
// the verify call gets the challenge id and the created response; API errors propagate unchanged.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  PasskeyRegisterOptionsResponse,
  PasskeyRegisterVerifyResponse,
  RegistrationResponseJson,
  WebAuthnCreationOptionsJson,
} from '@vs/shared';
import { ApiError, type RegisterOptionsAuth } from '../src/lib/api.js';
import {
  ENROLLMENT_CODE_FORMAT_MESSAGE,
  EnrollmentCodeFormatError,
  enrollWithCode,
} from '../src/lib/enroll.js';

const CHALLENGE = 'challenge-1';
const OPTIONS = {
  challenge: 'abc',
  rp: { name: 'test' },
} as unknown as WebAuthnCreationOptionsJson;
const CREATED = { id: 'cred', type: 'public-key' } as unknown as RegistrationResponseJson;
const VERIFIED = { role: 'voter', boardSeq: 3 } as unknown as PasskeyRegisterVerifyResponse;

function stubApi(over: { options?: () => Promise<PasskeyRegisterOptionsResponse> } = {}) {
  const calls: { kind: string; args: unknown[] }[] = [];
  const api = {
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

describe('enrollWithCode', () => {
  it('refuses a malformed code without any request or device prompt', async () => {
    for (const bad of ['', 'ABCD', 'ABCD-EFGH-JKM', 'ABCD-EFGH-JKMN-P', '!!!!-????-****']) {
      const { api, calls } = stubApi();
      let created = 0;
      await assert.rejects(
        enrollWithCode(api, 'pine', bad, async () => {
          created++;
          return CREATED;
        }),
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
    assert.equal(
      ENROLLMENT_CODE_FORMAT_MESSAGE,
      'Enter the 12-character code exactly as the registrar gave it (XXXX-XXXX-XXXX).',
    );
  });

  it('sends the code formatted, creates the passkey with the options, then verifies', async () => {
    const { api, calls } = stubApi();
    const seen: WebAuthnCreationOptionsJson[] = [];
    const result = await enrollWithCode(api, 'little-river', ' abcd efgh jkmn ', async (o) => {
      seen.push(o);
      return CREATED;
    });
    assert.equal(result, VERIFIED);
    assert.deepEqual(seen, [OPTIONS]);
    assert.deepEqual(calls, [
      { kind: 'options', args: ['little-river', { enrollmentCode: 'ABCD-EFGH-JKMN' }] },
      { kind: 'verify', args: ['little-river', CHALLENGE, CREATED] },
    ]);
  });

  it('lets API and device errors through unchanged', async () => {
    const refused = new ApiError(400, 'invalid_code', 'no');
    const { api, calls } = stubApi({ options: () => Promise.reject(refused) });
    await assert.rejects(
      enrollWithCode(api, 'pine', 'ABCD-EFGH-JKMN', async () => CREATED),
      (e: unknown) => e === refused,
    );
    assert.equal(calls.length, 1);

    const cancelled = Object.assign(new Error('cancelled'), { name: 'NotAllowedError' });
    const second = stubApi();
    await assert.rejects(
      enrollWithCode(second.api, 'pine', 'ABCD-EFGH-JKMN', () => Promise.reject(cancelled)),
      (e: unknown) => e === cancelled,
    );
    assert.deepEqual(
      second.calls.map((c) => c.kind),
      ['options'],
    );
  });
});
