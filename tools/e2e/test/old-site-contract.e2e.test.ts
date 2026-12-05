// The deployed site (2024e92) against the passphrase server (passphrase spec 6, 10): the old site
// sends the request bodies it always sent (no passphraseKey, no passphraseProof, no
// acceptLongCodes) and parses every answer with its bundled strict schemas, whose enrollment codes
// are 12 characters only. Each answer's key set must equal the 2024e92 key set and every code must
// be 12 characters; a registration filed by the new site (with a passphrase key) gives the old
// site's bodies a refusal it can show (409 long_code_not_accepted) or `enrollmentCode: null`, never
// a 16-character code. The /sim answers (my-code, check-in, recovery check-in, status) are pinned in
// tools/simulator/test/cluster.test.ts, next to the simulator they come from.
// Only ever runs on the throwaway `npm test` cluster.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { b64uToBytes, bytesToB64u, randomBytes } from '@vs/crypto/ledger';
import { passphraseKeyFor, provePassphrase } from '@vs/crypto/passphrase';
import { layoutOfCounty, regularIdentity } from '@vs/identities';
import {
  ApplicationCreatedSchema,
  ApplicationRegistrationViewSchema,
  ApplicationStatusViewSchema,
  LoginOptionsResponseSchema,
  LoginVerifyResponseSchema,
  parseEnrollmentCode,
  PASSPHRASE_KDF,
  PasskeyRegisterOptionsResponseSchema,
  PassphraseChallengeResponseSchema,
  RecoverAccountResponseSchema,
  RegistrarActionResponseSchema,
  RegistrarQueueSchema,
  type ApplicationCreated,
  type IdentityInput,
  type PassphraseKey,
} from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { VirtualAuthenticator } from '@vs/virtual-authenticator';
import {
  plainIdentity,
  RP_ID,
  startCluster,
  WEB_ORIGIN,
  type E2eCluster,
  type HttpResult,
} from '../src/harness.js';

type CreationOptions = Parameters<VirtualAuthenticator['createCredential']>[0];
type RequestOptions = Parameters<VirtualAuthenticator['getAssertion']>[0];

// The 2024e92 shared schemas' key sets (strict objects there).
const KEYS = {
  created: ['applicationId', 'countyId', 'status', 'statusToken', 'submittedAt'],
  status: ['applicationId', 'countyId', 'reason', 'status', 'submittedAt', 'updatedAt'],
  registration: [
    'account',
    'applicationId',
    'countyId',
    'format',
    'passkeyEnrolled',
    'reason',
    'registrationYear',
    'status',
    'submittedAt',
    'updatedAt',
  ],
  options: ['challengeId', 'options', 'role', 'via'],
  verify: ['boardSeq', 'credentialId', 'role', 'via'],
  action: ['application', 'enrollmentCode', 'stateContacted'],
  code: ['code', 'expiresAt', 'purpose'],
  application: [
    'applicationId',
    'countyId',
    'decidedAt',
    'enrollment',
    'identity',
    'reason',
    'statewideId',
    'status',
    'submittedAt',
    'updatedAt',
  ],
  enrollment: ['activeCodeExpiresAt', 'activePasskeys', 'principalCreated'],
  recoverAccount: [
    'applicationId',
    'countyId',
    'enrollmentCode',
    'format',
    'outcome',
    'registrationYear',
  ],
  error: ['error', 'message'],
} as const;
// The old site's EnrollmentCodeSchema (12 characters only).
const OLD_CODE_RE = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

let c: E2eCluster;
let registrarVa: VirtualAuthenticator | null = null;

function keysOf(value: unknown): string[] {
  assert.ok(value !== null && typeof value === 'object', JSON.stringify(value));
  return Object.keys(value).sort();
}

function expectKeys(value: unknown, expected: readonly string[], what: string): void {
  assert.deepEqual(keysOf(value), [...expected], `${what}: ${JSON.stringify(value)}`);
}

function expectError(res: HttpResult, status: number, error: string): void {
  assert.equal(res.status, status, JSON.stringify(res.body));
  assert.equal((res.body as { error?: string }).error, error);
  expectKeys(res.body, KEYS.error, `${error} answer`);
}

