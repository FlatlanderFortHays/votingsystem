// web/src/lib/sim.ts (DESIGN 15, 20; hosting spec 5.2, 5.3): the simulator client. Production
// without an API origin never calls fetch; with one, every call goes to <origin>/sim/...; status
// answers are parsed with SimStatusSchema; POSTs send JSON with the right body; my-code and the
// become-* grants are parsed with their schemas; polling delays; the scale input; limit texts.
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
  type SimJobView,
  type SimMyCodeResponse,
  type SimStatus,
} from '@vs/shared';
import { ApiError, type FetchLike } from '../src/lib/api.js';
import { describeError } from '../src/lib/messages.js';
import {
  actionsEnabled,
  afterStatusFailure,
  createSimClient,
  grantNextSteps,
  jobProgressText,
  jobRunning,
  limitsDescription,
  parseScale,
  rateText,
  SIM_ACTIONS,
  SIM_POLL_IDLE_MS,
  SIM_POLL_RETRY_MS,
  SIM_POLL_RUNNING_MS,
  simPollDelay,
  SimUnavailableError,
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
  access: { available: true, registrarGrants: 0, adminGrants: 0, remaining: 500 },
  limits: null,
  ...over,
});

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
      url.endsWith('/status') ? json(200, s) : json(202, job()),
    );
    const sim = createSimClient({ target: HOSTED, fetch });
    assert.equal(sim.available, true);
    assert.deepEqual(await sim.status(), s);
    await sim.start('approve_pending');
    assert.deepEqual(
      calls.map((c) => c.url),
      [`${ORIGIN}/sim/status`, `${ORIGIN}/sim/approve-pending`],
    );
    for (const c of calls) {
      const headers = c.init.headers as Record<string, string>;
      assert.equal(headers.authorization, undefined); // no credentials header to the simulator
      assert.equal(c.init.credentials, undefined); // no cookies either
    }
  });

  it('reads and parses GET /sim/status (same-origin path, no credentials header)', async () => {
    const s = status({ job: job() });
    const { fetch, calls } = mockFetch(() => json(200, s));
    const sim = createSimClient({ target: DEV, fetch });
    assert.equal(sim.available, true);
    assert.deepEqual(await sim.status(), s);
    assert.equal(calls[0]?.url, '/sim/status');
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
    await sim.start('approve_pending');
    const expected: [string, unknown][] = [
      ['/sim/randomize', {}],
      ['/sim/register', {}],
      ['/sim/register', { scale: 0.5 }],
      ['/sim/register', { perCounty: 2 }],
      ['/sim/approve-pending', {}],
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
      ['randomize', 'register', 'approve_pending'],
    );
    assert.equal(new Set(SIM_ACTIONS.map((a) => a.path)).size, SIM_ACTIONS.length);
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

  it('links a registrar to /enroll?county=<id> and an admin to /enroll?tier=<federal>', () => {
    const newTab = { target: '_blank', rel: 'noopener noreferrer' } as const;
    assert.deepEqual(grantNextSteps({ role: 'registrar', tierId: 'pine' }), {
      enrollPath: '/enroll?county=pine',
      consolePath: '/registrar',
      // A new tab, so the panel keeps the code shown once (review F5).
      enrollLink: { href: '/enroll?county=pine', ...newTab },
    });
    assert.deepEqual(grantNextSteps({ role: 'admin', tierId: 'federal' }), {
      enrollPath: '/enroll?tier=federal',
      consolePath: '/admin',
      enrollLink: { href: '/enroll?tier=federal', ...newTab },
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
    assert.ok(lines.some((l) => l.includes(`${SIM_GRANTS_TOTAL} ever`)));
    assert.ok(lines.some((l) => l.includes(`newest ${SIM_PUBLIC_KEPT_ELECTIONS}`)));
  });
});

function publicLimits() {
  return {
    ...SIM_PUBLIC_LIMITS,
    grantsTotal: SIM_GRANTS_TOTAL,
    keptElections: SIM_PUBLIC_KEPT_ELECTIONS,
  };
}
