// web/src/lib/sim.ts (DESIGN 15, 20; hosting spec 5.2, 5.3): the simulator client. Production
// without an API origin never calls fetch; with one, every call goes to <origin>/sim/...; POSTs send
// JSON with the right body; my-code and the become-* grants are parsed with their schemas; polling
// delays; the scale input; limit texts. Site restructure (A8): no request to /sim/approve-pending;
// the autoApprove view in words; the staff enroll and console paths under /manage.
// Phase 5a: the status comes from GET /sim/status/v5 (a v4 document or a 404 from an older
// simulator gives the version-mismatch notice); New election POSTs the form to /sim/elections;
// Start next year, the DMV check-in and the recovery check-in; Simulate voting and Close voting
// name their election; the new job kinds and results in words; this site never calls
// /sim/randomize, /sim/status or /sim/status/v4.
// Phase 5b: the status comes from GET /sim/status/v6 (a v5 document or a 404 from an older
// simulator gives the version-mismatch notice; this site never reads /sim/status/v5 any more);
// Count (POST /sim/count) and Simulate cheating (POST /sim/cheat), their labels and results in
// words (counts and ids only), and the new limits.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  SIM_CHECK_IN_FORMAT,
  SIM_GRANT_FORMAT,
  SIM_GRANTS_TOTAL,
  SIM_MY_CODE_FORMAT,
  SIM_PUBLIC_KEPT_ELECTIONS,
  SIM_PUBLIC_LIMITS,
  SIM_RECOVERY_FORMAT,
  SIM_CHEAT,
  SIM_STATUS_FORMAT,
  SIM_STATUS_V5_FORMAT,
  SIM_STATUS_V6_FORMAT,
  type SimAccessGrant,
  type SimAutoApprove,
  type SimJobView,
  type SimJobViewV6,
  type SimMyCodeResponse,
  type SimStatusV6,
} from '@vs/shared';
import { ApiError, type FetchLike } from '../src/lib/api.js';
import { describeError } from '../src/lib/messages.js';
import {
  actionsEnabled,
  afterStatusFailure,
  agoText,
  autoApproveText,
  createSimClient,
  grantNextSteps,
  jobProgressText,
  jobRunning,
  limitsDescription,
  parseScale,
  rateText,
  closeConfirmText,
  jobResultText,
  nextYearConfirmText,
  SIM_ACTIONS,
  SIM_JOB_LABELS,
  SIM_POLL_IDLE_MS,
  SIM_POLL_RETRY_MS,
  SIM_POLL_RUNNING_MS,
  simPollDelay,
  SimUnavailableError,
  statusFailureNotice,
} from '../src/lib/sim.js';

import type { ApiTarget } from '../src/lib/tiers.js';
import { cfg } from './helpers.js';

const AT = '2026-12-01T12:00:00.000Z';
const ORIGIN = 'https://api.example.test';
const DEV: ApiTarget = { mode: 'dev', apiOrigin: null };
const PROD: ApiTarget = { mode: 'production', apiOrigin: null };
const HOSTED: ApiTarget = { mode: 'production', apiOrigin: ORIGIN };
const APP_ID = '0123abcd-0000-4000-8000-000000000000';
const STATUS_TOKEN = 'S'.repeat(42) + 'Q';
const CODE = 'ABCD-EFGH-JKMN';

interface Recorded {
  url: string;
  init: RequestInit;
}