function expectOk(res: HttpResult, status = 200): void {
  assert.equal(res.status, status, JSON.stringify(res.body));
}

function pineIdentity(index: number): IdentityInput {
  return plainIdentity(regularIdentity(layoutOfCounty(c.cfg, 'pine'), 'pine', index));
}

/** An old-site registrar action answer: the 2024e92 keys, and a 12-character code if any. */
function expectOldAction(res: HttpResult, what: string): { code: string | null } {
  expectOk(res);
  expectKeys(res.body, KEYS.action, what);
  const body = res.body as {
    application: { enrollment: unknown };
    enrollmentCode: { code: string } | null;
  };
  expectKeys(body.application, KEYS.application, `${what}.application`);
  expectKeys(body.application.enrollment, KEYS.enrollment, `${what}.application.enrollment`);
  RegistrarActionResponseSchema.parse(res.body);
  if (body.enrollmentCode === null) return { code: null };
  expectKeys(body.enrollmentCode, KEYS.code, `${what}.enrollmentCode`);
  assert.match(body.enrollmentCode.code, OLD_CODE_RE, `${what}: a 12-character code`);
  return { code: body.enrollmentCode.code };
}

async function oldApply(identity: IdentityInput): Promise<ApplicationCreated> {
  // The 2024e92 body: countyId and identity only.
  const res = await c.request('pine', 'POST', '/applications', {
    body: { countyId: 'pine', identity },
  });
  expectOk(res, 201);
  expectKeys(res.body, KEYS.created, 'apply');
  return ApplicationCreatedSchema.parse(res.body);
}

async function oldViews(app: ApplicationCreated): Promise<void> {
  const status = await c.request('pine', 'GET', `/applications/${app.applicationId}/status`, {
    token: app.statusToken,
  });
  expectOk(status);
  expectKeys(status.body, KEYS.status, 'status');
  ApplicationStatusViewSchema.parse(status.body);
  const registration = await c.request(
    'pine',
    'GET',
    `/applications/${app.applicationId}/registration`,
    { token: app.statusToken },
  );
  expectOk(registration);
  expectKeys(registration.body, KEYS.registration, 'registration');
  ApplicationRegistrationViewSchema.parse(registration.body);
}

/** The old site's /vote/enroll: options with the code alone, then verify. */
async function oldEnroll(va: VirtualAuthenticator, code: string): Promise<void> {
  const res = await c.request('pine', 'POST', '/passkeys/register/options', {
    body: { enrollmentCode: code },
  });
  expectOk(res);
  expectKeys(res.body, KEYS.options, 'options');
  const options = PasskeyRegisterOptionsResponseSchema.parse(res.body);
  const verified = await c.request('pine', 'POST', '/passkeys/register/verify', {
    body: {
      challengeId: options.challengeId,
      response: va.createCredential(options.options as unknown as CreationOptions),
    },
  });
  expectOk(verified);
  expectKeys(verified.body, KEYS.verify, 'verify');
}

async function loginAttempt(tierId: string, va: VirtualAuthenticator): Promise<HttpResult> {
  const optionsRes = await c.request(tierId, 'POST', '/login/options', { body: {} });
  expectOk(optionsRes);
  const options = LoginOptionsResponseSchema.parse(optionsRes.body);
  return c.request(tierId, 'POST', '/login/verify', {
    body: {
      challengeId: options.challengeId,
      response: va.getAssertion(options.options as unknown as RequestOptions),
    },
  });
}

async function login(tierId: string, va: VirtualAuthenticator): Promise<string> {
  const res = await loginAttempt(tierId, va);
  expectOk(res);
  return LoginVerifyResponseSchema.parse(res.body).token;
}

async function registrarToken(): Promise<string> {
  if (registrarVa === null) {
    const { code } = await c.bootstrapRegistrar('pine');
    assert.match(code, OLD_CODE_RE, 'bootstrap codes stay 12 characters');
    registrarVa = new VirtualAuthenticator({ origin: WEB_ORIGIN, rpId: RP_ID });
    await oldEnroll(registrarVa, code);
  }
  return login('pine', registrarVa);
}

async function registrarPost(
  applicationId: string,
  action: 'approve' | 'enrollment-code' | 'recovery' | 'recover-account',
  body: unknown,
): Promise<HttpResult> {
  return c.request('pine', 'POST', `/registrar/applications/${applicationId}/${action}`, {
    body,
    token: await registrarToken(),
  });
}

