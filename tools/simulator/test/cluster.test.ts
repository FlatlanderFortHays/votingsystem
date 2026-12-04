// The simulator against the six real fixture tiers (Phase 4a spec 7.7; site restructure C2):
// first-run setup from bootstrap codes, Simulate registration with perCounty 2 and a top-up to 3
// while the automatic simulated registrar runs (it never touches a simulated voter), a person's own
// application approved by that registrar with no button pressed (its code reaches only the holder
// of the status token, through POST /sim/my-code), a duplicate identity rejected as
// already_registered, a namesake left in pending_review for a human, Become a registrar, and the
// repair of what a stopped run leaves behind (a simulated application whose answer was lost; a
// passkey the county holds but sim-data never saved), all over the tiers' public HTTP APIs with
// their own background sync loops. Phase 5a: each person's application is checked in (POST
// /sim/check-in) as the voting wizard does, so the simulated registrar approves it at once. The
// create flow is in create.test.ts (a stub federal) and the integrator's simulator.e2e.test.ts.
// Only ever runs on the throwaway `npm test` cluster.
import assert from 'node:assert/strict';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { startCluster, type E2eCluster } from '@vs/e2e/harness';
import {
  layoutOfCounty,
  namesakeIdentity,
  regularIdentity,
  simulatedVoterIdentity,
} from '@vs/identities';
import {
  ApplicationCreatedSchema,
  ApplicationStatusViewSchema,
  IDENTITY_FIELDS,
  listCountyIds,
  RegistrarQueueSchema,
  SimAccessGrantSchema,
  SimJobViewSchema,
  SimMyCodeResponseSchema,
  SimStatusSchema,
  type ApplicationCreated,
  type ApplicationStatusView,
  type IdentityInput,
  type SimJobView,
  type SimMyCodeResponse,
  type SimRegisterResult,
} from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { VirtualAuthenticator } from '@vs/virtual-authenticator';
import { enrollWithCode, loginWith } from '../src/actors.js';
import { createTierClient } from '../src/tiers.js';
import { createSimulator, SimVotersFileSchema, type Simulator } from '../src/index.js';
import { tempRoot, WEB_ORIGIN, waitFor, type TempRoot } from './helpers.js';

const plain = (i: IdentityInput): IdentityInput => {
  const out: Record<string, string> = {};
  for (const k of IDENTITY_FIELDS) out[k] = i[k];
  return out as unknown as IdentityInput;
};

let c: E2eCluster;
let sim: Simulator;
let base: string;
let dirs: TempRoot;
const logs: string[] = [];
const bootstrapCodes: string[] = [];
const secretsSeen: string[] = []; // codes and tokens handed to the test, never to be logged
const peopleSeen: IdentityInput[] = []; // the people's own identities, never to be logged
// A code standing alone (no letter, digit or dash next to it): a run of digits inside a job's UUID
// (about 1% of UUIDs hold one) is not a code.
const ENROLLMENT_CODE_RE =
  /(?<![0-9A-Za-z-])[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}(?![0-9A-Za-z-])/;

