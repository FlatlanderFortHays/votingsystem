// web/src/lib/sim.ts (DESIGN 15, 20): the test-controls panel's simulator client. Production mode
// (the public site) never calls fetch; status answers are parsed with SimStatusSchema; POSTs send
// JSON with the right body; polling delays; the scale input; manual codes past their expiry.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { SIM_STATUS_FORMAT, type SimJobView, type SimStatus } from '@vs/shared';
import { ApiError, type FetchLike } from '../src/lib/api.js';
import {
  actionsEnabled,
  activeManualCodes,
  createSimClient,
  jobProgressText,
  jobRunning,
  parseScale,
  shortApplicationId,
  SIM_ACTIONS,
  SIM_POLL_IDLE_MS,
  SIM_POLL_RETRY_MS,
  SIM_POLL_RUNNING_MS,
  simPollDelay,
  SimUnavailableError,
} from '../src/lib/sim.js';

const AT = '2026-12-01T12:00:00.000Z';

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
  manualCodes: [],
  ...over,
});

describe('createSimClient', () => {
  it('in production mode never calls fetch', async () => {
    const { fetch, calls } = mockFetch(() => json(200, status()));
    const sim = createSimClient({ mode: 'production', fetch });
    assert.equal(sim.available, false);
    await assert.rejects(sim.status(), SimUnavailableError);
    for (const a of SIM_ACTIONS) await assert.rejects(sim.start(a.action), SimUnavailableError);
    await assert.rejects(sim.start('register', { scale: 2 }), SimUnavailableError);
    assert.equal(calls.length, 0);
  });

  it('reads and parses GET /sim/status (same-origin path, no credentials header)', async () => {
    const s = status({ job: job() });
    const { fetch, calls } = mockFetch(() => json(200, s));
    const sim = createSimClient({ mode: 'dev', fetch });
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
      await assert.rejects(createSimClient({ mode: 'dev', fetch }).status(), (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.code, 'bad_response');
        return true;
      });
    }
  });

  it('POSTs JSON to each action path with {} or the register body', async () => {
    const answer = job();
    const { fetch, calls } = mockFetch(() => json(202, answer));
    const sim = createSimClient({ mode: 'dev', fetch });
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
      createSimClient({ mode: 'dev', fetch }).start('randomize'),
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

  it('formats progress and application ids', () => {
    assert.equal(jobProgressText(job()), '1 of 6');
    assert.equal(jobProgressText(job({ done: 0, total: 0 })), null);
    assert.equal(shortApplicationId('0123abcd-0000-4000-8000-000000000000'), '0123abcd');
  });

  it('drops manual codes past their expiry and sorts by expiry', () => {
    const now = Date.parse(AT);
    const code = (expiresAt: string) => ({
      countyId: 'pine',
      applicationId: randomUUID(),
      code: 'ABCD-EFGH-JKMN',
      expiresAt,
    });
    const late = code('2026-12-01T12:10:00.000Z');
    const soon = code('2026-12-01T12:01:00.000Z');
    const gone = code('2026-12-01T11:59:59.000Z');
    assert.deepEqual(activeManualCodes([late, gone, soon], now), [soon, late]);
  });
});
