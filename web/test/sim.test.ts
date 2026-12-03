// web/src/lib/sim.ts (DESIGN 15, 20; hosting spec 5.2, 5.3): the simulator client. Production
// without an API origin never calls fetch; with one, every call goes to <origin>/sim/...; status
// answers are parsed with SimStatusSchema; POSTs send JSON with the right body; my-code and the
// become-* grants are parsed with their schemas; polling delays; the scale input; limit texts.
// Site restructure (A8): no Approve pending action and no request to /sim/approve-pending; the v3
// status's autoApprove in words; the staff enroll and console paths under /manage.
// Phase 4b: the status comes from GET /sim/status/v4 (v4 accepted; a v3 document or a 404 from an
// older simulator gives the version-mismatch notice); Simulate voting and Close voting start with
// {} bodies; Close voting asks first; the vote and close results and limits in words.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  SIM_GRANT_FORMAT,
  SIM_GRANTS_TOTAL,
  SIM_MY_CODE_FORMAT,
  SIM_PUBLIC_KEPT_ELECTIONS,
  SIM_PUBLIC_LIMITS,
  SIM_STATUS_FORMAT,
  type SimAccessGrant,
  type SimAutoApprove,
  type SimJobView,
  type SimMyCodeResponse,
  type SimStatus,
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