async function post(path: string, body: unknown): Promise<{ status: number; json: unknown }> {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

async function runJob(path: string, body: unknown): Promise<SimJobView> {
  const res = await post(path, body);
  assert.equal(res.status, 202, JSON.stringify(res.json));
  const started = SimJobViewSchema.parse(res.json);
  await waitFor(
    () => sim.status().job?.jobId === started.jobId && sim.status().job?.state !== 'running',
    120_000,
    50,
  );
  const status = SimStatusSchema.parse(await (await fetch(`${base}/sim/status/v4`)).json());
  const job = status.job;
  assert.ok(job);
  assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
  return job;
}

/** A person applies at `countyId` as the website does (the status token is a secret). */
async function apply(countyId: string, identity: IdentityInput): Promise<ApplicationCreated> {
  const res = await c.request(countyId, 'POST', '/applications', {
    body: { countyId, identity: plain(identity) },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const created = ApplicationCreatedSchema.parse(res.body);
  secretsSeen.push(created.statusToken);
  peopleSeen.push(plain(identity));
  // The wizard's "DMV check-in (simulated)" (Phase 5a): approved at once, not after 20 s.
  const checkIn = await post('/sim/check-in', {
    countyId,
    applicationId: created.applicationId,
    statusToken: created.statusToken,
  });
  assert.equal(checkIn.status, 200, JSON.stringify(checkIn.json));
  assert.equal((checkIn.json as { checkedIn?: boolean }).checkedIn, true);
  return created;
}

/** The applicant's own status check (the website polls this every few seconds). */
async function statusOf(a: ApplicationCreated): Promise<ApplicationStatusView> {
  const res = await c.request(a.countyId, 'GET', `/applications/${a.applicationId}/status`, {
    token: a.statusToken,
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return ApplicationStatusViewSchema.parse(res.body);
}

/** Polls the status every 250 ms until it is no longer submitted/approved/pending_federal. */
async function settled(a: ApplicationCreated, timeoutMs = 10_000): Promise<ApplicationStatusView> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const view = await statusOf(a);
    if (!['submitted', 'approved', 'pending_federal'].includes(view.status)) return view;
    if (Date.now() > deadline) assert.fail(`still ${view.status} after ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function myCode(body: {
  countyId: string;
  applicationId: string;
  statusToken: string;
}): Promise<SimMyCodeResponse> {
  const res = await post('/sim/my-code', body);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return SimMyCodeResponseSchema.parse(res.json);
}

/** Resolves once the simulated registrar finished `n` more passes. */
async function passes(n: number): Promise<void> {
  const target = sim.status().autoApprove.totals.passes + n;
  await waitFor(() => sim.status().autoApprove.totals.passes >= target, 30_000, 20);
}

async function countyCount(countyId: string, sql: string): Promise<number> {
  const rows = await c.sql<{ n: string }>(countyId, sql);
  return Number(rows[0]?.n ?? -1);
}

describe(
  'simulator against the real tiers',
  { skip: underHarness() ? false : 'npm test only' },
  () => {
    before(
      async () => {
        c = await startCluster({ backgroundSync: true, syncIntervalMs: 200 });
        dirs = await tempRoot();
        sim = await createSimulator({
          cfg: c.cfg,
          configPath: c.configPath,
          dataDir: dirs.dataDir,
          trusteesDir: dirs.trusteesDir,
          instanceId: 'cluster-test',
          bootstrap: {
            admin: async () => {
              const { code } = await c.bootstrapAdmin();
              bootstrapCodes.push(code);
              return code;
            },
            registrar: async (countyId) => {
              const { code } = await c.bootstrapRegistrar(countyId);
              bootstrapCodes.push(code);
              return code;
            },
          },
          // Visitors' grants: a new principal per call, exactly like admin:bootstrap.
          access: {
            admin: async () => ({
              ...(await c.bootstrapAdmin()),
              expiresAt: new Date(Date.now() + 900_000),
            }),
            registrar: async (countyId) => ({
              ...(await c.bootstrapRegistrar(countyId)),
              expiresAt: new Date(Date.now() + 900_000),
            }),
          },
          tierBaseUrl: (id) => c.baseUrl(id),
          log: (level, message, data) =>
            logs.push(`${level} ${message} ${JSON.stringify(data ?? {})}`),
          pollIntervalMs: 100,
          registeredTimeoutMs: 30_000,
          followTimeoutMs: 30_000,
          requestTimeoutMs: 10_000,
          // The automatic simulated registrar, with short intervals.
          autoApprove: { activeIntervalMs: 200, idleIntervalMs: 300, nudgeMinGapMs: 50 },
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

    it('setup enrolls and logs in the admin and every registrar from bootstrap codes', async () => {
      const view = SimJobViewSchema.parse(await sim.setup());
      assert.equal(view.state, 'succeeded', JSON.stringify(view.error));
      assert.deepEqual(view.result, { kind: 'setup', admin: true, registrars: 3 });
      const status = SimStatusSchema.parse(await (await fetch(`${base}/sim/status/v4`)).json());
      assert.equal(status.ready, true);
      assert.equal(status.setup.admin, true);
      assert.deepEqual(
        status.setup.registrars.map((r) => [r.countyId, r.ready]),
        listCountyIds(c.cfg).map((id) => [id, true]),
      );
      assert.equal(bootstrapCodes.length, 4);
      // The registrars and the admin exist as principals with one active passkey each.
      for (const countyId of listCountyIds(c.cfg)) {
        assert.equal(
          await countyCount(
            countyId,
            "SELECT count(*) AS n FROM passkeys p JOIN principals pr ON pr.id = p.principal_id WHERE pr.role = 'registrar' AND p.status = 'active'",
          ),
          1,
        );
      }
      // Setup again is a no-op: no new bootstrap code is asked for.
      await sim.setup();
      assert.equal(bootstrapCodes.length, 4);
    });

    it('Simulate registration {perCounty: 2} registers and enrolls 2 voters per county', async () => {
      const job = await runJob('/sim/register', { perCounty: 2 });
      const result = job.result as SimRegisterResult;
      assert.equal(result.kind, 'register');
      assert.deepEqual(
        result.counties.map((x) => [x.countyId, x.target, x.enrolled, x.waiting, x.failed]),
        listCountyIds(c.cfg).map((id) => [id, 2, 2, 0, 0]),
      );
      assert.equal(job.done, job.total);
      assert.equal(job.total, 6);
      for (const countyId of listCountyIds(c.cfg)) {
        assert.equal(
          await countyCount(
            countyId,
            "SELECT count(*) AS n FROM applications WHERE status = 'registered'",
          ),
          2,
        );
        assert.equal(
          await countyCount(
            countyId,
            "SELECT count(*) AS n FROM passkeys p JOIN principals pr ON pr.id = p.principal_id WHERE pr.role = 'voter' AND p.status = 'active'",
          ),
          2,
        );
      }
      const status = SimStatusSchema.parse(await (await fetch(`${base}/sim/status/v4`)).json());
      assert.deepEqual(
        status.voters.map((v) => [v.countyId, v.defaultTarget, v.simulated, v.enrolled]),
        listCountyIds(c.cfg).map((id) => [id, 3, 2, 2]),
      );
    });

    it('a simulated voter logs in with its passkey restored from sim-data', async () => {
      const file = SimVotersFileSchema.parse(
        JSON.parse(await readFile(join(dirs.dataDir, 'voters', 'pine.json'), 'utf8')),
      );
      const voter = file.voters.find((v) => v.k === 1);
      assert.ok(voter?.credential);
      const va = new VirtualAuthenticator({
        origin: WEB_ORIGIN,
        rpId: 'localhost',
        credentials: [voter.credential],
      });
      const client = createTierClient({
        baseUrl: c.baseUrl,
        timeoutMs: 10_000,
        origin: WEB_ORIGIN,
      });
      const login = await loginWith(client, 'pine', va, new AbortController().signal);
      assert.equal(login.session.role, 'voter');
      assert.equal(login.session.countyId, 'pine');
    });

    it('pressing again tops up to the new target and resumes (no duplicate applications)', async () => {
      const job = await runJob('/sim/register', { perCounty: 3 });
      const result = job.result as SimRegisterResult;
      assert.deepEqual(
        result.counties.map((x) => [x.countyId, x.enrolled, x.waiting, x.failed]),
        listCountyIds(c.cfg).map((id) => [id, 3, 0, 0]),
      );
      for (const countyId of listCountyIds(c.cfg)) {
        assert.equal(await countyCount(countyId, 'SELECT count(*) AS n FROM applications'), 3);
      }
      // The simulated registrar ran all along and never approved a simulated voter.
      const auto = sim.status().autoApprove;
      assert.equal(auto.state, 'on');
      assert.ok(auto.totals.passes > 0);
      assert.equal(auto.totals.approved, 0);
      assert.equal(auto.totals.codesIssued, 0);
    });

    let manual: ApplicationCreated | null = null;

    it('a person’s own application is registered within 10 s with no button pressed; only its token gets the code', async () => {
      const layout = layoutOfCounty(c.cfg, 'pine');
      const approvedBefore = sim.status().autoApprove.totals.approved;
      const mine = await apply('pine', regularIdentity(layout, 'pine', 5));
      manual = mine;
      const view = await settled(mine);
      assert.equal(view.status, 'registered');
      assert.equal(sim.status().autoApprove.totals.approved, approvedBefore + 1);

      // Another well-formed token, or the right token for another county: nothing.
      const wrongToken = mine.statusToken.startsWith('A')
        ? `B${mine.statusToken.slice(1)}`
        : `A${mine.statusToken.slice(1)}`;
      for (const body of [
        { countyId: 'pine', applicationId: mine.applicationId, statusToken: wrongToken },
        { countyId: 'cedar', applicationId: mine.applicationId, statusToken: mine.statusToken },
      ]) {
        const refused = await post('/sim/my-code', body);
        assert.equal(refused.status, 404, JSON.stringify(refused.json));
        assert.equal((refused.json as { error?: string }).error, 'not_found');
      }
      // The applicant's own status token: the code (held from the approval, or issued on the
      // request the first ask records).
      const body = {
        countyId: 'pine',
        applicationId: mine.applicationId,
        statusToken: mine.statusToken,
      };
      let answer = await myCode(body);
      const deadline = Date.now() + 10_000;
      while (answer.enrollmentCode === null && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 250));
        answer = await myCode(body);
      }
      assert.equal(answer.status, 'registered');
      assert.equal(answer.applicationId, mine.applicationId);
      const entry = answer.enrollmentCode;
      assert.ok(entry);
      secretsSeen.push(entry.code);

      // The status holds only the count, never the code.
      const statusText = await (await fetch(`${base}/sim/status/v4`)).text();
      const status = SimStatusSchema.parse(JSON.parse(statusText));
      assert.equal(status.codesWaiting, 1);
      assert.equal(ENROLLMENT_CODE_RE.test(statusText), false);
      assert.equal(statusText.includes('manualCodes'), false);
      assert.equal(statusText.includes(mine.applicationId), false);

      // The person enrolls a passkey of their own with that code.
      const va = new VirtualAuthenticator({ origin: WEB_ORIGIN, rpId: 'localhost' });
      const client = createTierClient({
        baseUrl: c.baseUrl,
        timeoutMs: 10_000,
        origin: WEB_ORIGIN,
      });
      const enrolled = await enrollWithCode(
        client,
        'pine',
        va,
        entry.code,
        new AbortController().signal,
      );
      assert.equal(enrolled.role, 'voter');

      // No further code is ever issued for it.
      const issued = sim.status().autoApprove.totals.codesIssued;
      await passes(3);
      assert.equal(sim.status().autoApprove.totals.codesIssued, issued);
      assert.equal(sim.status().codesWaiting, 0);
      // The registered count now includes the manual voter: 3 simulated + 1.
      assert.equal(
        await countyCount(
          'pine',
          "SELECT count(*) AS n FROM applications WHERE status = 'registered'",
        ),
        4,
      );
    });

    it('the same identity applying again ends rejected / already_registered, with no code', async () => {
      const layout = layoutOfCounty(c.cfg, 'pine');
      const again = await apply('pine', regularIdentity(layout, 'pine', 5));
      const view = await settled(again);
      assert.deepEqual([view.status, view.reason], ['rejected', 'already_registered']);
      const answer = await myCode({
        countyId: 'pine',
        applicationId: again.applicationId,
        statusToken: again.statusToken,
      });
      assert.equal(answer.status, 'rejected');
      assert.equal(answer.enrollmentCode, null);
    });

    it('a namesake is left in pending_review for a human registrar: no code, ever', async () => {
      const layout = layoutOfCounty(c.cfg, 'pine');
      const twin = await apply('pine', regularIdentity(layout, 'pine', 0));
      assert.equal((await settled(twin)).status, 'registered');
      const namesake = await apply('pine', namesakeIdentity(layout, 'pine', 0));
      const view = await settled(namesake);
      assert.deepEqual([view.status, view.reason], ['pending_review', 'same_name_and_dob']);
      await passes(3);
      assert.equal((await statusOf(namesake)).status, 'pending_review');
      assert.equal(
        await countyCount(
          'pine',
          `SELECT count(*) AS n FROM enrollment_codes e JOIN applications a ON a.principal_id = e.principal_id WHERE a.id = '${namesake.applicationId}'`,
        ),
        0,
      );
      const answer = await myCode({
        countyId: 'pine',
        applicationId: namesake.applicationId,
        statusToken: namesake.statusToken,
      });
      assert.equal(answer.status, 'pending_review');
      assert.equal(answer.enrollmentCode, null);
    });

    it('Become a registrar: a new registrar of pine with a one-time code, never in the status', async () => {
      const res = await post('/sim/become-registrar', { countyId: 'pine' });
      assert.equal(res.status, 201, JSON.stringify(res.json));
      const grant = SimAccessGrantSchema.parse(res.json);
      secretsSeen.push(grant.code);
      assert.equal(grant.role, 'registrar');
      assert.equal(grant.tierId, 'pine');
      const unknown = await post('/sim/become-registrar', { countyId: 'nowhere' });
      assert.equal(unknown.status, 400);
      assert.equal((unknown.json as { error?: string }).error, 'unknown_county');

      // The visitor enrolls a passkey of their own and works as pine's registrar.
      const va = new VirtualAuthenticator({ origin: WEB_ORIGIN, rpId: 'localhost' });
      const client = createTierClient({
        baseUrl: c.baseUrl,
        timeoutMs: 10_000,
        origin: WEB_ORIGIN,
      });
      const signal = new AbortController().signal;
      const enrolled = await enrollWithCode(client, 'pine', va, grant.code, signal);
      assert.equal(enrolled.role, 'registrar');
      const login = await loginWith(client, 'pine', va, signal);
      assert.equal(login.session.role, 'registrar');
      secretsSeen.push(login.token);
      const queue = await client.call(
        'pine',
        {
          method: 'GET',
          path: '/registrar/queue',
          token: login.token,
          schema: RegistrarQueueSchema,
        },
        signal,
      );
      assert.equal(queue.countyId, 'pine');
      // The new principal is the one the grant named; the status shows only the counts.
      const rows = await c.sql<{ role: string }>(
        'pine',
        `SELECT role FROM principals WHERE id = '${grant.principalId}'`,
      );
      assert.deepEqual(rows, [{ role: 'registrar' }]);
      const statusText = await (await fetch(`${base}/sim/status/v4`)).text();
      assert.equal(statusText.includes(grant.code), false);
      const status = SimStatusSchema.parse(JSON.parse(statusText));
      assert.deepEqual(status.access, {
        available: true,
        registrarGrants: 1,
        adminGrants: 0,
        remaining: 499,
      });
      assert.ok(logs.some((l) => l.includes('access granted') && l.includes(grant.principalId)));
    });

    it('a stopped run is repaired: a lost application and an unsaved passkey', async () => {
      // A lost answer: the first county's simulated voter 3 applied, sim-data never heard of it.
      const [first, second] = listCountyIds(c.cfg);
      assert.ok(first !== undefined && second !== undefined);
      const layout = layoutOfCounty(c.cfg, first);
      const res = await c.request(first, 'POST', '/applications', {
        body: { countyId: first, identity: plain(simulatedVoterIdentity(layout, first, 3)) },
      });
      assert.equal(res.status, 201);
      const orphan = ApplicationCreatedSchema.parse(res.body);
      secretsSeen.push(orphan.statusToken);

      // The simulated registrar leaves it alone: it is not a person's own application.
      const approvedBefore = sim.status().autoApprove.totals.approved;
      for (let i = 0; i < 2; i++) {
        const pass = await sim.runApprovalPass();
        assert.equal(pass.approved, 0);
      }
      const orphanRow = await c.sql<{ status: string }>(
        first,
        `SELECT status FROM applications WHERE id = '${orphan.applicationId}'`,
      );
      assert.deepEqual(orphanRow, [{ status: 'submitted' }]);

      // An unsaved passkey: the second county's voter 0 holds one at the county, but sim-data
      // still says 'registered' (the run stopped between the county's answer and the save).
      const path = join(dirs.dataDir, 'voters', `${second}.json`);
      const file = SimVotersFileSchema.parse(JSON.parse(await readFile(path, 'utf8')));
      const voter0 = file.voters.find((v) => v.k === 0);
      assert.ok(voter0?.credential);
      assert.equal(voter0.registrations.at(-1)?.status, 'registered');
      voter0.credential = null;
      await writeFile(path, JSON.stringify(file));

      // A top-up while the simulated registrar runs: it approves none of these.
      const job = await runJob('/sim/register', { perCounty: 4 });
      const result = job.result as SimRegisterResult;
      assert.deepEqual(
        result.counties.map((x) => [x.countyId, x.enrolled, x.waiting, x.failed]),
        listCountyIds(c.cfg).map((id) => [id, 4, 0, 0]),
      );
      await passes(1);
      assert.equal(sim.status().autoApprove.totals.approved, approvedBefore);
      // The lost application was rejected as a duplicate; voter 3 applied anew and registered.
      const rows = await c.sql<{ status: string; reason: string | null }>(
        first,
        `SELECT status, reason FROM applications WHERE id = '${orphan.applicationId}'`,
      );
      assert.deepEqual(rows, [{ status: 'rejected', reason: 'duplicate_application' }]);
      // Voter 0's unknown passkey was revoked and a new one enrolled.
      const keys = await c.sql<{ status: string; n: string }>(
        second,
        `SELECT p.status, count(*) AS n FROM passkeys p JOIN applications a ON a.principal_id = p.principal_id WHERE a.id = '${voter0.registrations.at(-1)?.applicationId}' GROUP BY p.status ORDER BY p.status`,
      );
      assert.deepEqual(
        keys.map((k) => [k.status, Number(k.n)]),
        [
          ['active', 1],
          ['revoked', 1],
        ],
      );
    });

    it('no code, token, key or identity value ever reached the log', async () => {
      const forbidden: string[] = [...bootstrapCodes, ...secretsSeen];
      const state = JSON.parse(await readFile(join(dirs.dataDir, 'state.json'), 'utf8')) as {
        admin: { credentials: { secretKey: string }[] };
        registrars: Record<string, { credentials: { secretKey: string }[] }>;
      };
      for (const actor of [state.admin, ...Object.values(state.registrars)]) {
        for (const cred of actor.credentials) forbidden.push(cred.secretKey);
      }
      for (const countyId of listCountyIds(c.cfg)) {
        const file = SimVotersFileSchema.parse(
          JSON.parse(await readFile(join(dirs.dataDir, 'voters', `${countyId}.json`), 'utf8')),
        );
        const layout = layoutOfCounty(c.cfg, countyId);
        for (const v of file.voters) {
          for (const r of v.registrations) forbidden.push(r.statusToken);
          if (v.credential !== null) forbidden.push(v.credential.secretKey);
          const id = simulatedVoterIdentity(layout, countyId, v.k);
          // The long identity values (short digit strings could occur inside a UUID by chance).
          forbidden.push(
            id.licenceNumber,
            id.addressLine1,
            id.dateOfBirth,
            `${id.givenName} ${id.familyName}`,
          );
        }
      }
      for (const person of peopleSeen) {
        forbidden.push(
          person.licenceNumber,
          person.addressLine1,
          person.dateOfBirth,
          `${person.givenName} ${person.familyName}`,
        );
      }
      if (manual !== null) forbidden.push(manual.applicationId);
      assert.ok(forbidden.length > 40);
      const text = logs.join('\n');
      assert.ok(logs.length > 5);
      for (const value of forbidden) {
        assert.equal(text.includes(value), false, 'a secret or identity value is in the log');
      }
      // Nor in the status the panel reads.
      const status = await (await fetch(`${base}/sim/status/v4`)).text();
      for (const value of forbidden.filter((v) => !secretsSeen.includes(v))) {
        assert.equal(status.includes(value), false);
      }
    });

    it(
      'sim-data is 0700 and every file in it 0600 (off win32)',
      { skip: process.platform === 'win32' },
      async () => {
        const walk = async (dir: string): Promise<void> => {
          assert.equal((await stat(dir)).mode & 0o777, 0o700, dir);
          for (const entry of await readdir(dir, { withFileTypes: true })) {
            const p = join(dir, entry.name);
            if (entry.isDirectory()) await walk(p);
            else assert.equal((await stat(p)).mode & 0o777, 0o600, p);
          }
        };
        await walk(dirs.dataDir);
      },
    );
  },
);
