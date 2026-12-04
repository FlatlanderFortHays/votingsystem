// Phase 5a simulator end to end (spec 12.5): the real @vs/simulator in-process against the six
// fixture tiers (@vs/e2e/harness) with their own background sync loops and DEMO_YEAR_ENABLED on,
// over real HTTP with the website's Origin. The shared clock is pinned in June 2026. New election
// from the form (renamed teams, an optional Team C, 60/30/4/1/5) opens at every tier as a version 2
// manifest; a person's application checks in and is approved at once, one that never checks in only
// after the 20-second fallback; "Lost your passkey?" (the recovery check-in) gives a recovery code
// for the right details and no_registration for wrong ones; Start next year closes the open
// election and every follower reaches 2027; Simulate registration renews the simulated voters with
// the same passkeys and Simulate voting in a 2027 election succeeds. The frozen status v3 and v4 and
// the new v5 parse throughout, and no code, token or team name reaches the log.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { plainIdentity, startCluster, type E2eCluster } from '@vs/e2e/harness';
import { layoutOfCounty, regularIdentity } from '@vs/identities';
import {
  ApplicationCreatedSchema,
  ApplicationRegistrationViewSchema,
  ElectionDetailSchema,
  listCountyIds,
  listTiers,
  LoginOptionsResponseSchema,
  PasskeyRegisterOptionsResponseSchema,
  PasskeyRegisterVerifyResponseSchema,
  SIM_PATHS,
  SimCheckInResponseSchema,
  SimJobViewSchema,
  SimJobViewV5Schema,
  SimMyCodeResponseSchema,
  SimRecoveryResponseSchema,
  SimStatusSchema,
  SimStatusV3Schema,
  SimStatusV5Schema,
  TierElectionStatusSchema,
  type ApplicationCreated,
  type ElectionDetail,
  type IdentityInput,
  type SimCreateElectionRequest,
  type SimJobViewV5,
  type SimStatusV5,
} from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { VirtualAuthenticator } from '@vs/virtual-authenticator';
import { createSimulator, SimVotersFileSchema, type Simulator } from '../src/index.js';
import { tempRoot, WEB_ORIGIN, waitFor, type TempRoot } from './helpers.js';

type CreationOptions = Parameters<VirtualAuthenticator['createCredential']>[0];
type RequestOptions = Parameters<VirtualAuthenticator['getAssertion']>[0];

const START_AT = new Date('2026-06-15T17:00:00.000Z');
const Y = 2026;
const FORM: SimCreateElectionRequest = {
  title: 'Lighthouse Presidential Election',
  options: [
    { optionId: 'rivers', label: 'Team Coral Finch', percent: 60 },
    { optionId: 'summit', label: 'Team Slate Wren', percent: 30 },
    { optionId: 'meadow', label: 'Casey Meadow', percent: 4 },
    { optionId: 'skip', label: 'Skip this contest', percent: 1 },
    { optionId: 'vale', label: 'Team Amber Lark', percent: 5 },
  ],
};
const UNTRUSTED_TEXT = [FORM.title, 'Team Coral Finch', 'Team Slate Wren', 'Team Amber Lark'];

let c: E2eCluster;
let sim: Simulator;
let base: string;
let dirs: TempRoot;
const logs: string[] = [];
const secrets: string[] = []; // codes and status tokens: never in the log or a status document
let firstElection = '';

// A fixed draw (no optional option, mid-range shares) for the Randomize and voting draws.
let draws = 0;
const random = (): number => {
  draws += 1;
  return [0.9, 0.5, 0.3, 0.7][draws % 4]!;
};

async function post(path: string, body: unknown): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as unknown };
}

/** v3, v4 and v5 all parse with their (frozen) schemas; never contain a code or a token. */
async function statuses(): Promise<SimStatusV5> {
  const [v3, v4, v5] = await Promise.all(
    [SIM_PATHS.status, SIM_PATHS.statusV4, SIM_PATHS.statusV5].map(async (p) => {
      const res = await fetch(`${base}${p}`);
      assert.equal(res.status, 200, p);
      return res.text();
    }),
  );
  SimStatusV3Schema.parse(JSON.parse(v3!));
  SimStatusSchema.parse(JSON.parse(v4!));
  for (const text of [v3!, v4!, v5!]) {
    for (const s of secrets) assert.equal(text.includes(s), false, 'a secret in a status document');
  }
  return SimStatusV5Schema.parse(JSON.parse(v5!));
}