const job = (over: Partial<SimJobView> = {}): SimJobView => ({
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

const status = (over: Partial<SimStatus> = {}): SimStatus => ({
  format: SIM_STATUS_FORMAT,
  ready: true,
  setup: { admin: true, registrars: [{ countyId: 'pine', ready: true }] },
  election: null,
  voters: [{ countyId: 'pine', defaultTarget: 3, simulated: 0, enrolled: 0 }],
  job: null,
  mode: 'local',
  codesWaiting: 0,
  autoApprove: autoApprove(),
  access: { available: true, registrarGrants: 0, adminGrants: 0, remaining: 500 },
  limits: null,
  voting: null,
  ...over,
});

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
    await assert.rejects(sim.start('register', { scale: 2 }), SimUnavailableError);
    await assert.rejects(
      sim.myCode({ countyId: 'pine', applicationId: APP_ID, statusToken: STATUS_TOKEN }),
      SimUnavailableError,
    );
    await assert.rejects(sim.becomeRegistrar('pine'), SimUnavailableError);
    await assert.rejects(sim.becomeAdmin(), SimUnavailableError);
    assert.equal(calls.length, 0);
  });

  it('in production with an API origin calls <origin>/sim/... cross-origin', async () => {
    const s = status({ mode: 'public', limits: publicLimits() });
    const { fetch, calls } = mockFetch((url) =>
      url.endsWith('/status/v4') ? json(200, s) : json(202, job()),
    );
    const sim = createSimClient({ target: HOSTED, fetch });
    assert.equal(sim.available, true);
    assert.deepEqual(await sim.status(), s);
    await sim.start('randomize');
    assert.deepEqual(
      calls.map((c) => c.url),
      [`${ORIGIN}/sim/status/v4`, `${ORIGIN}/sim/randomize`],
    );
    for (const c of calls) {
      const headers = c.init.headers as Record<string, string>;
      assert.equal(headers.authorization, undefined); // no credentials header to the simulator
      assert.equal(c.init.credentials, undefined); // no cookies either
    }
  });

  it('reads and parses GET /sim/status/v4 (same-origin path, no credentials header)', async () => {
    const s = status({ job: job() });
    const { fetch, calls } = mockFetch(() => json(200, s));
    const sim = createSimClient({ target: DEV, fetch });
    assert.equal(sim.available, true);
    assert.deepEqual(await sim.status(), s);
    assert.equal(calls[0]?.url, '/sim/status/v4');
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

  it('POSTs JSON to each action path with {} or the register body', async () => {
    const answer = job();
    const { fetch, calls } = mockFetch(() => json(202, answer));
    const sim = createSimClient({ target: DEV, fetch });
    assert.deepEqual(await sim.start('randomize'), answer);
    await sim.start('register');
    await sim.start('register', { scale: 0.5 });
    await sim.start('register', { perCounty: 2 });
    await sim.start('vote');
    await sim.start('close');
    // A register body is never sent with vote or close.
    await sim.start('vote', { scale: 2 });
    const expected: [string, unknown][] = [
      ['/sim/randomize', {}],
      ['/sim/register', {}],
      ['/sim/register', { scale: 0.5 }],
      ['/sim/register', { perCounty: 2 }],
      ['/sim/vote', {}],
      ['/sim/close', {}],
      ['/sim/vote', {}],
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
      createSimClient({ target: DEV, fetch }).start('randomize'),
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
      ['randomize', 'register', 'vote', 'close'],
    );
    assert.deepEqual(
      SIM_ACTIONS.map((a) => a.path),
      ['/sim/randomize', '/sim/register', '/sim/vote', '/sim/close'],
    );
    assert.deepEqual(
      SIM_ACTIONS.map((a) => a.label),
      ['Randomize election', 'Simulate registration', 'Simulate voting', 'Close voting'],
    );
    // Only Close voting asks first: it cannot be undone.
    assert.deepEqual(
      SIM_ACTIONS.filter((a) => a.confirm).map((a) => a.action),
      ['close'],
    );
    assert.deepEqual(SIM_JOB_LABELS, {
      setup: 'Setup',
      randomize: 'Randomize election',
      register: 'Simulate registration',
      vote: 'Simulate voting',
      close: 'Close voting',
    });
  });

  it('says what Close voting does before it runs', () => {
    assert.equal(
      closeConfirmText('sim-20261202-101500'),
      'Close sim-20261202-101500? Every tier stops accepting ballots and each county deletes ' +
        'which alias belongs to which voter.',
    );
    assert.match(closeConfirmText(null), /^Close the newest open simulator election\? /);
  });

  it('accepts a v4 status with a voting summary and vote/close jobs', async () => {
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
    });
    const s = status({
      job: voteJob,
      voting: {
        electionId: 'sim-20261202-101500',
        counties: [{ countyId: 'pine', target: 2, voted: 2 }],
      },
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
      url.endsWith('/status/v4') ? json(200, status()) : json(202, job()),
    );
    const sim = createSimClient({ target: DEV, fetch });
    await sim.status();
    for (const a of SIM_ACTIONS) await sim.start(a.action);
    // An unknown action (an old caller) is refused before any request.
    await assert.rejects(sim.start('approve_pending' as never), /unknown action/);
    assert.ok(calls.length > 0);
    for (const c of calls) assert.ok(!c.url.includes('approve-pending'), c.url);
  });

  it('accepts the v3 status with its autoApprove view and refuses a v2 one', async () => {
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
      { ...status(), autoApprove: autoApprove({ enabled: false, state: 'on' }) },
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
    assert.deepEqual(JSON.parse(calls[0]?.init.body as string), req);
    assert.ok(!calls[0]?.url.includes(STATUS_TOKEN));
    const headers = calls[0]?.init.headers as Record<string, string>;
    assert.equal(headers.authorization, undefined);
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
  it('treats a v3 document and a 404 from the v4 route as another version (Phase 4b)', async () => {
    const mismatch = {
      title: 'The simulator answered in a format this site does not understand',
      text:
        'This website and the demo server are different versions: the demo server needs ' +
        'updating to match. Retrying every 10 seconds.',
    };
    // A v3 document (what GET /sim/status serves to older sites) fails the v4 schema.
    const { voting: _v, ...v3 } = { ...status(), format: 'vs-sim-status/v3' };
    const { fetch } = mockFetch(() => json(200, v3));
    const err = await createSimClient({ target: DEV, fetch })
      .status()
      .then(
        () => null,
        (e: unknown) => e,
      );
    assert.deepEqual(statusFailureNotice(err), mismatch);
    // A simulator from before Phase 4b has no /sim/status/v4 route at all.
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
      /^Randomize election: at most 4 per hour from you, 12 per hour in total\.$/,
    );
    assert.equal(
      lines[1],
      `Starting any job (randomize, registration, voting, closing): at most ` +
        `${rateText(publicLimits().jobsPerClient)} from you. One job runs at a time for everyone.`,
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
        'its county registrars. Press any button above to retry the setup.',
      detail: 'No check has finished yet.',
      problem: null,
    });
  });

  it('says what it does when on, before any pass', () => {
    assert.deepEqual(autoApproveText(autoApprove(), NOW), {
      summary:
        'A simulated registrar approves applications from the website automatically, in every ' +
        "county, within a few seconds. It never touches the simulated voters' applications, and " +
        'it leaves applications held for review to a human registrar.',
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