function mockFetch(respond: (url: string, init: RequestInit) => Response) {
  const calls: Recorded[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return respond(url, init);
  };
  return { fetch, calls };
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

/** A v4 job view: what POST /sim/register, /sim/vote and /sim/close answer. */
const job4 = (over: Partial<SimJobView> = {}): SimJobView => ({
  jobId: randomUUID(),
  kind: 'register',
  state: 'running',
  startedAt: AT,
  finishedAt: null,
  step: 'Pine County: waiting for 2 registrations',
  done: 1,
  total: 6,
  error: null,
  result: null,
  ...over,
});

/** A v6 job view: the status's job, and (v5 kinds) what /sim/elections and /sim/next-year answer. */
const job = (over: Partial<SimJobViewV6> = {}): SimJobViewV6 => ({
  jobId: randomUUID(),
  kind: 'register',
  state: 'running',
  startedAt: AT,
  finishedAt: null,
  step: 'Pine County: waiting for 2 registrations',
  done: 1,
  total: 6,
  error: null,
  result: null,
  electionId: null,
  ...over,
});

const status = (over: Partial<SimStatusV6> = {}): SimStatusV6 => ({
  format: SIM_STATUS_V6_FORMAT,
  mode: 'local',
  ready: true,
  setup: { admin: true, registrars: [{ countyId: 'pine', ready: true }] },
  year: { calendar: 2026, current: 2026, enabled: true, checkedAt: AT },
  elections: [],
  voters: [{ countyId: 'pine', defaultTarget: 3, simulated: 0, enrolled: 0, registered: 0 }],
  job: null,
  codesWaiting: 0,
  checkInsWaiting: 0,
  autoApprove: autoApprove(),
  access: { available: true, registrarGrants: 0, adminGrants: 0, remaining: 500 },
  cheat: { available: true },
  limits: null,
  ...over,
});

const FORM = {
  title: '2026 Presidential Election',
  options: [
    { optionId: 'team-a', label: 'Blue', percent: 50 },
    { optionId: 'team-b', label: 'Red', percent: 50 },
  ],
};
const HANDLE = { countyId: 'pine', applicationId: APP_ID, statusToken: STATUS_TOKEN };

function autoApprove(over: Partial<SimAutoApprove> = {}): SimAutoApprove {
  return {
    enabled: true,
    state: 'on',
    lastPass: null,
    totals: { passes: 0, approved: 0, codesIssued: 0 },
    ...over,
  };
}

describe('createSimClient', () => {
  it('in production without an API origin never calls fetch', async () => {
    const { fetch, calls } = mockFetch(() => json(200, status()));
    const sim = createSimClient({ target: PROD, fetch });
    assert.equal(sim.available, false);
    await assert.rejects(sim.status(), SimUnavailableError);
    for (const a of SIM_ACTIONS) await assert.rejects(sim.start(a.action), SimUnavailableError);
    await assert.rejects(sim.register({ scale: 2 }), SimUnavailableError);
    await assert.rejects(sim.createElection(FORM), SimUnavailableError);
    await assert.rejects(sim.nextYear(2027), SimUnavailableError);
    await assert.rejects(sim.checkIn(HANDLE), SimUnavailableError);
    await assert.rejects(sim.recoveryCheckIn(HANDLE), SimUnavailableError);
    await assert.rejects(
      sim.myCode({ countyId: 'pine', applicationId: APP_ID, statusToken: STATUS_TOKEN }),
      SimUnavailableError,
    );
    await assert.rejects(sim.becomeRegistrar('pine'), SimUnavailableError);
    await assert.rejects(sim.becomeAdmin(), SimUnavailableError);
    await assert.rejects(sim.count('sim-1'), SimUnavailableError);
    await assert.rejects(
      sim.cheat({
        electionId: 'sim-1',
        method: 'toss',
        countyId: 'pine',
        optionId: null,
        count: 1,
      }),
      SimUnavailableError,
    );
    assert.equal(calls.length, 0);
  });

  it('in production with an API origin calls <origin>/sim/... cross-origin', async () => {
    const s = status({ mode: 'public', limits: publicLimits() });
    const { fetch, calls } = mockFetch((url) =>
      url.endsWith('/status/v6') ? json(200, s) : json(202, job({ kind: 'create' })),
    );
    const sim = createSimClient({ target: HOSTED, fetch });
    assert.equal(sim.available, true);
    assert.deepEqual(await sim.status(), s);
    await sim.createElection(FORM);
    assert.deepEqual(
      calls.map((c) => c.url),
      [`${ORIGIN}/sim/status/v6`, `${ORIGIN}/sim/elections`],
    );
    for (const c of calls) {
      const headers = c.init.headers as Record<string, string>;
      assert.equal(headers.authorization, undefined); // no credentials header to the simulator
      assert.equal(c.init.credentials, undefined); // no cookies either
    }
  });

  it('reads and parses GET /sim/status/v6 (same-origin path, no credentials header)', async () => {
    const s = status({ job: job() });
    const { fetch, calls } = mockFetch(() => json(200, s));
    const sim = createSimClient({ target: DEV, fetch });
    assert.equal(sim.available, true);
    assert.deepEqual(await sim.status(), s);
    assert.equal(calls[0]?.url, '/sim/status/v6');
    assert.equal(calls[0]?.init.method, 'GET');
    const headers = calls[0]?.init.headers as Record<string, string>;
    assert.equal(headers.authorization, undefined);
    assert.equal(calls[0]?.init.body, undefined);
  });

  it('refuses a status answer that does not match SimStatusSchema', async () => {
    for (const bad of [
      { ...status(), format: 'other' },
      { ...status(), extra: 1 },
      { ...status(), job: { ...job(), state: 'succeeded' } }, // succeeded without finishedAt/result
      'not an object',
    ]) {
      const { fetch } = mockFetch(() => json(200, bad));
      await assert.rejects(createSimClient({ target: DEV, fetch }).status(), (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.code, 'bad_response');
        return true;
      });
    }
  });

  it('POSTs JSON to each action path with the election id or the register body', async () => {
    const answer = job4();
    const { fetch, calls } = mockFetch(() => json(202, answer));
    const sim = createSimClient({ target: DEV, fetch });
    assert.deepEqual(await sim.start('register'), answer);
    await sim.start('register', { register: { scale: 0.5 } });
    await sim.register({ perCounty: 2 });
    await sim.start('vote', { electionId: 'sim-1' });
    await sim.start('close', { electionId: 'sim-1' });
    await sim.vote();
    await sim.close({ electionId: 'sim-2' });
    // A register body is never sent with vote or close; an election id never with register.
    await sim.start('vote', { electionId: 'sim-3', register: { scale: 2 } });
    await sim.start('register', { electionId: 'sim-3' });
    const expected: [string, unknown][] = [
      ['/sim/register', {}],
      ['/sim/register', { scale: 0.5 }],
      ['/sim/register', { perCounty: 2 }],
      ['/sim/vote', { electionId: 'sim-1' }],
      ['/sim/close', { electionId: 'sim-1' }],
      ['/sim/vote', {}],
      ['/sim/close', { electionId: 'sim-2' }],
      ['/sim/vote', { electionId: 'sim-3' }],
      ['/sim/register', {}],
    ];
    assert.equal(calls.length, expected.length);
    calls.forEach((c, i) => {
      const [url, body] = expected[i]!;
      assert.equal(c.url, url);
      assert.equal(c.init.method, 'POST');
      const headers = c.init.headers as Record<string, string>;
      assert.equal(headers['content-type'], 'application/json');
      assert.deepEqual(JSON.parse(c.init.body as string), body);
    });
  });

  it('turns a 409 job_running into an ApiError the panel can describe', async () => {
    const { fetch } = mockFetch(() => json(409, { error: 'job_running' }));
    await assert.rejects(
      createSimClient({ target: DEV, fetch }).createElection(FORM),
      (e: unknown) => {
        assert.ok(e instanceof ApiError);
        assert.equal(e.code, 'job_running');
        assert.equal(e.status, 409);
        return true;
      },
    );
  });

  it('lists the actions once each, with distinct paths', () => {
    assert.deepEqual(
      SIM_ACTIONS.map((a) => a.action),
      ['register', 'vote', 'close'],
    );
    assert.deepEqual(
      SIM_ACTIONS.map((a) => a.path),
      ['/sim/register', '/sim/vote', '/sim/close'],
    );
    assert.deepEqual(
      SIM_ACTIONS.map((a) => a.label),
      ['Simulate registration', 'Simulate voting', 'Close voting'],
    );
    // Only Close voting asks first: it cannot be undone.
    assert.deepEqual(
      SIM_ACTIONS.filter((a) => a.confirm).map((a) => a.action),
      ['close'],
    );
    assert.deepEqual(SIM_JOB_LABELS, {
      setup: 'Setup',
      create: 'New election',
      register: 'Simulate registration',
      vote: 'Simulate voting',
      close: 'Close voting',
      next_year: 'Start next year',
      count: 'Count',
      cheat: 'Simulate cheating',
    });
  });

  it('says what Close voting does before it runs', () => {
    assert.equal(
      closeConfirmText('sim-20261202-101500'),
      'Close sim-20261202-101500? Every database stops accepting ballots and each county ' +
        'deletes which alias belongs to which voter.',
    );
    assert.match(closeConfirmText(null), /^Close the newest open simulator election\? /);
  });

  it('says what Start next year does to everyone before it runs', () => {
    const t = nextYearConfirmText(2026);
    assert.equal(t.title, 'Start 2027?');
    assert.match(
      t.paragraphs[0] ?? '',
      /Every open election closes, and everyone's registration expires/,
    );
    assert.match(t.paragraphs[0] ?? '', /register again for 2027/);
    assert.match(t.paragraphs[1] ?? '', /affects everyone using the demo/);
  });

  it('accepts a v6 status with elections, voting progress and vote/close jobs', async () => {
    const voteJob = job({
      kind: 'vote',
      state: 'succeeded',
      finishedAt: AT,
      done: 4,
      total: 4,
      result: {
        kind: 'vote',
        electionId: 'sim-20261202-101500',
        counties: [
          { countyId: 'pine', enrolled: 3, turnoutPct: 70, target: 2, voted: 2, failed: 0 },
        ],
        castThisRun: 2,
        skipped: 0,
      },
      electionId: 'sim-20261202-101500',
    });
    const s = status({
      job: voteJob,
      elections: [
        {
          electionId: 'sim-20261202-101500',
          title: 'A <b>bold</b> name',
          year: 2026,
          createdAt: AT,
          teams: [
            { optionId: 'team-a', label: 'Blue' },
            { optionId: 'team-b', label: 'Red' },
          ],
          voting: { counties: [{ countyId: 'pine', target: 2, voted: 2 }] },
          cheats: [],
          count: null,
        },
      ],
    });
    const { fetch } = mockFetch(() => json(200, s));
    assert.deepEqual(await createSimClient({ target: DEV, fetch }).status(), s);
    assert.equal(
      jobResultText(voteJob),
      '2 ballots cast this run, 0 already voted; 2 of 2 selected voters have voted.',
    );
    const closeJob = job({
      kind: 'close',
      state: 'succeeded',
      finishedAt: AT,
      done: 0,
      total: 0,
      result: {
        kind: 'close',
        electionId: 'sim-20261202-101500',
        followers: { closed: 5, total: 6 },
      },
    });
    assert.equal(
      jobResultText(closeJob),
      'Closed sim-20261202-101500: 5 of 6 state and county servers have applied the close so far.',
    );
    assert.equal(jobResultText(job()), null);
  });

  it('never sends a request to /sim/approve-pending (the job is gone)', async () => {
    const { fetch, calls } = mockFetch((url) =>
      url.endsWith('/status/v6')
        ? json(200, status())
        : url.endsWith('/elections') || url.endsWith('/next-year')
          ? json(202, job())
          : json(202, job4()),
    );
    const sim = createSimClient({ target: DEV, fetch });
    await sim.status();
    for (const a of SIM_ACTIONS) await sim.start(a.action, { electionId: 'sim-1' });
    await sim.createElection(FORM);
    await sim.nextYear(2027);
    assert.ok(calls.length > 0);
    for (const c of calls) {
      assert.ok(!c.url.includes('approve-pending'), c.url);
      // Phase 5a: the frozen documents and Randomize are for the site before 5a only.
      assert.ok(!c.url.endsWith('/sim/randomize'), c.url);
      assert.ok(!c.url.endsWith('/sim/status'), c.url);
      assert.ok(!c.url.endsWith('/sim/status/v4'), c.url);
      // Phase 5b: v5 is frozen for the 5a site.
      assert.ok(!c.url.endsWith('/sim/status/v5'), c.url);
    }
  });

  it('accepts the autoApprove view and refuses an older status document', async () => {
    const s = status({
      autoApprove: autoApprove({
        lastPass: {
          finishedAt: AT,
          countiesChecked: 3,
          countiesSkipped: 0,
          approved: 1,
          codesIssued: 1,
          problem: null,
        },
        totals: { passes: 4, approved: 2, codesIssued: 1 },
      }),
    });
    const { fetch } = mockFetch(() => json(200, s));
    assert.deepEqual(await createSimClient({ target: DEV, fetch }).status(), s);
    const { autoApprove: _drop, ...v2 } = status();
    for (const bad of [
      { ...v2, format: 'vs-sim-status/v2' },
      v2,
      { ...status(), format: SIM_STATUS_FORMAT }, // the frozen v4 format
      { ...status(), format: SIM_STATUS_V5_FORMAT }, // the frozen v5 format
      { ...status(), cheat: undefined }, // a v6 status always says whether cheating is on
      { ...status(), autoApprove: autoApprove({ enabled: false, state: 'on' }) },
      { ...status(), checkInsWaiting: -1 },
    ]) {
      const { fetch: f } = mockFetch(() => json(200, bad));
      await assert.rejects(createSimClient({ target: DEV, fetch: f }).status(), (e: unknown) => {
        assert.ok(e instanceof ApiError);
        assert.equal(e.code, 'bad_response');
        return true;
      });
    }
  });
});

