// Phase 2 end to end (spec 13.3): the six demo tiers in this process with their real service
// options, the real AuthService, and the virtual authenticator for every passkey ceremony.
// Scenario numbers follow the spec; THREAT_MODEL ids are in the test names where they apply.
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { basename } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { bytesToB64u } from '@vs/crypto/ledger';
import {
  layoutOfCounty,
  moverIdentity,
  namesakeIdentity,
  regularIdentity,
  type FakeIdentity,
} from '@vs/identities';
import {
  ApplicationCreatedSchema,
  ApplicationStatusViewSchema,
  calendarYear,
  BoardPageSchema,
  LoginOptionsResponseSchema,
  LoginVerifyResponseSchema,
  PasskeyListSchema,
  PasskeyRegisterOptionsResponseSchema,
  PasskeyRegisterVerifyResponseSchema,
  RegistrarActionResponseSchema,
  RegistrarQueueSchema,
  SessionViewSchema,
  VoterRegistrationViewSchema,
  type ApplicationCreated,
  type IdentityInput,
  type LoginVerifyResponse,
  type PasskeyRegisterOptionsResponse,
  type PasskeyRegisterVerifyResponse,
  type RegistrarActionResponse,
} from '@vs/shared';
import { tierKeyPath } from '@vs/shared/node';
import { computeFingerprint } from '@vs/state/extension';
import { underHarness } from '@vs/test-harness/env';
import { VirtualAuthenticator, type CeremonyOverrides } from '@vs/virtual-authenticator';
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

const MINUTE = 60_000;

let c: E2eCluster;

// ---- small helpers ----

function newAuthenticator(): VirtualAuthenticator {
  return new VirtualAuthenticator({ origin: WEB_ORIGIN, rpId: RP_ID });
}

function expectError(res: HttpResult, status: number, error: string): void {
  assert.equal(
    res.status,
    status,
    `expected ${status} ${error}, got ${res.status} ${JSON.stringify(res.body)}`,
  );
  assert.equal((res.body as { error?: string }).error, error, JSON.stringify(res.body));
}

function expectOk(res: HttpResult, status = 200): void {
  assert.equal(res.status, status, JSON.stringify(res.body));
}

/** Every identity a test sends, so the privacy check can look for all of them on the boards. */
const usedIdentities: IdentityInput[] = [];

function person(i: FakeIdentity): IdentityInput {
  const plain = plainIdentity(i);
  usedIdentities.push(plain);
  return plain;
}

async function apply(countyId: string, identity: IdentityInput): Promise<ApplicationCreated> {
  const res = await c.request(countyId, 'POST', '/applications', { body: { countyId, identity } });
  expectOk(res, 201);
  return ApplicationCreatedSchema.parse(res.body);
}

async function statusOf(countyId: string, app: ApplicationCreated): Promise<string> {
  const res = await c.request(countyId, 'GET', `/applications/${app.applicationId}/status`, {
    token: app.statusToken,
  });
  expectOk(res);
  return ApplicationStatusViewSchema.parse(res.body).status;
}

async function registerOptions(
  countyId: string,
  input: { code: string } | { token: string },
): Promise<HttpResult> {
  return 'code' in input
    ? c.request(countyId, 'POST', '/passkeys/register/options', {
        body: { enrollmentCode: input.code },
      })
    : c.request(countyId, 'POST', '/passkeys/register/options', { body: {}, token: input.token });
}

async function registerOptionsOk(
  countyId: string,
  input: { code: string } | { token: string },
): Promise<PasskeyRegisterOptionsResponse> {
  const res = await registerOptions(countyId, input);
  expectOk(res);
  return PasskeyRegisterOptionsResponseSchema.parse(res.body);
}

function create(
  va: VirtualAuthenticator,
  options: PasskeyRegisterOptionsResponse,
  overrides?: CeremonyOverrides,
): ReturnType<VirtualAuthenticator['createCredential']> {
  return va.createCredential(options.options as unknown as CreationOptions, overrides);
}