async function finishJob(jobId: string): Promise<SimJobViewV5> {
  await waitFor(
    () => sim.statusV5().job?.jobId === jobId && sim.statusV5().job?.state !== 'running',
    150_000,
    50,
  );
  const job = (await statuses()).job;
  assert.ok(job);
  assert.equal(job.jobId, jobId);
  assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
  return job;
}

async function federalDetail(electionId: string): Promise<ElectionDetail> {
  const res = await c.request('federal', 'GET', `/elections/${electionId}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return ElectionDetailSchema.parse(res.body);
}

function pineIdentity(index: number): IdentityInput {
  return plainIdentity(regularIdentity(layoutOfCounty(c.cfg, 'pine'), 'pine', index));
}

async function apply(identity: IdentityInput): Promise<ApplicationCreated> {
  const res = await c.request('pine', 'POST', '/applications', {
    body: { countyId: 'pine', identity, registrationYear: Y },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const app = ApplicationCreatedSchema.parse(res.body);
  secrets.push(app.statusToken);
  return app;
}

async function statusOf(app: ApplicationCreated): Promise<string> {
  const res = await c.request('pine', 'GET', `/applications/${app.applicationId}/registration`, {
    token: app.statusToken,
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return ApplicationRegistrationViewSchema.parse(res.body).status;
}

const handle = (app: ApplicationCreated) => ({
  countyId: 'pine',
  applicationId: app.applicationId,
  statusToken: app.statusToken,
});

async function enrollWith(code: string, va: VirtualAuthenticator): Promise<string> {
  const optionsRes = await c.request('pine', 'POST', '/passkeys/register/options', {
    body: { enrollmentCode: code },
  });
  assert.equal(optionsRes.status, 200, JSON.stringify(optionsRes.body));
  const options = PasskeyRegisterOptionsResponseSchema.parse(optionsRes.body);
  const verify = await c.request('pine', 'POST', '/passkeys/register/verify', {
    body: {
      challengeId: options.challengeId,
      response: va.createCredential(options.options as unknown as CreationOptions),
    },
  });
  assert.equal(verify.status, 200, JSON.stringify(verify.body));
  return PasskeyRegisterVerifyResponseSchema.parse(verify.body).via;
}

async function loginStatus(va: VirtualAuthenticator): Promise<number> {
  const optionsRes = await c.request('pine', 'POST', '/login/options', { body: {} });
  const options = LoginOptionsResponseSchema.parse(optionsRes.body);
  const res = await c.request('pine', 'POST', '/login/verify', {
    body: {
      challengeId: options.challengeId,
      response: va.getAssertion(options.options as unknown as RequestOptions),
    },
  });
  return res.status;
}

async function credentialIds(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const countyId of listCountyIds(c.cfg)) {
    const file = SimVotersFileSchema.parse(
      JSON.parse(await readFile(join(dirs.dataDir, 'voters', `${countyId}.json`), 'utf8')),
    );
    for (const v of file.voters) {
      if (v.credential !== null) out.set(`${countyId}/${v.k}`, v.credential.credentialId);
    }
  }
  return out;
}

const person = {
  app: null as ApplicationCreated | null,
  va: null as VirtualAuthenticator | null,
};

describe(
  'Phase 5a simulator: New election from the form, check-in, recovery, Start next year, renewal',
  { skip: underHarness() ? false : 'npm test only' },
  () => {
    before(
      async () => {
        c = await startCluster({
          backgroundSync: true,
          syncIntervalMs: 200,
          startAt: START_AT,
          env: { DEMO_YEAR_ENABLED: 'true' },
        });
        dirs = await tempRoot();
        sim = await createSimulator({
          cfg: c.cfg,
          configPath: c.configPath,
          dataDir: dirs.dataDir,
          trusteesDir: dirs.trusteesDir,
          instanceId: 'simulator-year-e2e',
          bootstrap: {
            admin: async () => (await c.bootstrapAdmin()).code,
            registrar: async (countyId) => (await c.bootstrapRegistrar(countyId)).code,
          },
          tierBaseUrl: (id) => c.baseUrl(id),
          log: (level, message, data) =>
            logs.push(`${level} ${message} ${JSON.stringify(data ?? {})}`),
          now: c.clock.now,
          random,
          pollIntervalMs: 100,
          registeredTimeoutMs: 60_000,
          followTimeoutMs: 60_000,
          requestTimeoutMs: 10_000,
        });
        base = await sim.listen(0);
      },
      { timeout: 180_000 },
    );
    after(async () => {
      await sim?.close();
      await c?.close();
      await dirs?.remove();
    });

    it(
      'setup, then the simulator reports the verified year 2026',
      { timeout: 120_000 },
      async () => {
        const view = SimJobViewSchema.parse(await sim.setup());
        assert.equal(view.state, 'succeeded', JSON.stringify(view.error));
        const status = await statuses();
        assert.equal(status.ready, true);
        assert.equal(status.year.calendar, Y);
        assert.equal(status.year.current, Y);
        assert.equal(status.year.enabled, true);
        assert.deepEqual(status.elections, []);
      },
    );

    it(
      'New election from the form: renamed teams and Team C open at every tier (v2, year 2026)',
      { timeout: 180_000 },
      async () => {
        const refused = await post(SIM_PATHS.elections, {
          ...FORM,
          options: FORM.options.map((o, i) => (i === 0 ? { ...o, percent: 61 } : o)),
        });
        assert.equal(refused.status, 400, JSON.stringify(refused.body));
        assert.equal((refused.body as { error: string }).error, 'bad_request');

        const started = await post(SIM_PATHS.elections, FORM);
        assert.equal(started.status, 202, JSON.stringify(started.body));
        const view = SimJobViewV5Schema.parse(started.body);
        assert.equal(view.kind, 'create');
        const job = await finishJob(view.jobId);
        const result = job.result;
        assert.ok(result?.kind === 'create');
        firstElection = result.electionId;
        assert.equal(job.electionId, firstElection);
        assert.equal(result.title, FORM.title);
        assert.equal(result.year, Y);
        assert.deepEqual(
          result.teams.map((t) => [t.optionId, t.label]),
          FORM.options.map((o) => [o.optionId, o.label]),
        );
        assert.deepEqual(result.includeOptional, [{ contestId: 'president', optionId: 'vale' }]);
        assert.equal(result.followers.open, result.followers.total);

        const detail = await federalDetail(firstElection);
        assert.equal(detail.state, 'OPEN');
        assert.equal(detail.title, FORM.title);
        const manifest = detail.manifest?.manifest;
        assert.ok(manifest && manifest.version === 2);
        assert.equal(manifest.year, Y);
        assert.equal(manifest.title, FORM.title);
        for (const t of listTiers(c.cfg).filter((x) => x.kind !== 'federal')) {
          const res = await c.request(t.id, 'GET', `/election-status/${firstElection}`);
          const s = TierElectionStatusSchema.parse(res.body);
          assert.equal(s.state, 'OPEN', t.id);
          assert.equal(s.manifestHash, detail.manifestHash, t.id);
        }
        const status = await statuses();
        assert.equal(status.elections[0]?.electionId, firstElection);
        assert.equal(status.elections[0]?.title, FORM.title);
        assert.equal(status.elections[0]?.year, Y);
        // The frozen v4 view shows the job as a randomize.
        const v4 = SimStatusSchema.parse(
          await (await fetch(`${base}${SIM_PATHS.statusV4}`)).json(),
        );
        assert.equal(v4.job?.kind, 'randomize');
        assert.equal(v4.election?.electionId, firstElection);
      },
    );

    it(
      'Simulate registration registers 2 voters per county for 2026',
      { timeout: 180_000 },
      async () => {
        const started = await post(SIM_PATHS.register, { perCounty: 2 });
        assert.equal(started.status, 202, JSON.stringify(started.body));
        const job = await finishJob(SimJobViewSchema.parse(started.body).jobId);
        assert.ok(job.result?.kind === 'register');
        assert.equal(job.result.year, Y);
        const status = await statuses();
        assert.deepEqual(
          status.voters.map((v) => [v.countyId, v.enrolled, v.registered]),
          listCountyIds(c.cfg).map((id) => [id, 2, 2]),
        );
      },
    );

    it(
      'a checked-in application is approved at once; one that never checks in after 20 s',
      { timeout: 120_000 },
      async () => {
        const app = await apply(pineIdentity(7));
        const checkIn = await post(SIM_PATHS.checkIn, handle(app));
        assert.equal(checkIn.status, 200, JSON.stringify(checkIn.body));
        const answer = SimCheckInResponseSchema.parse(checkIn.body);
        assert.equal(answer.checkedIn, true);
        assert.equal((await statuses()).checkInsWaiting, 1);
        const unchecked = await apply(pineIdentity(8));

        const pass = await sim.runApprovalPass();
        assert.equal(pass.approved, 1);
        assert.equal(await statusOf(app), 'registered');
        assert.equal(await statusOf(unchecked), 'submitted');
        // Checking in again after the decision: nothing to do.
        const late = SimCheckInResponseSchema.parse(
          (await post(SIM_PATHS.checkIn, handle(app))).body,
        );
        assert.equal(late.checkedIn, false);
        assert.equal(late.status, 'registered');

        // The applicant's code through my-code (the next pass issues it).
        let code: string | null = null;
        for (let attempt = 0; attempt < 20 && code === null; attempt++) {
          const asked = await post(SIM_PATHS.myCode, handle(app));
          assert.equal(asked.status, 200, JSON.stringify(asked.body));
          const mine = SimMyCodeResponseSchema.parse(asked.body);
          if (mine.enrollmentCode !== null) code = mine.enrollmentCode.code;
          else await sim.runApprovalPass();
        }
        assert.ok(code, 'my-code released the code');
        secrets.push(code);
        person.app = app;
        person.va = new VirtualAuthenticator({ origin: WEB_ORIGIN, rpId: c.cfg.web.dev.rpId });
        assert.equal(await enrollWith(code, person.va), 'enrollment_code');
        assert.equal(await loginStatus(person.va), 200);

        // The fallback: the old site never checks in; it is approved once it is 20 s old.
        c.clock.advance(21_000);
        const fallback = await sim.runApprovalPass();
        assert.equal(fallback.approved, 1);
        assert.equal(await statusOf(unchecked), 'registered');
      },
    );

    it(
      '"Lost your passkey?": the recovery check-in releases a recovery code for the right details only',
      { timeout: 120_000 },
      async () => {
        assert.ok(person.va);
        const wrong = await apply(pineIdentity(9)); // never registered
        const refused = await post(SIM_PATHS.recoveryCheckIn, handle(wrong));
        assert.equal(refused.status, 409, JSON.stringify(refused.body));
        assert.equal((refused.body as { error: string }).error, 'no_registration');
        assert.equal(await statusOf(wrong), 'rejected');

        const vehicle = await apply(pineIdentity(7));
        const recovered = await post(SIM_PATHS.recoveryCheckIn, handle(vehicle));
        assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
        const answer = SimRecoveryResponseSchema.parse(recovered.body);
        assert.equal(answer.outcome, 'recovered');
        assert.ok(answer.enrollmentCode);
        secrets.push(answer.enrollmentCode.code);
        assert.equal(await statusOf(vehicle), 'rejected');
        // A second try with the same (now decided) application is refused.
        const again = await post(SIM_PATHS.recoveryCheckIn, handle(vehicle));
        assert.equal(again.status, 409, JSON.stringify(again.body));

        assert.equal(await loginStatus(person.va), 401, 'the old passkey was revoked');
        const fresh = new VirtualAuthenticator({ origin: WEB_ORIGIN, rpId: c.cfg.web.dev.rpId });
        assert.equal(await enrollWith(answer.enrollmentCode.code, fresh), 'recovery_code');
        assert.equal(await loginStatus(fresh), 200);
        await statuses(); // the code is in no status document
      },
    );

    it(
      'Start next year closes the open election and every follower reaches 2027',
      { timeout: 180_000 },
      async () => {
        const wrongYear = await post(SIM_PATHS.nextYear, { year: Y + 2, confirm: true });
        // Validated inside the job (the year is federal's): the job fails, nothing moves.
        if (wrongYear.status === 202) {
          const id = SimJobViewV5Schema.parse(wrongYear.body).jobId;
          await waitFor(() => sim.statusV5().job?.state !== 'running', 60_000, 50);
          assert.equal(sim.statusV5().job?.jobId, id);
          assert.equal(sim.statusV5().job?.error?.code, 'demo_year_not_next');
        } else {
          assert.equal(wrongYear.status, 400, JSON.stringify(wrongYear.body));
        }
        assert.equal((await federalDetail(firstElection)).state, 'OPEN');

        const started = await post(SIM_PATHS.nextYear, { year: Y + 1, confirm: true });
        assert.equal(started.status, 202, JSON.stringify(started.body));
        const view = SimJobViewV5Schema.parse(started.body);
        assert.equal(view.kind, 'next_year');
        const job = await finishJob(view.jobId);
        assert.ok(job.result?.kind === 'next_year');
        assert.equal(job.result.year, Y + 1);
        assert.ok(job.result.closedElections >= 1);
        assert.equal(job.result.followers.current, job.result.followers.total);
        assert.equal((await federalDetail(firstElection)).state, 'CLOSED');

        const status = await statuses();
        assert.equal(status.year.current, Y + 1);
        assert.equal(status.year.calendar, Y);
        // Everyone's registration expired: no simulated voter is registered for 2027 yet.
        assert.deepEqual(
          status.voters.map((v) => [v.countyId, v.enrolled, v.registered]),
          listCountyIds(c.cfg).map((id) => [id, 2, 0]),
        );
        // The frozen v4 status shows no next_year job.
        const v4 = SimStatusSchema.parse(
          await (await fetch(`${base}${SIM_PATHS.statusV4}`)).json(),
        );
        assert.equal(v4.job, null);
      },
    );

    it(
      'Simulate registration renews every simulated voter (same passkeys), then Simulate voting in 2027',
      { timeout: 240_000 },
      async () => {
        const before = await credentialIds();
        assert.equal(before.size, 2 * listCountyIds(c.cfg).length);
        const started = await post(SIM_PATHS.register, { perCounty: 2 });
        assert.equal(started.status, 202, JSON.stringify(started.body));
        const job = await finishJob(SimJobViewSchema.parse(started.body).jobId);
        assert.ok(job.result?.kind === 'register');
        assert.equal(job.result.year, Y + 1);
        assert.deepEqual(
          job.result.counties.map((x) => [x.countyId, x.registered, x.renewed, x.failed]),
          listCountyIds(c.cfg).map((id) => [id, 2, 2, 0]),
        );
        assert.deepEqual(await credentialIds(), before, 'the same passkeys');
        for (const countyId of listCountyIds(c.cfg)) {
          const rows = await c.sql<{ n: string; principals: string }>(
            countyId,
            `SELECT count(*) AS n, count(DISTINCT principal_id) AS principals FROM applications
              WHERE status = 'registered' AND registration_year = $1`,
            [Y + 1],
          );
          assert.equal(Number(rows[0]?.n), 2, countyId);
        }

        const randomized = await post(SIM_PATHS.randomize, {});
        assert.equal(randomized.status, 202, JSON.stringify(randomized.body));
        const created = await finishJob(SimJobViewSchema.parse(randomized.body).jobId);
        assert.ok(created.result?.kind === 'create');
        assert.equal(created.result.year, Y + 1);
        const electionId = created.result.electionId;
        assert.equal(created.result.title, `${Y + 1} Presidential Election`);

        const voting = await post(SIM_PATHS.vote, { electionId });
        assert.equal(voting.status, 202, JSON.stringify(voting.body));
        const voted = await finishJob(SimJobViewSchema.parse(voting.body).jobId);
        assert.ok(voted.result?.kind === 'vote');
        assert.equal(voted.result.electionId, electionId);
        assert.ok(voted.result.castThisRun > 0, JSON.stringify(voted.result));
        assert.equal(
          voted.result.counties.reduce((n, x) => n + x.failed, 0),
          0,
          JSON.stringify(voted.result),
        );
        const status = await statuses();
        const entry = status.elections.find((e) => e.electionId === electionId);
        assert.ok(entry?.voting);
        assert.ok(entry.voting.counties.some((x) => x.voted > 0));
        // An unknown election id is refused before any job starts.
        const unknown = await post(SIM_PATHS.vote, { electionId: 'sim-nope' });
        assert.equal(unknown.status, 400, JSON.stringify(unknown.body));
        assert.equal((unknown.body as { error: string }).error, 'unknown_election');
      },
    );

    it('no code, token or team name reached the log', () => {
      assert.ok(logs.length > 0);
      const text = logs.join('\n');
      for (const s of secrets) assert.equal(text.includes(s), false, 'a secret in the log');
      for (const s of UNTRUSTED_TEXT) {
        assert.equal(text.includes(s), false, `the log contains ${JSON.stringify(s)}`);
      }
    });
  },
);