describe('Phase 5a calls', () => {
  it('POSTs the form to /sim/elections and parses the v5 job view', async () => {
    const answer = job({ kind: 'create', step: 'Signing in as the federal admin' });
    const { fetch, calls } = mockFetch(() => json(202, answer));
    const sim = createSimClient({ target: HOSTED, fetch });
    const form = {
      title: 'Spring <script>',
      options: [
        { optionId: 'team-a', label: 'Blue & "Co"', percent: 60 },
        { optionId: 'team-b', label: 'Red', percent: 35 },
        { optionId: 'team-c', label: 'Green', percent: 5 },
      ],
    };
    assert.deepEqual(await sim.createElection(form), answer);
    assert.equal(calls[0]?.url, `${ORIGIN}/sim/elections`);
    assert.equal(calls[0]?.init.method, 'POST');
    // The untrusted names travel only as JSON, never in the URL.
    assert.deepEqual(JSON.parse(calls[0]?.init.body as string), form);
    assert.ok(!calls[0]?.url.includes('Blue'));
    // A v4 job view (no electionId, kind randomize) is refused.
    const { fetch: f4 } = mockFetch(() => json(202, job4({ kind: 'randomize' })));
    await assert.rejects(
      createSimClient({ target: DEV, fetch: f4 }).createElection(form),
      (e: unknown) => {
        assert.ok(e instanceof ApiError);
        assert.equal(e.code, 'bad_response');
        return true;
      },
    );
  });

  it('POSTs Start next year with the year and confirm: true', async () => {
    const answer = job({ kind: 'next_year', step: 'Closing the open elections' });
    const { fetch, calls } = mockFetch(() => json(202, answer));
    assert.deepEqual(await createSimClient({ target: DEV, fetch }).nextYear(2027), answer);
    assert.equal(calls[0]?.url, '/sim/next-year');
    assert.deepEqual(JSON.parse(calls[0]?.init.body as string), { year: 2027, confirm: true });
    for (const code of [
      'demo_year_disabled',
      'demo_year_not_next',
      'demo_year_limit',
      'election_open',
    ]) {
      assert.ok(
        !describeError(new ApiError(409, code, 'server text')).includes('server text'),
        code,
      );
    }
  });

  it('checks in with the status token in the body only and parses the answer', async () => {
    const answer = {
      format: SIM_CHECK_IN_FORMAT,
      countyId: 'pine',
      applicationId: APP_ID,
      status: 'submitted',
      checkedIn: true,
    };
    const { fetch, calls } = mockFetch(() => json(200, answer));
    assert.deepEqual(await createSimClient({ target: HOSTED, fetch }).checkIn(HANDLE), answer);
    assert.equal(calls[0]?.url, `${ORIGIN}/sim/check-in`);
    assert.deepEqual(JSON.parse(calls[0]?.init.body as string), HANDLE);
    assert.ok(!calls[0]?.url.includes(STATUS_TOKEN));
    const headers = calls[0]?.init.headers as Record<string, string>;
    assert.equal(headers.authorization, undefined);
    // checkedIn only for a submitted application (schema refine).
    const { fetch: bad } = mockFetch(() => json(200, { ...answer, status: 'approved' }));
    await assert.rejects(createSimClient({ target: DEV, fetch: bad }).checkIn(HANDLE), ApiError);
  });

  it('runs the recovery check-in and parses the code, which is only in the answer', async () => {
    const answer = {
      format: SIM_RECOVERY_FORMAT,
      countyId: 'pine',
      applicationId: APP_ID,
      outcome: 'recovered',
      enrollmentCode: { code: CODE, expiresAt: AT },
    };
    const { fetch, calls } = mockFetch(() => json(200, answer));
    assert.deepEqual(await createSimClient({ target: DEV, fetch }).recoveryCheckIn(HANDLE), answer);
    assert.equal(calls[0]?.url, '/sim/recovery-check-in');
    // The enrollment passphrase: this page can show a 16-character recovery code.
    assert.deepEqual(JSON.parse(calls[0]?.init.body as string), {
      ...HANDLE,
      acceptLongCodes: true,
    });
    // revoked_held never carries a code; the others always do.
    for (const bad of [
      { ...answer, outcome: 'revoked_held' },
      { ...answer, enrollmentCode: null },
    ]) {
      const { fetch: f } = mockFetch(() => json(200, bad));
      await assert.rejects(
        createSimClient({ target: DEV, fetch: f }).recoveryCheckIn(HANDLE),
        ApiError,
      );
    }
    for (const code of ['no_registration', 'held_for_review', 'not_submitted', 'not_ready']) {
      assert.ok(
        !describeError(new ApiError(409, code, 'server text')).includes('server text'),
        code,
      );
    }
  });

  it('describes the create, register and next-year results with counts and years only', () => {
    const create = job({
      kind: 'create',
      state: 'succeeded',
      finishedAt: AT,
      electionId: 'sim-20270101-000000',
      result: {
        kind: 'create',
        electionId: 'sim-20270101-000000',
        title: 'Secret <name>',
        year: 2027,
        includeOptional: [],
        teams: [
          { optionId: 'team-a', label: 'Hidden A' },
          { optionId: 'team-b', label: 'Hidden B' },
        ],
        manifestHash: 'A'.repeat(43),
        followers: { open: 17, total: 18 },
        closedPrevious: 1,
      },
    });
    const text = jobResultText(create) ?? '';
    assert.equal(
      text,
      'Created sim-20270101-000000 for 2027: 17 of 18 state and county servers have it open so ' +
        'far; closed 1 earlier simulator election.',
    );
    assert.ok(!text.includes('Secret') && !text.includes('Hidden'));
    const register = job({
      kind: 'register',
      state: 'succeeded',
      finishedAt: AT,
      result: {
        kind: 'register',
        year: 2027,
        counties: [
          {
            countyId: 'pine',
            target: 3,
            enrolled: 3,
            registered: 2,
            renewed: 2,
            waiting: 1,
            failed: 0,
          },
        ],
      },
    });
    assert.equal(
      jobResultText(register),
      '2 of 3 simulated voters are registered for 2027; 2 renewed this run with the passkey they ' +
        'had; 1 still waiting.',
    );
    const next = job({
      kind: 'next_year',
      state: 'succeeded',
      finishedAt: AT,
      result: {
        kind: 'next_year',
        year: 2027,
        closedElections: 1,
        followers: { current: 18, total: 18 },
      },
    });
    assert.equal(
      jobResultText(next),
      'The demo is now in 2027 (1 open election closed first): 18 of 18 state and county ' +
        "servers have checked federal's signed record so far.",
    );
  });
});