function registerVerify(
  countyId: string,
  challengeId: string,
  response: unknown,
  token?: string,
): Promise<HttpResult> {
  return c.request(countyId, 'POST', '/passkeys/register/verify', {
    body: { challengeId, response },
    ...(token !== undefined ? { token } : {}),
  });
}

/** Enrollment with an enrollment code (or, with a token, the session flow); asserts success. */
async function enroll(
  countyId: string,
  va: VirtualAuthenticator,
  input: { code: string } | { token: string },
): Promise<PasskeyRegisterVerifyResponse> {
  const options = await registerOptionsOk(countyId, input);
  const res = await registerVerify(
    countyId,
    options.challengeId,
    create(va, options),
    'token' in input ? input.token : undefined,
  );
  expectOk(res);
  return PasskeyRegisterVerifyResponseSchema.parse(res.body);
}

async function loginAttempt(countyId: string, va: VirtualAuthenticator): Promise<HttpResult> {
  const optionsRes = await c.request(countyId, 'POST', '/login/options', { body: {} });
  expectOk(optionsRes);
  const options = LoginOptionsResponseSchema.parse(optionsRes.body);
  const response = va.getAssertion(options.options as unknown as RequestOptions);
  return c.request(countyId, 'POST', '/login/verify', {
    body: { challengeId: options.challengeId, response },
  });
}

async function login(countyId: string, va: VirtualAuthenticator): Promise<LoginVerifyResponse> {
  const res = await loginAttempt(countyId, va);
  expectOk(res);
  return LoginVerifyResponseSchema.parse(res.body);
}

const registrars = new Map<string, { token: string; principalId: string }>();

/** admin:bootstrap's code -> registrar passkey -> registrar session (once per county). */
async function registrarToken(countyId: string): Promise<string> {
  const known = registrars.get(countyId);
  if (known !== undefined) return known.token;
  const { principalId, code } = await c.bootstrapRegistrar(countyId);
  const va = newAuthenticator();
  const enrolled = await enroll(countyId, va, { code });
  assert.equal(enrolled.role, 'registrar');
  assert.equal(enrolled.via, 'bootstrap_code');
  const session = await login(countyId, va);
  assert.equal(session.session.role, 'registrar');
  assert.equal(session.session.countyId, countyId);
  registrars.set(countyId, { token: session.token, principalId });
  return session.token;
}

async function registrarPost(
  countyId: string,
  applicationId: string,
  action: 'approve' | 'reject' | 'enrollment-code' | 'recovery',
  body: unknown = {},
): Promise<HttpResult> {
  return c.request(countyId, 'POST', `/registrar/applications/${applicationId}/${action}`, {
    body,
    token: await registrarToken(countyId),
  });
}

async function registrarAction(
  countyId: string,
  applicationId: string,
  action: 'approve' | 'reject' | 'enrollment-code' | 'recovery',
  body: unknown = {},
): Promise<RegistrarActionResponse> {
  const res = await registrarPost(countyId, applicationId, action, body);
  expectOk(res);
  return RegistrarActionResponseSchema.parse(res.body);
}

function regular(countyId: string, index: number): FakeIdentity {
  return regularIdentity(layoutOfCounty(c.cfg, countyId), countyId, index);
}

function hex(bytes: Uint8Array | Buffer): string {
  return Buffer.from(bytes).toString('hex');
}

// Shared between scenarios: the scenario 1 voter (scenario 10 recovers it).
const voter1 = {
  applicationId: '',
  statewideId: '',
  phone: null as VirtualAuthenticator | null,
  laptop: null as VirtualAuthenticator | null,
  tokens: [] as string[],
};
let cedarRegularApplicationId = '';
let cedarUnenrolledApplicationId = '';

