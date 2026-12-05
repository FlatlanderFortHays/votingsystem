// The simulator end to end (Phase 4a spec 9.3; DESIGN 20): the real @vs/simulator in-process
// against the six fixture tiers of @vs/e2e/harness with their own background sync loops, over real
// HTTP with the website's Origin. First-run setup from bootstrap codes, Randomize election (every
// tier OPEN under the same manifest, trustees = config.trustees, the optional-option rule), Simulate
// registration, the automatic simulated registrar's pass for a person's own application (whose
// code only its status token gets, through POST /sim/my-code), GET /counts at county, state and
// federal, the request gate's refusals, one job at a time, and no secret or identity value in the
// log or on stdout/stderr. Only ever runs on the throwaway `npm test` cluster.
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { plainIdentity, startCluster, type E2eCluster } from '@vs/e2e/harness';
import { layoutOfCounty, regularIdentity, simulatedVoterIdentity } from '@vs/identities';
import {
  ApplicationCreatedSchema,
  ElectionDetailSchema,
  listCountyIds,
  listTiers,
  listTrustees,
  SimJobViewSchema,
  SIM_PATHS,
  SimMyCodeResponseSchema,
  SimStatusSchema,
  SimStatusV3Schema,
  TierCountsSchema,
  TierElectionStatusSchema,
  TrusteePublicKeySchema,
  TrusteeShareFileSchema,
  type ElectionDetail,
  type SimJobView,
  type SimMyCodeResponse,
  type SimRandomizeResult,
  type SimRegisterResult,
  type SimStatus,
  type TierCounts,
} from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { VirtualAuthenticator } from '@vs/virtual-authenticator';
import { enrollWithCode, loginWith } from '../src/actors.js';
import { createTierClient } from '../src/tiers.js';
import {
  createSimulator,
  SimStateFileSchema,
  SimVotersFileSchema,
  type Simulator,
} from '../src/index.js';
import { tempRoot, WEB_ORIGIN, waitFor, type TempRoot } from './helpers.js';

let c: E2eCluster;
let sim: Simulator;
let base: string;
let port: number;
let dirs: TempRoot;
const logs: string[] = [];
const bootstrapCodes: string[] = [];
const manualCodes: string[] = [];
const statusTokens: string[] = []; // the manual applicant's, never to be logged
// A code standing alone (no letter, digit or dash next to it): a run of digits inside a job's UUID
// (about 1% of UUIDs hold one) is not a code. 12 characters, or 16 (a letter for a registration
// with a passphrase).
const ENROLLMENT_CODE_RE =
  /(?<![0-9A-Za-z-])[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4})?(?![0-9A-Za-z-])/;
const electionIds: string[] = [];

// The scripted random: the first randomize includes vale (first draw 0, then 0.5 for every other
// draw); later ones never do (0.9).
let draws = 0;
let randomMode: 'vale' | 'novale' = 'vale';
const random = (): number => {
  draws += 1;
  if (randomMode === 'novale') return 0.9;
  return draws === 1 ? 0 : 0.5;
};

// Everything written to stdout/stderr while this file runs (passed through unchanged).
const captured: string[] = [];
const realStdout = process.stdout.write.bind(process.stdout);
const realStderr = process.stderr.write.bind(process.stderr);
function startCapture(): void {
  const wrap =
    (real: typeof process.stdout.write): typeof process.stdout.write =>
    (chunk: unknown, ...rest: unknown[]): boolean => {
      captured.push(
        typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString(),
      );
      return (real as (c: unknown, ...r: unknown[]) => boolean)(chunk, ...rest);
    };
  process.stdout.write = wrap(realStdout);
  process.stderr.write = wrap(realStderr);
}
function stopCapture(): void {
  process.stdout.write = realStdout;
  process.stderr.write = realStderr;
}

interface RawAnswer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