describe('Phase 5b calls', () => {
  it('POSTs Count with the election and the lying trustee (or null)', async () => {
    const answer = job({ kind: 'count', step: 'Starting the count', electionId: 'sim-1' });
    const { fetch, calls } = mockFetch(() => json(202, answer));
    const sim = createSimClient({ target: HOSTED, fetch });
    assert.deepEqual(await sim.count('sim-1', 'auditor'), answer);
    await sim.count('sim-2');
    assert.deepEqual(
      calls.map((c) => [c.url, c.init.method, JSON.parse(c.init.body as string)]),
      [
        [`${ORIGIN}/sim/count`, 'POST', { electionId: 'sim-1', lyingTrustee: 'auditor' }],
        [`${ORIGIN}/sim/count`, 'POST', { electionId: 'sim-2', lyingTrustee: null }],
      ],
    );
  });

  it('POSTs Simulate cheating with exactly the request fields', async () => {
    const answer = job({ kind: 'cheat', step: 'Checking the election', electionId: 'sim-1' });
    const { fetch, calls } = mockFetch(() => json(202, answer));
    const sim = createSimClient({ target: DEV, fetch });
    const request = {
      electionId: 'sim-1',
      method: 'stuff' as const,
      countyId: 'pine',
      optionId: 'team-a',
      count: 12,
    };
    assert.deepEqual(
      await sim.cheat({ ...request, extra: 'never sent' } as typeof request),
      answer,
    );
    assert.equal(calls[0]?.url, '/sim/cheat');
    assert.deepEqual(JSON.parse(calls[0]?.init.body as string), request);
    // A v5 job view (no count or cheat kind) is refused.
    const { fetch: f5 } = mockFetch(() => json(202, { ...answer, kind: 'randomize' }));
    await assert.rejects(createSimClient({ target: DEV, fetch: f5 }).cheat(request), ApiError);
  });

  it('describes the count and cheat results with counts and ids only', () => {
    const count = job({
      kind: 'count',
      state: 'succeeded',
      finishedAt: AT,
      electionId: 'sim-1',
      result: {
        kind: 'count',
        electionId: 'sim-1',
        basisHash: 'A'.repeat(43),
        counties: [
          { countyId: 'pine', outcome: 'agreed', oddTier: null, reason: null },
          { countyId: 'cedar', outcome: 'two_of_three', oddTier: 'cedar', reason: null },
          { countyId: 'harbor', outcome: 'withheld', oddTier: null, reason: 'no_majority' },
        ],
        refusals: [
          {
            trusteeId: 'auditor',
            countyId: 'pine',
            contestId: 'president',
            optionId: 'team-a',
            at: AT,
          },
        ],
        results: { published: 6, total: 6 },
        certified: true,
        comparison: { counted: 10, simulated: 8, untallied: 1, people: 1 },
      },
    });
    assert.equal(
      jobResultText(count),
      'Counted sim-1: count basis 1 agreed, 1 two of three, 1 withheld; 1 false decryption ' +
        'share upload refused by federal; results verified at 6 of 6 servers; certified (record 6).',
    );
    const cheat = job({
      kind: 'cheat',
      state: 'succeeded',
      finishedAt: AT,
      electionId: 'sim-1',
      result: {
        kind: 'cheat',
        electionId: 'sim-1',
        method: 'edit',
        tierId: 'aurora',
        countyId: 'pine',
        optionId: 'team-b',
        requested: 3,
        affected: 2,
      },
    });
    assert.equal(
      jobResultText(cheat),
      "Simulated cheating (edit) in aurora's database, pine's ballots: 2 of 3 ballots rewritten (no more ballots were there to change).",
    );
    // With the config, tiers are named.
    assert.equal(
      jobResultText(cheat, cfg),
      "Simulated cheating (edit) in the State of Aurora's database, Pine County's ballots: 2 of 3 ballots rewritten (no more ballots were there to change).",
    );
  });

  it('describes the new error codes, with the server message where it names a tier', () => {
    assert.equal(
      describeError(new ApiError(409, 'results_missing', 'pine has not published yet')),
      'Not every database has published its results yet. Try again in a few seconds. (pine has ' +
        'not published yet)',
    );
    assert.match(
      describeError(new ApiError(400, 'invalid_share', 'the share of auditor for county pine')),
      /no valid proof.*\(the share of auditor for county pine\)$/,
    );
    assert.equal(
      describeError(new ApiError(409, 'cheat_limit', 'server text')),
      'This election already has 10 simulated cheats, the limit.',
    );
    for (const code of [
      'shares_exist',
      'basis_mismatch',
      'no_shares_needed',
      'snapshot_changed',
      'count_too_large',
      'election_not_closed',
      'cheat_unavailable',
      'unknown_option',
      'cheat_too_late',
      'not_closed',
      'lie_accepted',
    ]) {
      assert.ok(
        !describeError(new ApiError(409, code, 'server text')).includes('server text'),
        code,
      );
    }
    // The default message of a body without one is never appended.
    assert.equal(
      describeError(new ApiError(409, 'shares_missing', 'The server answered with HTTP 409.')),
      'Not every trustee has uploaded decryption shares yet.',
    );
  });
});