describe(
  'Phase 2 registration end to end',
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

    test('all six tiers run with the Phase 2 routes', async () => {
      for (const id of ['federal', 'aurora', 'borealis', 'pine', 'cedar', 'harbor']) {
        const res = await c.request(id, 'GET', '/health');
        expectOk(res);
        assert.equal((res.body as { tier: string }).tier, id);
      }
      // DMV seeded at both states by the post-migration hook (owner role).
      for (const id of ['aurora', 'borealis']) {
        const rows = await c.sql<{ n: string }>(id, 'SELECT count(*) AS n FROM dmv_records');
        assert.ok(Number(rows[0]?.n) > 0, `${id} has DMV records`);
      }
      // CORS: the dev web origin may call a county; nothing else gets a CORS grant.
      expectError(
        await c.request('pine', 'POST', '/applications', { body: {} }),
        400,
        'bad_request',
      );
      const cors = await fetch(`http://127.0.0.1:${c.tier('pine').port}/login/options`, {
        method: 'OPTIONS',
        headers: {
          origin: WEB_ORIGIN,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type',
        },
      });
      assert.equal(cors.status, 204);
      assert.equal(cors.headers.get('access-control-allow-origin'), WEB_ORIGIN);
      await cors.body?.cancel();
    });

    test('1. happy path (G1): apply, approve, enroll, log in, add a second passkey', async () => {
      const identity = person(regular('pine', 1));
      const app = await apply('pine', identity);
      assert.equal(await statusOf('pine', app), 'submitted');

      const token = await registrarToken('pine');
      const sessionRes = await c.request('pine', 'GET', '/session', { token });
      expectOk(sessionRes);
      assert.equal(SessionViewSchema.parse(sessionRes.body).role, 'registrar');

      const queueRes = await c.request('pine', 'GET', '/registrar/queue', { token });
      expectOk(queueRes);
      const queue = RegistrarQueueSchema.parse(queueRes.body);
      const queued = queue.submitted.find((a) => a.applicationId === app.applicationId);
      assert.ok(queued, 'the application is in the queue');
      assert.deepEqual(queued.identity, identity);
      assert.equal(queued.enrollment.principalCreated, false);

      const approved = await registrarAction('pine', app.applicationId, 'approve');
      assert.equal(approved.stateContacted, true);
      assert.equal(approved.application.status, 'registered');
      assert.equal(approved.application.reason, null);
      assert.ok(approved.application.statewideId);
      assert.ok(approved.enrollmentCode, 'a registered voter gets a code');
      assert.equal(approved.enrollmentCode.purpose, 'initial');
      assert.equal(approved.application.enrollment.principalCreated, true);
      assert.equal(approved.application.enrollment.activePasskeys, 0);
      const statewideId = approved.application.statewideId;

      // The voter enrolls a passkey with the code, then logs in (enrollment does not log in).
      const phone = newAuthenticator();
      const enrolled = await enroll('pine', phone, { code: approved.enrollmentCode.code });
      assert.equal(enrolled.role, 'voter');
      assert.equal(enrolled.via, 'enrollment_code');
      const session = await login('pine', phone);
      assert.equal(session.session.role, 'voter');
      assert.equal(session.session.countyId, 'pine');

      const viewRes = await c.request('pine', 'GET', '/voter/registration', {
        token: session.token,
      });
      expectOk(viewRes);
      const view = VoterRegistrationViewSchema.parse(viewRes.body);
      assert.equal(view.status, 'registered');
      assert.equal(view.statewideId, statewideId);
      assert.equal(view.applicationId, app.applicationId);

      // Aurora's registry holds it; federal holds (aurora, statewideId) with the keyed fingerprint.
      const reg = await c.sql<{ status: string; county_id: string; application_id: string }>(
        'aurora',
        'SELECT status, county_id, application_id FROM registrations WHERE statewide_id = $1',
        [statewideId],
      );
      assert.deepEqual(reg, [
        { status: 'registered', county_id: 'pine', application_id: app.applicationId },
      ]);
      const fps = await c.sql<{ fp: Buffer; status: string }>(
        'federal',
        'SELECT fp, status FROM fingerprints WHERE state_id = $1 AND statewide_id = $2',
        ['aurora', statewideId],
      );
      assert.equal(fps.length, 1);
      assert.equal(fps[0]?.status, 'clear');
      assert.equal(
        hex(fps[0]?.fp ?? Buffer.alloc(0)),
        hex(computeFingerprint(c.statesKey(), identity, calendarYear(c.clock.now()))),
      );

      // A second passkey through the session flow: excludeCredentials lists the first one.
      const laptop = newAuthenticator();
      const options = await registerOptionsOk('pine', { token: session.token });
      assert.equal(options.via, 'session');
      const excluded = (options.options as { excludeCredentials?: { id: string }[] })
        .excludeCredentials;
      assert.deepEqual(
        excluded?.map((e) => e.id),
        [enrolled.credentialId],
      );
      const second = await registerVerify(
        'pine',
        options.challengeId,
        create(laptop, options),
        session.token,
      );
      expectOk(second);
      assert.equal(PasskeyRegisterVerifyResponseSchema.parse(second.body).via, 'session');

      const fromPhone = await login('pine', phone);
      const fromLaptop = await login('pine', laptop);
      const listRes = await c.request('pine', 'GET', '/passkeys', { token: fromLaptop.token });
      expectOk(listRes);
      assert.equal(PasskeyListSchema.parse(listRes.body).passkeys.length, 2);
      assert.equal(await statusOf('pine', app), 'registered');

      voter1.applicationId = app.applicationId;
      voter1.statewideId = statewideId;
      voter1.phone = phone;
      voter1.laptop = laptop;
      voter1.tokens = [session.token, fromPhone.token, fromLaptop.token];
    });

    test('2. WebAuthn negatives (S08, S07): binding, replay, expired and reused codes', async () => {
      const app = await apply('pine', person(regular('pine', 2)));
      const approved = await registrarAction('pine', app.applicationId, 'approve');
      assert.equal(approved.application.status, 'registered');
      assert.ok(approved.enrollmentCode);
      const va = newAuthenticator();

      // Expired code (clock + 16 min).
      c.clock.advance(16 * MINUTE);
      expectError(
        await registerOptions('pine', { code: approved.enrollmentCode.code }),
        400,
        'invalid_code',
      );

      // The registrar re-issues; wrong origin and wrong RP ID fail verification.
      const second = await registrarAction('pine', app.applicationId, 'enrollment-code');
      assert.ok(second.enrollmentCode);
      const code2 = second.enrollmentCode.code;
      let options = await registerOptionsOk('pine', { code: code2 });
      expectError(
        await registerVerify(
          'pine',
          options.challengeId,
          create(va, options, { origin: 'http://localhost:6666' }),
        ),
        400,
        'registration_failed',
      );
      options = await registerOptionsOk('pine', { code: code2 });
      expectError(
        await registerVerify(
          'pine',
          options.challengeId,
          create(va, options, { rpId: 'attacker.localhost' }),
        ),
        400,
        'registration_failed',
      );

      // Re-issue again: the previous code is superseded.
      const third = await registrarAction('pine', app.applicationId, 'enrollment-code');
      assert.ok(third.enrollmentCode);
      const code3 = third.enrollmentCode.code;
      expectError(await registerOptions('pine', { code: code2 }), 400, 'invalid_code');

      // User verification off fails.
      options = await registerOptionsOk('pine', { code: code3 });
      expectError(
        await registerVerify(
          'pine',
          options.challengeId,
          create(va, options, { flags: { uv: false } }),
        ),
        400,
        'registration_failed',
      );

      // A good ceremony works once; replaying its verify request is refused.
      options = await registerOptionsOk('pine', { code: code3 });
      const good = create(va, options);
      expectOk(await registerVerify('pine', options.challengeId, good));
      expectError(
        await registerVerify('pine', options.challengeId, good),
        400,
        'challenge_invalid',
      );
      // The code was used.
      expectError(await registerOptions('pine', { code: code3 }), 400, 'invalid_code');
      // Enrolled: no new initial code.
      expectError(
        await registrarPost('pine', app.applicationId, 'enrollment-code'),
        409,
        'already_enrolled',
      );
      // The one passkey that was created logs in.
      await login('pine', va);
    });

    test('3. S11: the same person applying twice in one state is rejected', async () => {
      const again = await apply('pine', person(regular('pine', 1)));
      const result = await registrarAction('pine', again.applicationId, 'approve');
      assert.equal(result.stateContacted, true);
      assert.equal(result.application.status, 'rejected');
      assert.equal(result.application.reason, 'already_registered');
      assert.equal(result.enrollmentCode, null);
      assert.equal(await statusOf('pine', again), 'rejected');
      // A second approve of a decided application is refused.
      expectError(
        await registrarPost('pine', again.applicationId, 'approve'),
        409,
        'invalid_status',
      );
    });

    test('4. in-state same name and birth date -> pending_review, no code', async () => {
      const first = await apply('cedar', person(regular('cedar', 0)));
      const firstResult = await registrarAction('cedar', first.applicationId, 'approve');
      assert.equal(firstResult.application.status, 'registered');
      cedarRegularApplicationId = first.applicationId;

      const namesake = namesakeIdentity(layoutOfCounty(c.cfg, 'cedar'), 'cedar', 0);
      assert.equal(namesake.givenName, regular('cedar', 0).givenName);
      const second = await apply('cedar', person(namesake));
      const result = await registrarAction('cedar', second.applicationId, 'approve');
      assert.equal(result.application.status, 'pending_review');
      assert.equal(result.application.reason, 'same_name_and_dob');
      assert.equal(result.enrollmentCode, null);
      expectError(
        await registrarPost('cedar', second.applicationId, 'enrollment-code'),
        409,
        'not_registered',
      );
      // Not sent to federal.
      const statewideId = result.application.statewideId;
      assert.ok(statewideId);
      const atFederal = await c.sql(
        'federal',
        'SELECT 1 FROM fingerprints WHERE statewide_id = $1',
        [statewideId],
      );
      assert.equal(atFederal.length, 0);
    });

    test('5. S10: cross-state double registration is held as pending_review at both states', async () => {
      const atPine = moverIdentity(layoutOfCounty(c.cfg, 'pine'), 0);
      const atHarbor = moverIdentity(layoutOfCounty(c.cfg, 'harbor'), 0);
      assert.equal(atPine.countyId, 'pine');
      assert.equal(atHarbor.countyId, 'harbor');
      assert.equal(atPine.givenName, atHarbor.givenName);

      const pineApp = await apply('pine', person(atPine));
      const pineResult = await registrarAction('pine', pineApp.applicationId, 'approve');
      assert.equal(pineResult.application.status, 'registered');
      const pineStatewideId = pineResult.application.statewideId;
      assert.ok(pineStatewideId);

      const harborApp = await apply('harbor', person(atHarbor));
      const harborResult = await registrarAction('harbor', harborApp.applicationId, 'approve');
      assert.equal(harborResult.application.status, 'pending_review');
      assert.equal(harborResult.application.reason, 'cross_state_match');
      assert.equal(harborResult.enrollmentCode, null);
      const harborStatewideId = harborResult.application.statewideId;
      assert.ok(harborStatewideId);

      // Aurora learns on its next flag pull, pine on its next event pull.
      await c.tier('aurora').runOnce();
      const auroraRow = await c.sql<{ status: string; review_reason: string | null }>(
        'aurora',
        'SELECT status, review_reason FROM registrations WHERE statewide_id = $1',
        [pineStatewideId],
      );
      assert.deepEqual(auroraRow, [
        { status: 'pending_review', review_reason: 'cross_state_match' },
      ]);
      assert.equal(await statusOf('pine', pineApp), 'registered');
      await c.tier('pine').runOnce();
      const pineView = await c.request(
        'pine',
        'GET',
        `/applications/${pineApp.applicationId}/status`,
        {
          token: pineApp.statusToken,
        },
      );
      expectOk(pineView);
      const parsed = ApplicationStatusViewSchema.parse(pineView.body);
      assert.equal(parsed.status, 'pending_review');
      assert.equal(parsed.reason, 'cross_state_match');
      assert.equal(await statusOf('harbor', harborApp), 'pending_review');

      const flags = await c.sql<{
        state_id: string;
        statewide_id: string;
        matched_state_id: string;
      }>(
        'federal',
        'SELECT state_id, statewide_id, matched_state_id FROM fingerprint_flags WHERE statewide_id = ANY($1) ORDER BY state_id',
        [[pineStatewideId, harborStatewideId]],
      );
      assert.deepEqual(flags, [
        { state_id: 'aurora', statewide_id: pineStatewideId, matched_state_id: 'borealis' },
        { state_id: 'borealis', statewide_id: harborStatewideId, matched_state_id: 'aurora' },
      ]);
    });

    test('7. registrar scope: a session and an application stay in their county', async () => {
      const pineToken = await registrarToken('pine');
      expectError(
        await c.request('cedar', 'GET', '/registrar/queue', { token: pineToken }),
        401,
        'unauthenticated',
      );
      assert.ok(cedarRegularApplicationId);
      expectError(
        await registrarPost('pine', cedarRegularApplicationId, 'approve'),
        404,
        'not_found',
      );
      // A voter session is not a registrar session.
      const voterToken = voter1.tokens.at(-1);
      assert.ok(voterToken);
      expectError(
        await c.request('pine', 'GET', '/registrar/queue', { token: voterToken }),
        403,
        'forbidden',
      );
    });

    test('8. tier signatures (A1, S07) on state and federal routes', async () => {
      const pine = await c.identity('pine');
      const aurora = await c.identity('aurora');
      const identity = plainIdentity(regular('pine', 3));
      const registry = {
        countyId: 'pine',
        applicationId: '00000000-0000-4000-8000-000000000001',
        identity,
        registrationYear: calendarYear(c.clock.now()),
      };

      // Unsigned -> 401.
      const unsigned = await c.signedRequest(null, 'aurora', 'POST', '/registry', {
        body: registry,
      });
      expectError(unsigned, 401, 'bad_tier_signature');
      // A pine-signed request to the other state -> 403.
      const wrongState = await c.signedRequest(pine, 'borealis', 'POST', '/registry', {
        body: registry,
      });
      expectError(wrongState, 403, 'county_not_in_state');
      // Tampered body -> 401.
      const tampered = await c.signedRequest(pine, 'aurora', 'POST', '/dmv/verify', {
        body: { countyId: 'pine', identity },
        tamper: (t) => t.replace(identity.ssn4, identity.ssn4 === '0001' ? '0002' : '0001'),
      });
      expectError(tampered, 401, 'bad_tier_signature');
      // A good request works once; the same bytes again are a replay.
      const good = await c.signedRequest(pine, 'aurora', 'POST', '/dmv/verify', {
        body: { countyId: 'pine', identity },
      });
      expectOk(good);
      assert.deepEqual(good.body, { result: 'match' });
      const replayed = await good.replay();
      expectError(replayed, 401, 'bad_tier_signature');
      assert.equal((replayed.body as { message?: string }).message, 'replayed');

      const fingerprint = {
        stateId: 'borealis',
        statewideId: 'ABCD-EFGH-JKMN-PQRS',
        fp: bytesToB64u(new Uint8Array(32).fill(7)),
        keyCheck: bytesToB64u(new Uint8Array(32).fill(8)),
        registrationYear: calendarYear(c.clock.now()),
      };
      // A state may only send its own fingerprints.
      const mismatch = await c.signedRequest(aurora, 'federal', 'POST', '/fingerprints', {
        body: fingerprint,
      });
      expectError(mismatch, 400, 'state_mismatch');
      // A county may not call federal's fingerprint routes at all.
      const countySigned = await c.signedRequest(pine, 'federal', 'POST', '/fingerprints', {
        body: { ...fingerprint, stateId: 'aurora' },
      });
      assert.equal(countySigned.status, 401, JSON.stringify(countySigned.body));
      const countyFlags = await c.signedRequest(pine, 'federal', 'GET', '/fingerprints/flags');
      assert.equal(countyFlags.status, 401, JSON.stringify(countyFlags.body));
      // Federal may not call a state's county routes.
      const federal = await c.identity('federal');
      const fromFederal = await c.signedRequest(federal, 'aurora', 'GET', '/registry/events');
      assert.equal(fromFederal.status, 401, JSON.stringify(fromFederal.body));
      // Nothing was stored by any of this.
      const rows = await c.sql('aurora', 'SELECT 1 FROM registrations WHERE application_id = $1', [
        registry.applicationId,
      ]);
      assert.equal(rows.length, 0);
    });

    test('9. a peer tier down during approval', { timeout: 120_000 }, async () => {
      // State down at the DMV step: 503, nothing written.
      const first = await apply('cedar', person(regular('cedar', 5)));
      await c.tier('aurora').stop();
      try {
        expectError(
          await registrarPost('cedar', first.applicationId, 'approve'),
          503,
          'state_unavailable',
        );
        assert.equal(await statusOf('cedar', first), 'submitted');
      } finally {
        await c.tier('aurora').start();
      }
      const retried = await registrarAction('cedar', first.applicationId, 'approve');
      assert.equal(retried.application.status, 'registered');
      assert.ok(retried.enrollmentCode);
      cedarUnenrolledApplicationId = first.applicationId;

      // Federal down: the state keeps pending_federal; no code until the loops catch up.
      const second = await apply('cedar', person(regular('cedar', 6)));
      await c.tier('federal').stop();
      let statewideId: string | null = null;
      try {
        const pending = await registrarAction('cedar', second.applicationId, 'approve');
        assert.equal(pending.stateContacted, true);
        assert.equal(pending.application.status, 'pending_federal');
        assert.equal(pending.enrollmentCode, null);
        statewideId = pending.application.statewideId;
        expectError(
          await registrarPost('cedar', second.applicationId, 'enrollment-code'),
          409,
          'not_registered',
        );
        // A state pass while federal is still down changes nothing and does not throw.
        await c.tier('aurora').runOnce();
      } finally {
        await c.tier('federal').start();
      }
      assert.ok(statewideId);
      await c.tier('aurora').runOnce();
      const reg = await c.sql<{ status: string }>(
        'aurora',
        'SELECT status FROM registrations WHERE statewide_id = $1',
        [statewideId],
      );
      assert.deepEqual(reg, [{ status: 'registered' }]);
      assert.equal(await statusOf('cedar', second), 'pending_federal');
      await c.tier('cedar').runOnce();
      assert.equal(await statusOf('cedar', second), 'registered');

      const issued = await registrarAction('cedar', second.applicationId, 'enrollment-code');
      assert.equal(issued.stateContacted, false);
      assert.ok(issued.enrollmentCode);
      const va = newAuthenticator();
      const enrolled = await enroll('cedar', va, { code: issued.enrollmentCode.code });
      assert.equal(enrolled.role, 'voter');
      const session = await login('cedar', va);
      const view = await c.request('cedar', 'GET', '/voter/registration', { token: session.token });
      expectOk(view);
      assert.equal(VoterRegistrationViewSchema.parse(view.body).statewideId, statewideId);
    });

    test('10. passkey recovery revokes every old passkey and session', async () => {
      assert.ok(voter1.phone && voter1.laptop, 'scenario 1 ran');
      const result = await registrarAction('pine', voter1.applicationId, 'recovery', {
        identityReverified: true,
      });
      assert.equal(result.stateContacted, false);
      assert.ok(result.enrollmentCode);
      assert.equal(result.enrollmentCode.purpose, 'recovery');
      assert.equal(result.application.enrollment.activePasskeys, 0);

      for (const va of [voter1.phone, voter1.laptop]) {
        expectError(await loginAttempt('pine', va), 401, 'login_failed');
      }
      for (const token of voter1.tokens) {
        const res = await c.request('pine', 'GET', '/session', { token });
        assert.equal(res.status, 401, JSON.stringify(res.body));
      }

      const fresh = newAuthenticator();
      const enrolled = await enroll('pine', fresh, { code: result.enrollmentCode.code });
      assert.equal(enrolled.via, 'recovery_code');
      const session = await login('pine', fresh);
      const view = await c.request('pine', 'GET', '/voter/registration', { token: session.token });
      expectOk(view);
      assert.equal(VoterRegistrationViewSchema.parse(view.body).statewideId, voter1.statewideId);

      const entries = await boardEntries('pine');
      const revokes = entries.filter((e) => e.entryType === 'credential_revoke').map((e) => e.body);
      assert.deepEqual(revokes, [
        { countyId: 'pine', role: 'voter', reason: 'recovery', credentials: 2 },
      ]);
      const enrolls = entries.filter((e) => e.entryType === 'credential_enroll').map((e) => e.body);
      assert.ok(
        enrolls.some(
          (b) =>
            JSON.stringify(b) ===
            JSON.stringify({ countyId: 'pine', role: 'voter', via: 'recovery_code' }),
        ),
      );
      // Recovery needs an enrolled voter (scenario 9's first cedar voter never used the code).
      assert.ok(cedarUnenrolledApplicationId);
      expectError(
        await registrarPost('cedar', cedarUnenrolledApplicationId, 'recovery', {
          identityReverified: true,
        }),
        409,
        'not_enrolled',
      );
    });

    test('6. G8 PII privacy: federal holds only keyed fingerprints; no PII on any board', async () => {
      // Federal tables have no PII-shaped columns and store only 32-byte fingerprints.
      const columns = await c.sql<{ table_name: string; column_name: string }>(
        'federal',
        `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name IN ('fingerprints', 'fingerprint_flags')`,
      );
      assert.ok(columns.length > 0);
      for (const col of columns) {
        assert.doesNotMatch(
          col.column_name,
          /name|birth|dob|address|city|postal|licence|license|ssn/,
          `${col.table_name}.${col.column_name}`,
        );
      }
      const fpRows = await c.sql<{ n: string; bad: string }>(
        'federal',
        'SELECT count(*) AS n, count(*) FILTER (WHERE octet_length(fp) <> 32) AS bad FROM fingerprints',
      );
      assert.ok(Number(fpRows[0]?.n) >= 4);
      assert.equal(Number(fpRows[0]?.bad), 0);
      // Federal ran from a keys dir holding only its own key (no K_states anywhere it can read).
      assert.deepEqual(await readdir(c.federalKeysDir), [
        basename(tierKeyPath(c.federalKeysDir, 'federal')),
      ]);

      // No PII of any identity used above appears on any tier's public board.
      assert.ok(usedIdentities.length >= 8);
      for (const id of ['federal', 'aurora', 'borealis', 'pine', 'cedar', 'harbor']) {
        const entries = await boardEntries(id);
        const text = JSON.stringify(entries);
        // Strings that cannot occur by chance in base64url values (they contain spaces or '-').
        for (const p of usedIdentities) {
          for (const needle of [
            p.licenceNumber,
            p.dateOfBirth,
            p.addressLine1,
            p.city,
            `${p.givenName} ${p.familyName}`,
          ]) {
            assert.equal(text.includes(needle), false, `${id} board leaks a PII value`);
          }
        }
        // Names on their own, in every non-base64url string leaf.
        const leaves = stringLeaves(entries.map((e) => e.body)).filter(
          (s) => !/^[A-Za-z0-9_-]{40,}$/.test(s),
        );
        for (const p of usedIdentities) {
          for (const leaf of leaves) {
            assert.equal(leaf.includes(p.givenName), false, `${id} board leaks a given name`);
            assert.equal(leaf.includes(p.familyName), false, `${id} board leaks a family name`);
          }
        }
        // Credential bodies carry exactly the spec 5.5 keys.
        for (const e of entries) {
          if (e.entryType === 'credential_enroll') {
            assert.deepEqual(Object.keys(e.body as object).sort(), ['countyId', 'role', 'via']);
            assert.equal((e.body as { countyId: string }).countyId, id);
          } else if (e.entryType === 'credential_revoke') {
            assert.deepEqual(Object.keys(e.body as object).sort(), [
              'countyId',
              'credentials',
              'reason',
              'role',
            ]);
          }
        }
      }
    });
  },
);

async function boardEntries(tierId: string): Promise<{ entryType: string; body: unknown }[]> {
  const out: { entryType: string; body: unknown }[] = [];
  let after = 0;
  for (;;) {
    const res = await c.request(tierId, 'GET', `/board?after=${after}&limit=500`);
    expectOk(res);
    const page = BoardPageSchema.parse(res.body);
    for (const e of page.entries) out.push({ entryType: e.entryType, body: e.body });
    const last = page.entries.at(-1);
    if (last === undefined || page.entries.length < 500) return out;
    after = last.seq;
  }
}

function stringLeaves(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) stringLeaves(v, out);
  else if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value)) stringLeaves(v, out);
  }
  return out;
}