/** What the new site files: a passphrase key (Argon2id at the full parameters). */
async function newSiteKey(passphrase: string): Promise<PassphraseKey> {
  const salt = randomBytes(16);
  const pk = await passphraseKeyFor(passphrase, salt, PASSPHRASE_KDF, { mode: 'sync' });
  return { publicKey: bytesToB64u(pk), kdf: { ...PASSPHRASE_KDF, salt: bytesToB64u(salt) } };
}

describe(
  'the deployed (2024e92) site against the passphrase server',
  { skip: underHarness() ? false : 'npm test only' },
  () => {
    before(
      async () => {
        c = await startCluster();
      },
      { timeout: 120_000 },
    );
    after(async () => {
      await c?.close();
    });

    test('a legacy registration end to end with the old bodies: unchanged answers, 12-character codes', async () => {
      const app = await oldApply(pineIdentity(40));
      await oldViews(app);

      const approved = expectOldAction(
        await registrarPost(app.applicationId, 'approve', {}),
        'approve',
      );
      assert.ok(approved.code);
      // A second code (the registrar's "new code"): the old body, a 12-character code.
      const reissued = expectOldAction(
        await registrarPost(app.applicationId, 'enrollment-code', {}),
        'enrollment-code',
      );
      assert.ok(reissued.code);
      // The old site never asks for a challenge: the code alone enrolls.
      const phone = new VirtualAuthenticator({ origin: WEB_ORIGIN, rpId: RP_ID });
      await oldEnroll(phone, reissued.code);
      await login('pine', phone);
      await oldViews(app);

      // The registrar's older recovery route: the old body, a 12-character recovery code.
      const recovered = expectOldAction(
        await registrarPost(app.applicationId, 'recovery', { identityReverified: true }),
        'recovery',
      );
      assert.ok(recovered.code);
      const fresh = new VirtualAuthenticator({ origin: WEB_ORIGIN, rpId: RP_ID });
      await oldEnroll(fresh, recovered.code);
      await login('pine', fresh);

      // "Lost your passkey?" as the old simulator calls it: a fresh application without a key.
      const again = await oldApply(pineIdentity(40));
      const res = await registrarPost(again.applicationId, 'recover-account', {
        identityReverified: true,
      });
      expectOk(res);
      expectKeys(res.body, KEYS.recoverAccount, 'recover-account');
      const parsed = RecoverAccountResponseSchema.parse(res.body);
      assert.equal(parsed.outcome, 'recovered');
      assert.ok(parsed.enrollmentCode);
      expectKeys(parsed.enrollmentCode, KEYS.code, 'recover-account.enrollmentCode');
      assert.match(parsed.enrollmentCode.code, OLD_CODE_RE);
      const third = new VirtualAuthenticator({ origin: WEB_ORIGIN, rpId: RP_ID });
      await oldEnroll(third, parsed.enrollmentCode.code);

      // The registrar queue parses with the strict schema.
      const queue = await c.request('pine', 'GET', '/registrar/queue', {
        token: await registrarToken(),
      });
      expectOk(queue);
      RegistrarQueueSchema.parse(queue.body);
    });

    test("a new site's registration (with a passphrase key) never gives the old site a 16-character code", async () => {
      const key = await newSiteKey('granite willow ember finch');
      const res = await c.request('pine', 'POST', '/applications', {
        body: { countyId: 'pine', identity: pineIdentity(41), passphraseKey: key },
      });
      expectOk(res, 201);
      expectKeys(res.body, KEYS.created, 'apply with a key');
      const app = ApplicationCreatedSchema.parse(res.body);
      await oldViews(app);

      // The old registrar page approves: registered, but no principal and no code.
      const approved = expectOldAction(
        await registrarPost(app.applicationId, 'approve', {}),
        'approve',
      );
      assert.equal(approved.code, null);
      const rows = await c.sql<{ status: string; principal_id: string | null }>(
        'pine',
        'SELECT status, principal_id FROM applications WHERE id = $1',
        [app.applicationId],
      );
      assert.deepEqual(rows, [{ status: 'registered', principal_id: null }]);
      // Its "new code" button: a refusal with text, nothing written.
      expectError(
        await registrarPost(app.applicationId, 'enrollment-code', {}),
        409,
        'long_code_not_accepted',
      );
      const principal = await c.sql<{ principal_id: string | null }>(
        'pine',
        'SELECT principal_id FROM applications WHERE id = $1',
        [app.applicationId],
      );
      assert.deepEqual(principal, [{ principal_id: null }]);

      // The new site gets the letter and enrolls with the passphrase.
      const issued = await registrarPost(app.applicationId, 'enrollment-code', {
        acceptLongCodes: true,
      });
      expectOk(issued);
      const code = RegistrarActionResponseSchema.parse(issued.body).enrollmentCode?.code;
      assert.ok(code);
      assert.doesNotMatch(code, OLD_CODE_RE);
      // An old-site options call with that code alone: a refusal with text, not options.
      expectError(
        await c.request('pine', 'POST', '/passkeys/register/options', {
          body: { enrollmentCode: code },
        }),
        400,
        'passphrase_required',
      );
      const chRes = await c.request('pine', 'POST', '/passkeys/register/passphrase-challenge', {
        body: { enrollmentCode: code },
      });
      expectOk(chRes);
      const ch = PassphraseChallengeResponseSchema.parse(chRes.body);
      assert.ok(ch.passphraseRequired);
      const { salt, ...params } = ch.kdf;
      const canonicalCode = parseEnrollmentCode(code);
      assert.ok(canonicalCode);
      const signature = await provePassphrase(
        'granite willow ember finch',
        b64uToBytes(salt, 16),
        params,
        {
          countyId: ch.countyId,
          challengeId: ch.challengeId,
          challenge: b64uToBytes(ch.challenge, 32),
          expiresAtMs: Date.parse(ch.expiresAt),
          canonicalCode,
        },
        { mode: 'sync' },
      );
      const options = await c.request('pine', 'POST', '/passkeys/register/options', {
        body: {
          enrollmentCode: code,
          passphraseProof: {
            challengeId: ch.challengeId,
            challenge: ch.challenge,
            signature: bytesToB64u(signature),
          },
        },
      });
      expectOk(options);
      expectKeys(options.body, KEYS.options, 'options with a proof');
      const parsed = PasskeyRegisterOptionsResponseSchema.parse(options.body);
      const va = new VirtualAuthenticator({ origin: WEB_ORIGIN, rpId: RP_ID });
      const verified = await c.request('pine', 'POST', '/passkeys/register/verify', {
        body: {
          challengeId: parsed.challengeId,
          response: va.createCredential(parsed.options as unknown as CreationOptions),
        },
      });
      expectOk(verified);
      expectKeys(verified.body, KEYS.verify, 'verify after a proof');
      await login('pine', va);
      await oldViews(app);

      // The old site's recovery for this voter: refused before anything is revoked.
      expectError(
        await registrarPost(app.applicationId, 'recovery', { identityReverified: true }),
        409,
        'long_code_not_accepted',
      );
      await login('pine', va);
      // The old site's "Lost your passkey?" with a key-less fresh application: an in-person,
      // code-alone 12-character recovery code (passphrase spec 5.7).
      const again = await oldApply(pineIdentity(41));
      const rec = await registrarPost(again.applicationId, 'recover-account', {
        identityReverified: true,
      });
      expectOk(rec);
      expectKeys(rec.body, KEYS.recoverAccount, 'recover-account (key-less fresh application)');
      const recovered = RecoverAccountResponseSchema.parse(rec.body);
      assert.equal(recovered.outcome, 'recovered');
      assert.ok(recovered.enrollmentCode);
      assert.match(recovered.enrollmentCode.code, OLD_CODE_RE);
      await oldEnroll(
        new VirtualAuthenticator({ origin: WEB_ORIGIN, rpId: RP_ID }),
        recovered.enrollmentCode.code,
      );
      // The queue still parses (activeCodeExpiresAt may be 14 days ahead: the same type).
      const queue = await c.request('pine', 'GET', '/registrar/queue', {
        token: await registrarToken(),
      });
      expectOk(queue);
      RegistrarQueueSchema.parse(queue.body);
    });
  },
);