describe('my-code and staff grants', () => {
  const myCodeAnswer = (over: Partial<SimMyCodeResponse> = {}): SimMyCodeResponse => ({
    format: SIM_MY_CODE_FORMAT,
    countyId: 'pine',
    applicationId: APP_ID,
    status: 'registered',
    enrollmentCode: { code: CODE, expiresAt: AT },
    ...over,
  });
  const grantAnswer = (over: Partial<SimAccessGrant> = {}): SimAccessGrant => ({
    format: SIM_GRANT_FORMAT,
    role: 'registrar',
    tierId: 'pine',
    principalId: randomUUID(),
    code: CODE,
    expiresAt: AT,
    ...over,
  });

  it('POSTs the application id and status token in the body (never the URL)', async () => {
    const answer = myCodeAnswer();
    const { fetch, calls } = mockFetch(() => json(200, answer));
    const sim = createSimClient({ target: HOSTED, fetch });
    const req = { countyId: 'pine', applicationId: APP_ID, statusToken: STATUS_TOKEN };
    assert.deepEqual(await sim.myCode(req), answer);
    assert.equal(calls[0]?.url, `${ORIGIN}/sim/my-code`);
    assert.equal(calls[0]?.init.method, 'POST');
    // The enrollment passphrase: this page can show a 16-character code.
    assert.deepEqual(JSON.parse(calls[0]?.init.body as string), {
      ...req,
      acceptLongCodes: true,
    });
    assert.ok(!calls[0]?.url.includes(STATUS_TOKEN));
    const headers = calls[0]?.init.headers as Record<string, string>;
    assert.equal(headers.authorization, undefined);
    // review PP-1: the code that just failed travels only in the body, when known.
    await sim.myCode({ ...req, failedCode: 'K7M2-QX9P-H3N8-0001' });
    assert.deepEqual(JSON.parse(calls[1]?.init.body as string), {
      ...req,
      acceptLongCodes: true,
      failedCode: 'K7M2-QX9P-H3N8-0001',
    });
    assert.ok(!calls[1]?.url.includes('K7M2'));
  });

  it('parses a 16-character code (a registration with a passphrase) and its 14 days', async () => {
    const long = myCodeAnswer({
      enrollmentCode: { code: 'ABCD-EFGH-JKMN-PQRS', expiresAt: '2026-12-18T12:00:00.000Z' },
    });
    const { fetch } = mockFetch(() => json(200, long));
    const req = { countyId: 'pine', applicationId: APP_ID, statusToken: STATUS_TOKEN };
    assert.deepEqual(await createSimClient({ target: DEV, fetch }).myCode(req), long);
    for (const code of ['ABCD-EFGH-JKMN-PQR', 'ABCD-EFGH-JKMN-PQRS-TVWX']) {
      const bad = myCodeAnswer({ enrollmentCode: { code, expiresAt: AT } });
      const { fetch: f } = mockFetch(() => json(200, bad));
      await assert.rejects(createSimClient({ target: DEV, fetch: f }).myCode(req), ApiError);
    }
  });

  it('accepts "no code waiting" and refuses a code for an unregistered application', async () => {
    const none = myCodeAnswer({ enrollmentCode: null, status: 'submitted' });
    const { fetch } = mockFetch(() => json(200, none));
    const req = { countyId: 'pine', applicationId: APP_ID, statusToken: STATUS_TOKEN };
    assert.deepEqual(await createSimClient({ target: DEV, fetch }).myCode(req), none);
    for (const bad of [
      myCodeAnswer({ status: 'submitted' }), // a code only for registered (schema refine)
      { ...myCodeAnswer(), format: 'other' },
      { ...myCodeAnswer(), statusToken: STATUS_TOKEN }, // strict: no echo of the token
    ]) {
      const { fetch: f } = mockFetch(() => json(200, bad));
      await assert.rejects(createSimClient({ target: DEV, fetch: f }).myCode(req), (e: unknown) => {
        assert.ok(e instanceof ApiError);
        assert.equal(e.code, 'bad_response');
        return true;
      });
    }
  });

  it('maps my-code errors (404 not_found, 429 with retry-after, 503 tier_unavailable)', async () => {
    const req = { countyId: 'pine', applicationId: APP_ID, statusToken: STATUS_TOKEN };
    const cases: [number, string, Record<string, string>][] = [
      [404, 'not_found', {}],
      [429, 'rate_limited', { 'retry-after': '90' }],
      [503, 'tier_unavailable', {}],
    ];
    for (const [code, error, headers] of cases) {
      const fetch: FetchLike = async () =>
        new Response(JSON.stringify({ error }), {
          status: code,
          headers: { 'content-type': 'application/json', ...headers },
        });
      await assert.rejects(createSimClient({ target: HOSTED, fetch }).myCode(req), (e: unknown) => {
        assert.ok(e instanceof ApiError);
        assert.equal(e.status, code);
        assert.equal(e.code, error);
        if (code === 429) {
          assert.equal(e.retryAfterSeconds, 90);
          assert.match(describeError(e), /90 seconds/);
        }
        if (code === 503) assert.match(describeError(e), /county server could not be reached/);
        return true;
      });
    }
  });

  it('POSTs become-registrar { countyId } and become-admin {} and parses the grant', async () => {
    const reg = grantAnswer();
    const admin = grantAnswer({ role: 'admin', tierId: 'federal' });
    const { fetch, calls } = mockFetch((url) =>
      url.endsWith('/become-admin') ? json(201, admin) : json(201, reg),
    );
    const sim = createSimClient({ target: HOSTED, fetch });
    assert.deepEqual(await sim.becomeRegistrar('pine'), reg);
    assert.deepEqual(await sim.becomeAdmin(), admin);
    assert.deepEqual(
      calls.map((c) => [c.url, c.init.method, JSON.parse(c.init.body as string)]),
      [
        [`${ORIGIN}/sim/become-registrar`, 'POST', { countyId: 'pine' }],
        [`${ORIGIN}/sim/become-admin`, 'POST', {}],
      ],
    );
  });

  it('refuses a malformed grant and describes the grant errors', async () => {
    const { fetch } = mockFetch(() => json(201, { ...grantAnswer(), code: 'not a code' }));
    await assert.rejects(createSimClient({ target: DEV, fetch }).becomeAdmin(), (e: unknown) => {
      assert.ok(e instanceof ApiError);
      assert.equal(e.code, 'bad_response');
      return true;
    });
    for (const [code, re] of [
      ['grant_limit', /all the registrar and admin accounts/],
      ['grants_unavailable', /cannot create registrar or admin/],
      ['unknown_county', /does not know this county/],
      ['client_ip_required', /front door/],
      ['upstream_unavailable', /not answering/],
      ['election_limit', /most elections/],
      ['application_limit', /most applications/],
    ] as const) {
      assert.match(describeError(new ApiError(409, code, 'server text')), re, code);
    }
    assert.match(describeError(new ApiError(429, 'rate_limited', 'x', 3600)), /about 60 minutes/);
  });

  it('links a registrar to /manage/enroll?county=<id> and an admin to ?tier=<federal>', () => {
    const newTab = { target: '_blank', rel: 'noopener noreferrer' } as const;
    assert.deepEqual(grantNextSteps({ role: 'registrar', tierId: 'little-river' }), {
      enrollPath: '/manage/enroll?county=little-river',
      consolePath: '/manage/registrar?county=little-river',
      // A new tab, so the panel keeps the code shown once (review F5).
      enrollLink: { href: '/manage/enroll?county=little-river', ...newTab },
    });
    assert.deepEqual(grantNextSteps({ role: 'admin', tierId: 'federal' }), {
      enrollPath: '/manage/enroll?tier=federal',
      consolePath: '/manage/admin',
      enrollLink: { href: '/manage/enroll?tier=federal', ...newTab },
    });
  });

  it('a 429 status poll keeps the last status, paused; other failures hide the panel (F6)', () => {
    const last = status();
    const limited = new ApiError(429, 'rate_limited', 'too many requests', 42);
    assert.deepEqual(afterStatusFailure(last, limited), { status: last, pausedSeconds: 42 });
    // A short or missing retry-after still waits one retry interval.
    assert.deepEqual(
      afterStatusFailure(last, new ApiError(429, 'rate_limited', 'x', null)).pausedSeconds,
      SIM_POLL_RETRY_MS / 1000,
    );
    // Nothing shown yet, or any other failure: hidden.
    assert.deepEqual(afterStatusFailure(null, limited), { status: null, pausedSeconds: null });
    for (const err of [
      new ApiError(503, 'upstream_unavailable', 'x'),
      new ApiError(0, 'network_error', 'x'),
      new Error('boom'),
    ]) {
      assert.deepEqual(afterStatusFailure(last, err), { status: null, pausedSeconds: null });
    }
  });
});