/** A raw HTTP request to the simulator with exactly the given headers (Host included). */
function raw(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<RawAnswer> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, method, path, headers, setHost: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (d: Buffer) => chunks.push(d));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: unknown = text;
          try {
            parsed = text.length > 0 ? JSON.parse(text) : null;
          } catch {
            // keep the text
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: parsed });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const HOST = (): string => `127.0.0.1:${port}`;
const errorOf = (a: RawAnswer): string | undefined => (a.body as { error?: string } | null)?.error;
const corsHeaders = (a: RawAnswer): string[] =>
  Object.keys(a.headers).filter((h) => h.toLowerCase().startsWith('access-control-'));

// Phase 4b: the current site reads /sim/status/v4; /sim/status stays the frozen v3 document for
// sites built before it (checked in the request-gate test below).
async function simStatus(): Promise<SimStatus> {
  return SimStatusSchema.parse(await (await fetch(`${base}${SIM_PATHS.statusV4}`)).json());
}

async function startJob(path: string, body: unknown): Promise<SimJobView> {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
    body: JSON.stringify(body),
  });
  const json: unknown = await res.json();
  assert.equal(res.status, 202, JSON.stringify(json));
  return SimJobViewSchema.parse(json);
}

async function finishJob(started: SimJobView): Promise<SimJobView> {
  await waitFor(
    () => sim.status().job?.jobId === started.jobId && sim.status().job?.state !== 'running',
    150_000,
    50,
  );
  const job = (await simStatus()).job;
  assert.ok(job);
  assert.equal(job.jobId, started.jobId);
  assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
  return job;
}

const runJob = async (path: string, body: unknown): Promise<SimJobView> =>
  finishJob(await startJob(path, body));

async function federalDetail(electionId: string): Promise<ElectionDetail> {
  const res = await c.request('federal', 'GET', `/elections/${electionId}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return ElectionDetailSchema.parse(res.body);
}

async function tierCounts(tierId: string, query = ''): Promise<TierCounts> {
  const res = await c.request(tierId, 'GET', `/counts${query}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const counts = TierCountsSchema.parse(res.body);
  assert.equal(counts.tier, tierId);
  return counts;
}

async function countyCount(countyId: string, sql: string): Promise<number> {
  const rows = await c.sql<{ n: string }>(countyId, sql);
  return Number(rows[0]?.n ?? -1);
}

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesUnder(p)));
    else out.push(p);
  }
  return out;
}