describe('statusFailureNotice (review F1)', () => {
  it('treats a v5 document and a 404 from the v6 route as another version (Phase 5b)', async () => {
    const mismatch = {
      title: 'The simulator answered in a format this site does not understand',
      text:
        'This website and the demo server are different versions: the demo server needs ' +
        'updating to match. Retrying every 10 seconds.',
    };
    // A v5 document (what GET /sim/status/v5 serves to the 5a site) fails the v6 schema.
    const { cheat: _c, ...v5 } = { ...status(), format: SIM_STATUS_V5_FORMAT };
    const { fetch } = mockFetch(() => json(200, v5));
    const err = await createSimClient({ target: DEV, fetch })
      .status()
      .then(
        () => null,
        (e: unknown) => e,
      );
    assert.deepEqual(statusFailureNotice(err), mismatch);
    // A simulator from before Phase 5b has no /sim/status/v6 route at all.
    const { fetch: f404 } = mockFetch(() => json(404, { error: 'not_found' }));
    const err404 = await createSimClient({ target: DEV, fetch: f404 })
      .status()
      .then(
        () => null,
        (e: unknown) => e,
      );
    assert.ok(err404 instanceof ApiError && err404.status === 404);
    assert.deepEqual(statusFailureNotice(err404), mismatch);
  });

  it('tells an older or newer simulator apart from one that does not answer', async () => {
    // An older demo server: its status has the v2 format, which this site refuses.
    const { fetch } = mockFetch(() => json(200, { ...status(), format: 'vs-sim-status/v2' }));
    const err = await createSimClient({ target: DEV, fetch })
      .status()
      .then(
        () => null,
        (e: unknown) => e,
      );
    assert.deepEqual(statusFailureNotice(err), {
      title: 'The simulator answered in a format this site does not understand',
      text:
        'This website and the demo server are different versions: the demo server needs ' +
        'updating to match. Retrying every 10 seconds.',
    });
    const notAnswering = {
      title: 'The simulator is not answering',
      text: 'It runs inside npm run demo and the hosted demo. Retrying every 10 seconds.',
    };
    for (const e of [
      new ApiError(0, 'network_error', 'x'),
      new ApiError(503, 'unavailable', 'x'),
      new ApiError(502, 'bad_response', 'x'),
      new Error('x'),
      null,
    ]) {
      assert.deepEqual(statusFailureNotice(e), notAnswering);
    }
    assert.match(statusFailureNotice(new SimUnavailableError()).title, /no simulator/);
  });
});

describe('panel helpers', () => {
  it('polls every second while a job runs, every 5 s idle, every 10 s after a failure', () => {
    assert.equal(simPollDelay({ ok: true, running: true }), SIM_POLL_RUNNING_MS);
    assert.equal(simPollDelay({ ok: true, running: false }), SIM_POLL_IDLE_MS);
    assert.equal(simPollDelay({ ok: false, running: true }), SIM_POLL_RETRY_MS);
    assert.deepEqual(
      [SIM_POLL_RUNNING_MS, SIM_POLL_IDLE_MS, SIM_POLL_RETRY_MS],
      [1000, 5000, 10000],
    );
  });

  it('enables the buttons whenever idle, ready or not (each job runs setup first)', () => {
    assert.equal(actionsEnabled(null), false);
    assert.equal(actionsEnabled(status()), true);
    // Not ready (setup failed, or a sign-in was lost): a button is how setup is retried.
    assert.equal(actionsEnabled(status({ ready: false })), true);
    assert.equal(actionsEnabled(status({ job: job() })), false);
    assert.equal(jobRunning(status({ job: job() })), true);
    const finished = job({
      state: 'failed',
      finishedAt: AT,
      error: { code: 'tier_error', message: 'pine answered 500' },
    });
    assert.equal(actionsEnabled(status({ job: finished })), true);
  });

  it('parses the scale input', () => {
    assert.deepEqual(parseScale(''), { ok: true, request: {} });
    assert.deepEqual(parseScale('  '), { ok: true, request: {} });
    assert.deepEqual(parseScale('0.5'), { ok: true, request: { scale: 0.5 } });
    assert.deepEqual(parseScale('10'), { ok: true, request: { scale: 10 } });
    for (const bad of ['0', '-1', '10.5', 'abc', '1e3', 'Infinity', '1,5']) {
      assert.equal(parseScale(bad).ok, false, bad);
    }
  });

  it('formats progress', () => {
    assert.equal(jobProgressText(job()), '1 of 6');
    assert.equal(jobProgressText(job({ done: 0, total: 0 })), null);
  });

  it('describes the public limits in words', () => {
    assert.equal(rateText({ max: 4, windowS: 3600 }), '4 per hour');
    assert.equal(rateText({ max: 30, windowS: 600 }), '30 per 10 minutes');
    assert.equal(rateText({ max: 2, windowS: 7200 }), '2 per 2 hours');
    assert.equal(rateText({ max: 1, windowS: 60 }), '1 per minute');
    assert.equal(rateText({ max: 1, windowS: 45 }), '1 per 45 seconds');
    const lines = limitsDescription(publicLimits());
    assert.match(
      lines[0] ?? '',
      /^New election: at most 4 per hour from you, 12 per hour in total\.$/,
    );
    assert.equal(
      lines[1],
      `Starting any job (new election, registration, voting, closing, next year, count, ` +
        `simulated cheating): at most ${rateText(publicLimits().jobsPerClient)} from you. One job ` +
        'runs at a time for everyone.',
    );
    assert.ok(lines.includes('Count: at most 4 per hour from you, 12 per hour in total.'));
    assert.ok(
      lines.includes(
        'Simulate cheating: at most 4 per hour from you, 12 per hour in total; 1 to 50 ballots ' +
          'each time, and at most 10 simulated cheats per election.',
      ),
    );
    assert.ok(lines.includes('Start next year: at most 2 per hour from you, 4 per hour in total.'));
    assert.ok(
      lines.includes(
        'DMV check-ins: at most 30 per 10 minutes from you. Passkey recovery ("Lost your ' +
          'passkey?"): at most 10 per 10 minutes from you.',
      ),
    );
    assert.ok(lines.every((l) => !/approv/i.test(l)));
    assert.ok(lines.some((l) => l.includes(`${SIM_GRANTS_TOTAL} ever`)));
    assert.ok(lines.some((l) => l.includes(`newest ${SIM_PUBLIC_KEPT_ELECTIONS}`)));
    assert.ok(
      lines.includes('Simulate voting: at most 4 per hour from you, 12 per hour in total.'),
    );
    assert.ok(lines.includes('Close voting: at most 4 per hour from you, 12 per hour in total.'));
  });
});