describe(
  'simulator end to end on the fixture cluster',
  { skip: underHarness() ? false : 'npm test only' },
  () => {
    before(
      async () => {
        startCapture();
        c = await startCluster({ backgroundSync: true, syncIntervalMs: 200 });
        dirs = await tempRoot();
        sim = await createSimulator({
          cfg: c.cfg,
          configPath: c.configPath,
          dataDir: dirs.dataDir,
          trusteesDir: dirs.trusteesDir,
          instanceId: 'simulator-e2e',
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
          tierBaseUrl: (id) => c.baseUrl(id),
          log: (level, message, data) =>
            logs.push(`${level} ${message} ${JSON.stringify(data ?? {})}`),
          random,
          pollIntervalMs: 100,
          registeredTimeoutMs: 60_000,
          followTimeoutMs: 60_000,
          requestTimeoutMs: 10_000,
        });
        base = await sim.listen(0);
        port = Number(new URL(base).port);
      },
      { timeout: 180_000 },
    );
    after(async () => {
      stopCapture();
      await sim?.close();
      await c?.close();
      await dirs?.remove();
    });

    it('setup makes the simulator ready from bootstrap codes', { timeout: 120_000 }, async () => {
      const view = SimJobViewSchema.parse(await sim.setup());
      assert.equal(view.state, 'succeeded', JSON.stringify(view.error));
      const status = await simStatus();
      assert.equal(status.ready, true);
      assert.equal(status.setup.admin, true);
      assert.deepEqual(
        status.setup.registrars.map((r) => [r.countyId, r.ready]),
        listCountyIds(c.cfg).map((id) => [id, true]),
      );
      assert.equal(bootstrapCodes.length, 1 + listCountyIds(c.cfg).length);
    });

    it(
      'Randomize election opens one manifest at every tier, with config.trustees and vale',
      { timeout: 180_000 },
      async () => {
        const job = await runJob('/sim/randomize', {});
        const result = job.result as SimRandomizeResult;
        assert.equal(result.kind, 'randomize');
        electionIds.push(result.electionId);
        assert.deepEqual(result.includeOptional, [{ contestId: 'president', optionId: 'vale' }]);
        const followers = listTiers(c.cfg).filter((t) => t.kind !== 'federal');
        assert.deepEqual(result.followers, { open: followers.length, total: followers.length });

        const detail = await federalDetail(result.electionId);
        assert.equal(detail.state, 'OPEN');
        assert.equal(detail.manifestHash, result.manifestHash);
        assert.deepEqual(detail.includeOptional, result.includeOptional);
        assert.ok(detail.manifest);
        const manifest = detail.manifest.manifest;
        assert.deepEqual(
          manifest.trustees.map((t) => t.trusteeId),
          listTrustees(c.cfg).map((t) => t.id),
        );
        const president = manifest.contests.find((x) => x.contestId === 'president');
        assert.ok(president);
        assert.ok(president.options.some((o) => o.optionId === 'vale'));

        for (const t of followers) {
          const res = await c.request(t.id, 'GET', `/election-status/${result.electionId}`);
          assert.equal(res.status, 200, JSON.stringify(res.body));
          const s = TierElectionStatusSchema.parse(res.body);
          assert.equal(s.state, 'OPEN', t.id);
          assert.equal(s.manifestHash, result.manifestHash, t.id);
        }
        const status = await simStatus();
        assert.equal(status.election?.electionId, result.electionId);
        assert.deepEqual(status.election?.includeOptional, result.includeOptional);
      },
    );

    it(
      'a second randomize with no optional draw leaves vale off the ballot',
      {
        timeout: 180_000,
      },
      async () => {
        randomMode = 'novale';
        const job = await runJob('/sim/randomize', {});
        const result = job.result as SimRandomizeResult;
        assert.notEqual(result.electionId, electionIds[0]);
        electionIds.push(result.electionId);
        assert.deepEqual(result.includeOptional, []);
        const detail = await federalDetail(result.electionId);
        assert.equal(detail.state, 'OPEN');
        assert.deepEqual(detail.includeOptional, []);
        const president = detail.manifest?.manifest.contests.find(
          (x) => x.contestId === 'president',
        );
        assert.ok(president);
        assert.equal(
          president.options.some((o) => o.optionId === 'vale'),
          false,
        );
        assert.deepEqual(result.followers.open, result.followers.total);
        // Phase 5a: the new election closed the previous one (local mode too).
        assert.equal((await federalDetail(electionIds[0] ?? '')).state, 'CLOSED');
      },
    );

    it(
      'Simulate registration {perCounty: 2} registers and enrolls every voter',
      {
        timeout: 180_000,
      },
      async () => {
        const job = await runJob('/sim/register', { perCounty: 2 });
        const result = job.result as SimRegisterResult;
        assert.deepEqual(
          result.counties.map((x) => [x.countyId, x.target, x.enrolled, x.waiting, x.failed]),
          listCountyIds(c.cfg).map((id) => [id, 2, 2, 0, 0]),
        );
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
        // A simulated voter logs in with the credential restored from sim-data.
        const file = SimVotersFileSchema.parse(
          JSON.parse(await readFile(join(dirs.dataDir, 'voters', 'harbor.json'), 'utf8')),
        );
        const voter = file.voters.find((v) => v.k === 0);
        assert.ok(voter?.credential);
        const va = new VirtualAuthenticator({
          origin: WEB_ORIGIN,
          rpId: c.cfg.web.dev.rpId,
          credentials: [voter.credential],
        });
        const client = createTierClient({
          baseUrl: c.baseUrl,
          timeoutMs: 10_000,
          origin: WEB_ORIGIN,
        });
        const login = await loginWith(client, 'harbor', va, new AbortController().signal);
        assert.equal(login.session.role, 'voter');
        assert.equal(login.session.countyId, 'harbor');
      },
    );

    it(
      "the simulated registrar's pass approves a manual application; its token gets the code",
      {
        timeout: 180_000,
      },
      async () => {
        const layout = layoutOfCounty(c.cfg, 'pine');
        const res = await c.request('pine', 'POST', '/applications', {
          body: { countyId: 'pine', identity: plainIdentity(regularIdentity(layout, 'pine', 5)) },
        });
        assert.equal(res.status, 201, JSON.stringify(res.body));
        const manual = ApplicationCreatedSchema.parse(res.body);
        statusTokens.push(manual.statusToken);

        // The wizard's DMV check-in (Phase 5a): the pass approves it at once.
        const checkedIn = await fetch(`${base}/sim/check-in`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
          body: JSON.stringify({
            countyId: 'pine',
            applicationId: manual.applicationId,
            statusToken: manual.statusToken,
          }),
        });
        assert.equal(checkedIn.status, 200);
        assert.equal(((await checkedIn.json()) as { checkedIn: boolean }).checkedIn, true);

        // This simulator runs without the loop (autoApprove off): passes by hand.
        const pass = await sim.runApprovalPass();
        assert.equal(pass.approved, 1);
        assert.equal(pass.problem, null);
        assert.equal((await simStatus()).autoApprove.state, 'off');

        // The applicant's browser asks with its status token; the county confirms it first. A
        // registered application without a held code is a code request for the next pass.
        const ask = async (): Promise<SimMyCodeResponse> => {
          const asked = await fetch(`${base}/sim/my-code`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
            body: JSON.stringify({
              countyId: 'pine',
              applicationId: manual.applicationId,
              statusToken: manual.statusToken,
            }),
          });
          assert.equal(asked.status, 200);
          return SimMyCodeResponseSchema.parse(await asked.json());
        };
        let answer = await ask();
        for (let i = 0; answer.enrollmentCode === null && i < 120; i++) {
          await new Promise((r) => setTimeout(r, 250));
          await sim.runApprovalPass();
          answer = await ask();
        }
        assert.equal(answer.countyId, 'pine');
        assert.equal(answer.status, 'registered');
        const entry = answer.enrollmentCode;
        assert.ok(entry);
        manualCodes.push(entry.code);

        // The status shows how many codes wait, never a code.
        const statusText = await (await fetch(`${base}${SIM_PATHS.statusV4}`)).text();
        const status = SimStatusSchema.parse(JSON.parse(statusText));
        const v3Text = await (await fetch(`${base}${SIM_PATHS.status}`)).text();
        assert.equal(SimStatusV3Schema.parse(JSON.parse(v3Text)).codesWaiting, 1);
        assert.equal(ENROLLMENT_CODE_RE.test(v3Text), false);
        assert.equal(status.codesWaiting, 1);
        assert.equal(status.autoApprove.totals.approved, 1);
        assert.equal(ENROLLMENT_CODE_RE.test(statusText), false);

        const va = new VirtualAuthenticator({ origin: WEB_ORIGIN, rpId: c.cfg.web.dev.rpId });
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
        assert.equal(
          await countyCount(
            'pine',
            `SELECT count(*) AS n FROM applications WHERE status = 'registered' AND id = '${manual.applicationId}'`,
          ),
          1,
        );
      },
    );

    it(
      'one job at a time: a second POST while register runs is 409 job_running',
      {
        timeout: 180_000,
      },
      async () => {
        const started = await startJob('/sim/register', { perCounty: 3 });
        for (const path of ['/sim/randomize', '/sim/register']) {
          const a = await raw(
            'POST',
            path,
            { host: HOST(), origin: WEB_ORIGIN, 'content-type': 'application/json' },
            '{}',
          );
          assert.equal(a.status, 409, path);
          assert.equal(errorOf(a), 'job_running', path);
        }
        const job = await finishJob(started);
        const result = job.result as SimRegisterResult;
        assert.deepEqual(
          result.counties.map((x) => [x.countyId, x.enrolled, x.failed]),
          listCountyIds(c.cfg).map((id) => [id, 3, 0]),
        );
      },
    );

    it('GET /counts agrees at county, state and federal', { timeout: 60_000 }, async () => {
      // 3 simulated voters per county, plus the manual applicant in pine.
      const expected = (countyId: string): number => 3 + (countyId === 'pine' ? 1 : 0);
      for (const countyId of listCountyIds(c.cfg)) {
        const counts = await tierCounts(countyId);
        assert.equal(counts.kind, 'county');
        assert.equal(counts.electionId, null);
        assert.deepEqual(counts.counties, [
          {
            countyId,
            registeredVoters: expected(countyId),
            ballotCount: null,
            submissionCount: null,
          },
        ]);
      }
      for (const state of c.cfg.states) {
        const counts = await tierCounts(state.id);
        assert.equal(counts.kind, 'state');
        assert.deepEqual(
          counts.counties.map((x) => [x.countyId, x.registeredVoters]),
          state.counties.map((x) => [x.id, expected(x.id)]),
        );
      }
      const federal = await tierCounts('federal');
      assert.equal(federal.kind, 'federal');
      assert.deepEqual(
        federal.counties.map((x) => [x.countyId, x.registeredVoters]),
        listCountyIds(c.cfg).map((id) => [id, null]),
      );
      // ?election= gives the ballot fields (0 in 4a: nobody has voted).
      const electionId = electionIds[0];
      assert.ok(electionId);
      for (const tierId of ['federal', 'aurora', 'pine']) {
        const counts = await tierCounts(tierId, `?election=${electionId}`);
        assert.equal(counts.electionId, electionId);
        for (const x of counts.counties) {
          assert.equal(x.ballotCount, 0);
          assert.equal(x.submissionCount, 0);
        }
      }
      const bad = await c.request('pine', 'GET', '/counts?bogus=1');
      assert.equal(bad.status, 400);
      assert.equal((bad.body as { error?: string }).error, 'bad_request');
    });

    it('the request gate refuses foreign origins and hosts, other methods and media types', async () => {
      const foreign = await raw('GET', '/sim/status', { host: HOST(), origin: 'http://evil.test' });
      assert.equal(foreign.status, 403);
      assert.equal(errorOf(foreign), 'forbidden_origin');

      const foreignPost = await raw(
        'POST',
        '/sim/register',
        { host: HOST(), origin: 'http://evil.test', 'content-type': 'application/json' },
        '{}',
      );
      assert.equal(foreignPost.status, 403);
      assert.equal(errorOf(foreignPost), 'forbidden_origin');

      const noOrigin = await raw(
        'POST',
        '/sim/register',
        { host: HOST(), 'content-type': 'application/json' },
        '{}',
      );
      assert.equal(noOrigin.status, 403);
      assert.equal(errorOf(noOrigin), 'forbidden_origin');

      const plainGet = await raw('GET', '/sim/status', { host: HOST() });
      assert.equal(plainGet.status, 200);
      SimStatusV3Schema.parse(plainGet.body); // the old site's route keeps the v3 document
      const plainV4 = await raw('GET', SIM_PATHS.statusV4, { host: HOST() });
      assert.equal(plainV4.status, 200);
      SimStatusSchema.parse(plainV4.body);
      assert.equal(plainGet.headers['cache-control'], 'no-store');
      assert.equal(plainGet.headers['x-content-type-options'], 'nosniff');

      const wrongHost = await raw('GET', '/sim/status', { host: `attacker.test:${port}` });
      assert.equal(wrongHost.status, 403);
      assert.equal(errorOf(wrongHost), 'forbidden_host');

      const text = await raw(
        'POST',
        '/sim/register',
        { host: HOST(), origin: WEB_ORIGIN, 'content-type': 'text/plain' },
        '{}',
      );
      assert.equal(text.status, 415);
      assert.equal(errorOf(text), 'unsupported_media_type');

      // Approve pending registrations is gone (site restructure B8).
      const gone = await raw(
        'POST',
        '/sim/approve-pending',
        { host: HOST(), origin: WEB_ORIGIN, 'content-type': 'application/json' },
        '{}',
      );
      assert.equal(gone.status, 404);
      assert.equal(errorOf(gone), 'not_found');

      const options = await raw('OPTIONS', '/sim/randomize', {
        host: HOST(),
        origin: WEB_ORIGIN,
        'access-control-request-method': 'POST',
      });
      assert.equal(options.status, 405);
      assert.equal(errorOf(options), 'method_not_allowed');

      for (const a of [foreign, foreignPost, noOrigin, plainGet, wrongHost, text, gone, options]) {
        assert.deepEqual(corsHeaders(a), []);
      }
    });

    it('federal refuses a trustee key for an id that is not a configured trustee', async () => {
      // The simulator's admin passkey from sim-data, logged in as the website would.
      const state = SimStateFileSchema.parse(
        JSON.parse(await readFile(join(dirs.dataDir, 'state.json'), 'utf8')),
      );
      assert.ok(state.admin);
      const va = new VirtualAuthenticator({
        origin: WEB_ORIGIN,
        rpId: c.cfg.web.dev.rpId,
        credentials: state.admin.credentials,
      });
      const client = createTierClient({
        baseUrl: c.baseUrl,
        timeoutMs: 10_000,
        origin: WEB_ORIGIN,
      });
      const login = await loginWith(client, 'federal', va, new AbortController().signal);
      const electionId = electionIds[0];
      assert.ok(electionId);
      const firstTrustee = listTrustees(c.cfg)[0];
      assert.ok(firstTrustee);
      const key = TrusteePublicKeySchema.parse(
        JSON.parse(
          await readFile(join(dirs.trusteesDir, electionId, `${firstTrustee.id}.pub.json`), 'utf8'),
        ),
      );
      const res = await c.request('federal', 'POST', `/elections/${electionId}/trustees`, {
        body: { ...key, trusteeId: 'mallory' },
        token: login.token,
      });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.equal((res.body as { error?: string }).error, 'unknown_trustee');
    });

    it('no code, token, key or identity value reached the log, stdout or stderr', async () => {
      const forbidden: string[] = [...bootstrapCodes, ...manualCodes, ...statusTokens];
      const state = SimStateFileSchema.parse(
        JSON.parse(await readFile(join(dirs.dataDir, 'state.json'), 'utf8')),
      );
      for (const actor of [state.admin, ...Object.values(state.registrars)]) {
        for (const cred of actor?.credentials ?? []) forbidden.push(cred.secretKey);
      }
      for (const countyId of listCountyIds(c.cfg)) {
        const file = SimVotersFileSchema.parse(
          JSON.parse(await readFile(join(dirs.dataDir, 'voters', `${countyId}.json`), 'utf8')),
        );
        const layout = layoutOfCounty(c.cfg, countyId);
        for (const v of file.voters) {
          for (const r of v.registrations) forbidden.push(r.statusToken);
          if (v.credential !== null) forbidden.push(v.credential.secretKey);
          // The simulation shortcut's passphrase seed (DESIGN 20): a secret like the passkey's.
          assert.ok(v.passphraseSeed, 'every simulated voter has a passphrase seed');
          forbidden.push(v.passphraseSeed);
          const id = simulatedVoterIdentity(layout, countyId, v.k);
          // The long identity values (short digit strings could occur in a UUID by chance).
          forbidden.push(
            id.licenceNumber,
            id.addressLine1,
            id.dateOfBirth,
            `${id.givenName} ${id.familyName}`,
          );
        }
      }
      let shares = 0;
      for (const path of await filesUnder(dirs.trusteesDir)) {
        if (!path.endsWith('.share.json')) continue;
        const share = TrusteeShareFileSchema.parse(JSON.parse(await readFile(path, 'utf8')));
        forbidden.push(share.secretScalar);
        shares += 1;
      }
      assert.equal(shares, electionIds.length * listTrustees(c.cfg).length);
      assert.ok(forbidden.length > 60);

      const logText = logs.join('\n');
      assert.ok(logs.length > 5);
      const outText = captured.join('');
      for (const value of forbidden) {
        assert.equal(logText.includes(value), false, 'a secret or identity value is in the log');
        assert.equal(
          outText.includes(value),
          false,
          'a secret or identity value is on stdout/stderr',
        );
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