function publicLimits() {
  return {
    ...SIM_PUBLIC_LIMITS,
    grantsTotal: SIM_GRANTS_TOTAL,
    keptElections: SIM_PUBLIC_KEPT_ELECTIONS,
    cheatsPerElection: SIM_CHEAT.perElection,
    cheatMaxBallots: SIM_CHEAT.maxBallots,
  };
}

describe('the automatic simulated registrar in words', () => {
  const NOW = Date.parse(AT);
  const pass = (over: Partial<NonNullable<SimAutoApprove['lastPass']>> = {}) => ({
    finishedAt: new Date(NOW - 5000).toISOString(),
    countiesChecked: 6,
    countiesSkipped: 0,
    approved: 0,
    codesIssued: 0,
    problem: null,
    ...over,
  });

  it('says when it is off (no detail before any pass)', () => {
    assert.deepEqual(autoApproveText(autoApprove({ enabled: false, state: 'off' }), NOW), {
      summary:
        'Automatic approval is off in this simulator: approve applications yourself as a county ' +
        'registrar (Become a registrar below).',
      detail: null,
      problem: null,
    });
  });

  it('says it waits for the setup', () => {
    assert.deepEqual(autoApproveText(autoApprove({ state: 'waiting_for_setup' }), NOW), {
      summary:
        'The simulated registrar starts approving applications once the simulator has signed in ' +
        'its county registrars. Starting any job on an election page retries the setup.',
      detail: 'No check has finished yet.',
      problem: null,
    });
  });

  it('says what it does when on, before any pass', () => {
    assert.deepEqual(autoApproveText(autoApprove(), NOW), {
      summary:
        'A simulated registrar approves applications from the website automatically, in every ' +
        "county: at once after the applicant's DMV check-in, otherwise after about 20 seconds. " +
        "It never touches the simulated voters' applications, and it leaves applications held " +
        'for review to a human registrar.',
      detail: 'No check has finished yet.',
      problem: null,
    });
  });

  it('describes the last pass and the totals (singular and plural)', () => {
    const one = autoApproveText(
      autoApprove({
        lastPass: pass({ approved: 1, codesIssued: 1 }),
        totals: { passes: 3, approved: 1, codesIssued: 1 },
      }),
      NOW,
    );
    assert.equal(
      one.detail,
      'Last check 5 seconds ago: 1 approval, 1 code issued. Since the simulator started: ' +
        '1 approval, 1 code issued.',
    );
    assert.equal(one.problem, null);
    const many = autoApproveText(
      autoApprove({
        lastPass: pass({ approved: 0, codesIssued: 2, countiesSkipped: 1 }),
        totals: { passes: 9, approved: 12, codesIssued: 0 },
      }),
      NOW,
    );
    assert.equal(
      many.detail,
      'Last check 5 seconds ago: 0 approvals, 2 codes issued, 1 county skipped. Since the ' +
        'simulator started: 12 approvals, 0 codes issued.',
    );
    const skipped = autoApproveText(
      autoApprove({ lastPass: pass({ countiesSkipped: 3, finishedAt: AT }) }),
      NOW,
    );
    assert.equal(
      skipped.detail,
      'Last check just now: 0 approvals, 0 codes issued, 3 counties skipped. Since the ' +
        'simulator started: 0 approvals, 0 codes issued.',
    );
  });

  it('names the last problem by message and code', () => {
    const t = autoApproveText(
      autoApprove({
        lastPass: pass({
          countiesSkipped: 1,
          problem: { code: 'tier_unreachable', message: 'pine did not answer' },
        }),
      }),
      NOW,
    );
    assert.equal(t.problem, 'Last problem: pine did not answer (tier_unreachable)');
  });

  it('keeps a pass run by hand visible while off', () => {
    const t = autoApproveText(
      autoApprove({ enabled: false, state: 'off', lastPass: pass({ approved: 2 }) }),
      NOW,
    );
    assert.match(t.detail ?? '', /^Last check 5 seconds ago: 2 approvals/);
  });

  it('formats how long ago', () => {
    assert.equal(agoText(-500), 'just now');
    assert.equal(agoText(0), 'just now');
    assert.equal(agoText(1999), 'just now');
    assert.equal(agoText(2000), '2 seconds ago');
    assert.equal(agoText(119_000), '119 seconds ago');
    assert.equal(agoText(120_000), '2 minutes ago');
    assert.equal(agoText(45 * 60_000), '45 minutes ago');
  });
});
