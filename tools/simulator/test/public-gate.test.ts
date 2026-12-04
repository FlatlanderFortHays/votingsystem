// The public /sim gate (hosting spec 4.2) and its limits (4.5): the simulator of `npm run host`,
// reached only through the front proxy, which rewrites Host to 127.0.0.1:<port> and sets exactly
// one cf-connecting-ip. Host first; then only the production Origin; a CORS preflight for that
// origin only; a valid cf-connecting-ip on everything but a preflight; the POST rules as in local
// mode. Every answer is no-store and nosniff and carries a CORS grant exactly when the request's
// Origin is the production origin. The limits: status counted on every request, job starts and
// Randomize counted only when the job actually starts, all per client (an IPv6 /64) except the
// global Randomize limit. Phase 4b: GET /sim/status/v4 shares the status limit with the frozen v3
// /sim/status; Simulate voting and Close voting are 4 per hour per client and 12 per hour in total,
// counted only when the job starts. Phase 5a: GET /sim/status/v5 shares the status limit; POST
// /sim/elections counts with Randomize; Start next year is 2 per hour per client and 4 per hour in
// total (counted only when the job starts); the DMV check-in (30 per 10 minutes) and the recovery
// check-in (10 per 10 minutes) count every attempt; the multiplier scales the per-client ones only.
// Phase 5b: GET /sim/status/v6 shares the status limit too; v5 is frozen (its limits keep only the
// v5 keys), and v6 adds Count and Simulate cheating (4 per hour per client, 12 per hour in total
// each; their counting is tested in count.test.ts and cheat.test.ts) with the cheat bounds.
// No tier is reachable: jobs fail fast, which is all the limits need.
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { after, before, describe, it } from 'node:test';
import type { LightMyRequestResponse } from 'fastify';
import {
  ErrorBodySchema,
  SIM_PUBLIC_LIMITS,
  SimJobViewSchema,
  SimJobViewV5Schema,
  SimStatusSchema,
  SimStatusV3Schema,
  SimStatusV5Schema,
  SimStatusV6Schema,
} from '@vs/shared';
import { SIM_BODY_LIMIT } from '../src/index.js';
import {
  clientIp,
  corsHeaders,
  PROD_ORIGIN,
  publicRequest,
  simRequest,
  startTestSim,
  testClock,
  waitFor,
  WEB_ORIGIN,
  type TestSim,
} from './helpers.js';

const NOW = new Date('2026-12-02T10:00:00.000Z');

function assertCommon(res: LightMyRequestResponse, label: string): void {
  assert.equal(res.headers['cache-control'], 'no-store', label);
  assert.equal(res.headers['x-content-type-options'], 'nosniff', label);
}

/** The CORS grant on an ordinary answer for the production origin. */
function assertGrant(res: LightMyRequestResponse, label: string): void {
  assert.equal(res.headers['access-control-allow-origin'], PROD_ORIGIN, label);
  assert.equal(res.headers['vary'], 'Origin', label);
  assert.equal(res.headers['access-control-expose-headers'], 'retry-after', label);
  assert.equal(res.headers['access-control-allow-methods'], undefined, label);
}

function expectError(
  res: LightMyRequestResponse,
  status: number,
  error: string,
  label: string,
): void {
  assert.equal(res.statusCode, status, `${label}: ${res.body}`);
  assert.equal(ErrorBodySchema.parse(res.json()).error, error, label);
  assert.match(String(res.headers['content-type']), /^application\/json/, label);
  assertCommon(res, label);
}

function preflight(
  t: TestSim,
  headers: Record<string, string>,
  path = '/sim/randomize',
): Promise<LightMyRequestResponse> {
  return t.sim.app.inject({
    method: 'OPTIONS',
    url: path,
    headers: { host: `127.0.0.1:${t.port}`, ...headers },
  });
}

describe('public simulator gate', () => {
  let t: TestSim;
  before(async () => {
    t = await startTestSim({ mode: 'public', now: () => NOW });
  });
  after(async () => {
    await t?.close();
  });

  it('refuses any other Host first, even with the production Origin and a client address', async () => {
    for (const host of ['evil.example', `evil.example:${t.port}`, `127.0.0.1:${t.port + 1}`]) {
      const res = await publicRequest(t, { path: '/sim/status', host });
      expectError(res, 403, 'forbidden_host', host);
      // An answer to the production origin is still readable by the site.
      assertGrant(res, host);
      expectError(
        await preflight(t, { host, origin: PROD_ORIGIN, 'access-control-request-method': 'POST' }),
        403,
        'forbidden_host',
        `OPTIONS ${host}`,
      );
    }
  });

  it('answers only the production Origin; others get no CORS grant', async () => {
    for (const origin of [WEB_ORIGIN, 'https://evil.example', `${PROD_ORIGIN}/`, 'null']) {
      for (const method of ['GET', 'POST'] as const) {
        const path = method === 'GET' ? '/sim/status' : '/sim/randomize';
        const res = await publicRequest(t, { method, path, origin });
        expectError(res, 403, 'forbidden_origin', `${method} ${origin}`);
        assert.deepEqual(corsHeaders(res), [], origin);
      }
    }
    // A GET without Origin (curl, the health check) passes and gets no grant.
    const plain = await publicRequest(t, { path: '/sim/status', origin: null });
    assert.equal(plain.statusCode, 200);
    assertCommon(plain, 'no origin');
    assert.deepEqual(corsHeaders(plain), []);
    // The production origin gets the grant.
    const ok = await publicRequest(t, { path: '/sim/status' });
    assert.equal(ok.statusCode, 200);
    assertCommon(ok, 'production origin');
    assertGrant(ok, 'production origin');
    // A POST needs the Origin.
    expectError(
      await publicRequest(t, { method: 'POST', path: '/sim/randomize', origin: null }),
      403,
      'forbidden_origin',
      'POST without origin',
    );
  });

  it('a preflight for GET or POST with content-type from the production origin is granted', async () => {
    for (const [method, headers] of [
      ['POST', 'content-type'],
      ['POST', 'Content-Type'],
      ['POST', ' content-type , CONTENT-TYPE'],
      ['GET', undefined],
      ['POST', undefined],
    ] as const) {
      const h: Record<string, string> = {
        origin: PROD_ORIGIN,
        'access-control-request-method': method,
      };
      if (headers !== undefined) h['access-control-request-headers'] = headers;
      // No cf-connecting-ip: a preflight needs none.
      const res = await preflight(t, h);
      const label = `${method} ${headers ?? '(none)'}`;
      assert.equal(res.statusCode, 204, `${label}: ${res.body}`);
      assert.equal(res.body, '', label);
      assert.equal(res.headers['access-control-allow-origin'], PROD_ORIGIN, label);
      assert.equal(res.headers['access-control-allow-methods'], 'GET, POST', label);
      assert.equal(res.headers['access-control-allow-headers'], 'content-type', label);
      assert.equal(res.headers['access-control-max-age'], '600', label);
      assert.equal(res.headers['vary'], 'Origin', label);
      assertCommon(res, label);
    }
    // Every /sim path, including the new routes.
    for (const path of [
      '/sim/status',
      '/sim/status/v4',
      '/sim/my-code',
      '/sim/become-registrar',
      '/sim/vote',
      '/sim/close',
    ]) {
      const res = await preflight(
        t,
        { origin: PROD_ORIGIN, 'access-control-request-method': 'POST' },
        path,
      );
      assert.equal(res.statusCode, 204, path);
    }
  });

  it('refuses every other preflight', async () => {
    const refusals: Record<string, string>[] = [
      { origin: PROD_ORIGIN, 'access-control-request-method': 'PUT' },
      { origin: PROD_ORIGIN, 'access-control-request-method': 'DELETE' },
      { origin: PROD_ORIGIN, 'access-control-request-method': 'post' },
      { origin: PROD_ORIGIN }, // no request method
      {
        origin: PROD_ORIGIN,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization',
      },
      {
        origin: PROD_ORIGIN,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type, x-vs-signature',
      },
      {
        origin: PROD_ORIGIN,
        'access-control-request-method': 'POST',
        'access-control-request-headers': '',
      },
      { 'access-control-request-method': 'POST' }, // no origin
    ];
    for (const headers of refusals) {
      const res = await preflight(t, headers);
      const label = JSON.stringify(headers);
      expectError(res, 403, 'cors_forbidden', label);
      assert.equal(res.headers['access-control-allow-methods'], undefined, label);
      assert.equal(res.headers['access-control-max-age'], undefined, label);
      if (headers.origin === PROD_ORIGIN) assertGrant(res, label);
      else assert.deepEqual(corsHeaders(res), [], label);
    }
    // A foreign origin is refused before the preflight rules, without any grant.
    for (const origin of ['https://evil.example', WEB_ORIGIN]) {
      const res = await preflight(t, { origin, 'access-control-request-method': 'POST' });
      expectError(res, 403, 'forbidden_origin', origin);
      assert.deepEqual(corsHeaders(res), [], origin);
    }
  });

  it('other methods are 405', async () => {
    for (const method of ['PUT', 'DELETE', 'PATCH']) {
      const res = await publicRequest(t, { method, path: '/sim/status', body: '{}' });
      expectError(res, 405, 'method_not_allowed', method);
      assertGrant(res, method);
    }
  });

  it('needs exactly one valid cf-connecting-ip on every GET and POST', async () => {
    const bad: (string | null)[] = [
      null,
      '',
      'not-an-address',
      '2001:db8::1, 2001:db8::2', // what Node makes of a repeated header
      '2001:db8::1 ',
      'localhost',
    ];
    for (const ip of bad) {
      for (const [method, path] of [
        ['GET', '/sim/status'],
        ['POST', '/sim/randomize'],
        ['POST', '/sim/my-code'],
        ['POST', '/sim/become-admin'],
        ['GET', '/sim/status/v4'],
        ['POST', '/sim/vote'],
        ['POST', '/sim/close'],
      ] as const) {
        const res = await publicRequest(t, { method, path, clientIp: ip });
        const label = `${method} ${path} ${JSON.stringify(ip)}`;
        expectError(res, 400, 'client_ip_required', label);
        assertGrant(res, label);
      }
    }
    // Over real HTTP: a header sent twice is refused too.
    const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: t.port,
          path: '/sim/status',
          headers: { 'cf-connecting-ip': ['2001:db8::1', '2001:db8::2'] },
        },
        (r) => {
          let body = '';
          r.on('data', (d: Buffer) => (body += d.toString()));
          r.on('end', () => resolve({ status: r.statusCode ?? 0, body }));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(res.status, 400);
    assert.equal(ErrorBodySchema.parse(JSON.parse(res.body)).error, 'client_ip_required');
    // IPv4 and IPv6 addresses are both fine.
    for (const ip of ['127.0.0.1', '::1', clientIp(9)]) {
      assert.equal((await publicRequest(t, { path: '/sim/status', clientIp: ip })).statusCode, 200);
    }
  });

  it('keeps the POST rules: content type, 16 KiB and JSON', async () => {
    expectError(
      await publicRequest(t, {
        method: 'POST',
        path: '/sim/register',
        contentType: 'text/plain',
        body: '{}',
      }),
      415,
      'unsupported_media_type',
      'text/plain',
    );
    expectError(
      await publicRequest(t, {
        method: 'POST',
        path: '/sim/randomize',
        body: JSON.stringify({ pad: 'x'.repeat(SIM_BODY_LIMIT) }),
      }),
      413,
      'payload_too_large',
      'big',
    );
    expectError(
      await publicRequest(t, { method: 'POST', path: '/sim/randomize', body: '{' }),
      400,
      'bad_request',
      'bad json',
    );
  });

  it('the status shows public mode and the limits in force', async () => {
    const res = await publicRequest(t, { path: '/sim/status/v4', client: 77 });
    assertGrant(res, 'v4');
    const status = SimStatusSchema.parse(res.json());
    assert.equal(status.mode, 'public');
    // The frozen v4 document: exactly its own eleven rates (Phase 5a's are only in v5).
    const {
      checkInPerClient: _c,
      recoveryPerClient: _r,
      nextYearPerClient: _n,
      nextYearGlobal: _g,
      countPerClient: _cp4,
      countGlobal: _cg4,
      cheatPerClient: _hp4,
      cheatGlobal: _hg4,
      ...v4Rates
    } = SIM_PUBLIC_LIMITS;
    assert.deepEqual(status.limits, { ...v4Rates, grantsTotal: 500, keptElections: 5 });
    const v5 = SimStatusV5Schema.parse(
      (await publicRequest(t, { path: '/sim/status/v5', client: 77 })).json(),
    );
    // The frozen v5 document: Phase 5b's four rates are only in v6.
    const {
      countPerClient: _cp,
      countGlobal: _cg,
      cheatPerClient: _hp,
      cheatGlobal: _hg,
      ...v5Rates
    } = SIM_PUBLIC_LIMITS;
    assert.deepEqual(v5.limits, { ...v5Rates, grantsTotal: 500, keptElections: 5 });
    const v6 = SimStatusV6Schema.parse(
      (await publicRequest(t, { path: '/sim/status/v6', client: 77 })).json(),
    );
    assert.deepEqual(v6.limits, {
      ...SIM_PUBLIC_LIMITS,
      grantsTotal: 500,
      keptElections: 5,
      cheatsPerElection: 10,
      cheatMaxBallots: 50,
    });
    assert.deepEqual(v6.cheat, { available: false });
    assert.equal(status.access.available, false);
    assert.equal(status.codesWaiting, 0);
    assert.equal(status.autoApprove.state, 'off');
    assert.equal(status.voting, null);
    // The frozen v3 document for older sites: exactly the seven old rates.
    const v3 = SimStatusV3Schema.parse(
      (await publicRequest(t, { path: '/sim/status', client: 77 })).json(),
    );
    assert.deepEqual(v3.limits, {
      statusPerClient: SIM_PUBLIC_LIMITS.statusPerClient,
      jobsPerClient: SIM_PUBLIC_LIMITS.jobsPerClient,
      randomizePerClient: SIM_PUBLIC_LIMITS.randomizePerClient,
      randomizeGlobal: SIM_PUBLIC_LIMITS.randomizeGlobal,
      grantsPerClient: SIM_PUBLIC_LIMITS.grantsPerClient,
      grantsGlobal: SIM_PUBLIC_LIMITS.grantsGlobal,
      myCodePerClient: SIM_PUBLIC_LIMITS.myCodePerClient,
      grantsTotal: 500,
      keptElections: 5,
    });
  });

  it('POST /sim/approve-pending is gone: 404 not_found after the gate', async () => {
    const res = await publicRequest(t, {
      method: 'POST',
      path: '/sim/approve-pending',
      client: 78,
    });
    expectError(res, 404, 'not_found', 'approve-pending');
    assertGrant(res, 'approve-pending');
    // Still behind the gate: no client address is 400 first.
    expectError(
      await publicRequest(t, { method: 'POST', path: '/sim/approve-pending', clientIp: null }),
      400,
      'client_ip_required',
      'approve-pending without a client address',
    );
  });
});

describe('public simulator limits', () => {
  it('GET /sim/status: 1200 per 10 minutes per client, counted on every request', async () => {
    const clock = testClock(NOW);
    const t = await startTestSim({ mode: 'public', now: clock.now });
    try {
      const { max, windowS } = SIM_PUBLIC_LIMITS.statusPerClient;
      for (let i = 0; i < max; i++) {
        const res = await publicRequest(t, { path: '/sim/status', client: 1 });
        if (res.statusCode !== 200) assert.fail(`request ${i}: ${res.statusCode}`);
      }
      clock.advance(1000);
      const denied = await publicRequest(t, { path: '/sim/status', client: 1 });
      expectError(denied, 429, 'rate_limited', 'over the limit');
      assert.equal(denied.headers['retry-after'], String(windowS - 1));
      assertGrant(denied, '429');
      // Another address of the same /64 is the same client; another /64 is not.
      const sameNet = await publicRequest(t, {
        path: '/sim/status',
        clientIp: '2001:db8:1::abcd',
      });
      assert.equal(sameNet.statusCode, 429);
      assert.equal((await publicRequest(t, { path: '/sim/status', client: 2 })).statusCode, 200);
      // The v4 route shares the same per-client limit.
      expectError(
        await publicRequest(t, { path: '/sim/status/v4', client: 1 }),
        429,
        'rate_limited',
        'v4 over the limit',
      );
      // The window ends.
      clock.advance(windowS * 1000);
      assert.equal((await publicRequest(t, { path: '/sim/status', client: 1 })).statusCode, 200);
      assert.equal((await publicRequest(t, { path: '/sim/status/v4', client: 1 })).statusCode, 200);
    } finally {
      await t.close();
    }
  });

  it('--visitor-rate-multiplier scales every per-client limit, never a global one (F6)', async () => {
    const clock = testClock(NOW);
    const t = await startTestSim({ mode: 'public', now: clock.now, visitorRateMultiplier: 3 });
    try {
      const status = SimStatusSchema.parse(
        (await publicRequest(t, { path: '/sim/status/v4', client: 5 })).json(),
      );
      assert.deepEqual(status.limits, {
        statusPerClient: { max: 3600, windowS: 600 },
        jobsPerClient: { max: 30, windowS: 600 },
        randomizePerClient: { max: 12, windowS: 3600 },
        randomizeGlobal: SIM_PUBLIC_LIMITS.randomizeGlobal,
        grantsPerClient: { max: 15, windowS: 3600 },
        grantsGlobal: SIM_PUBLIC_LIMITS.grantsGlobal,
        myCodePerClient: { max: 90, windowS: 600 },
        votePerClient: { max: 12, windowS: 3600 },
        voteGlobal: SIM_PUBLIC_LIMITS.voteGlobal,
        closePerClient: { max: 12, windowS: 3600 },
        closeGlobal: SIM_PUBLIC_LIMITS.closeGlobal,
        grantsTotal: 500,
        keptElections: 5,
      });
      const v5 = SimStatusV5Schema.parse(
        (await publicRequest(t, { path: '/sim/status/v5', client: 5 })).json(),
      );
      assert.deepEqual(
        [
          v5.limits?.checkInPerClient,
          v5.limits?.recoveryPerClient,
          v5.limits?.nextYearPerClient,
          v5.limits?.nextYearGlobal,
        ],
        [
          { max: 90, windowS: 600 },
          { max: 30, windowS: 600 },
          { max: 6, windowS: 3600 },
          SIM_PUBLIC_LIMITS.nextYearGlobal,
        ],
      );
      const v6 = SimStatusV6Schema.parse(
        (await publicRequest(t, { path: '/sim/status/v6', client: 5 })).json(),
      );
      assert.deepEqual(
        [
          v6.limits?.countPerClient,
          v6.limits?.countGlobal,
          v6.limits?.cheatPerClient,
          v6.limits?.cheatGlobal,
        ],
        [
          { max: 12, windowS: 3600 },
          SIM_PUBLIC_LIMITS.countGlobal,
          { max: 12, windowS: 3600 },
          SIM_PUBLIC_LIMITS.cheatGlobal,
        ],
      );
      // Enforced too: one NAT address of a class gets three times the status polls.
      // (three already used: the v4, v5 and v6 reads above)
      for (let i = 3; i < 3 * SIM_PUBLIC_LIMITS.statusPerClient.max; i++) {
        const res = await publicRequest(t, { path: '/sim/status', client: 5 });
        if (res.statusCode !== 200) assert.fail(`request ${i}: ${res.statusCode}`);
      }
      expectError(
        await publicRequest(t, { path: '/sim/status', client: 5 }),
        429,
        'rate_limited',
        'over three times the limit',
      );
    } finally {
      await t.close();
    }
  });

  it('Randomize: 4 per hour per client and 12 per hour in total, counted only when a job starts', async () => {
    const clock = testClock(NOW);
    // While `blocked`, the admin's bootstrap code waits until released: a job that keeps
    // running. Otherwise every job fails at once (no bootstrap codes, no tiers).
    const gate = { blocked: true, release: null as (() => void) | null };
    const t = await startTestSim({
      mode: 'public',
      now: clock.now,
      bootstrap: {
        admin: () =>
          gate.blocked
            ? new Promise<string>((_resolve, reject) => {
                gate.release = () => reject(new Error('released'));
              })
            : Promise.reject(new Error('no codes here')),
        registrar: () => Promise.reject(new Error('no codes here')),
      },
    });
    const start = async (path: string, client: number, body: unknown = {}) =>
      publicRequest(t, { method: 'POST', path, client, body });
    const startAndFinish = async (path: string, client: number): Promise<void> => {
      const res = await start(path, client);
      assert.equal(res.statusCode, 202, `${path} client ${client}: ${res.body}`);
      SimJobViewSchema.parse(res.json());
      assertGrant(res, path);
      await t.sim.idle();
    };
    try {
      // While a job runs, refusals cost nothing: 409 job_running, and a bad body is 400.
      const running = await start('/sim/randomize', 1);
      assert.equal(running.statusCode, 202);
      await waitFor(() => gate.release !== null);
      for (let i = 0; i < 20; i++) {
        expectError(await start('/sim/randomize', 2), 409, 'job_running', `busy ${i}`);
        expectError(
          await start('/sim/randomize', 2, { x: 1 }),
          400,
          'bad_request',
          `bad body ${i}`,
        );
      }
      gate.blocked = false;
      gate.release?.();
      await t.sim.idle();

      // Client 2 still has its whole budget: 4 starts, then 429 with the hour's wait.
      for (let i = 0; i < 4; i++) await startAndFinish('/sim/randomize', 2);
      const denied = await start('/sim/randomize', 2);
      expectError(denied, 429, 'rate_limited', 'fifth randomize');
      assert.equal(denied.headers['retry-after'], '3600');
      assertGrant(denied, 'randomize 429');
      // Other jobs are still allowed for client 2 (5 of its 10 job starts used).
      await startAndFinish('/sim/register', 2);

      // The global limit: client 1 used 1, client 2 used 4; clients 3 and 4 bring it to 12.
      for (let i = 0; i < 4; i++) await startAndFinish('/sim/randomize', 3);
      for (let i = 0; i < 3; i++) await startAndFinish('/sim/randomize', 4);
      const global = await start('/sim/randomize', 5);
      expectError(global, 429, 'rate_limited', 'global randomize');
      assert.match(ErrorBodySchema.parse(global.json()).message ?? '', /shared demo/);
      // A refused Randomize did not use one of client 5's job starts.
      for (let i = 0; i < 10; i++) await startAndFinish('/sim/register', 5);
      expectError(await start('/sim/register', 5, { scale: 0.5 }), 429, 'rate_limited', 'jobs 11');
      expectError(await start('/sim/register', 5), 429, 'rate_limited', 'jobs 11 register');

      // An hour later everything is allowed again.
      clock.advance(3600 * 1000);
      await startAndFinish('/sim/randomize', 5);
      await startAndFinish('/sim/randomize', 2);
    } finally {
      gate.blocked = false;
      gate.release?.();
      await t.close();
    }
  });

  for (const [path, perClient, global] of [
    ['/sim/vote', 'votePerClient', 'voteGlobal'],
    ['/sim/close', 'closePerClient', 'closeGlobal'],
  ] as const) {
    it(`${path}: 4 per hour per client and 12 per hour in total, counted only when a job starts`, async () => {
      assert.deepEqual(SIM_PUBLIC_LIMITS[perClient], { max: 4, windowS: 3600 });
      assert.deepEqual(SIM_PUBLIC_LIMITS[global], { max: 12, windowS: 3600 });
      const clock = testClock(NOW);
      // No tier, no bootstrap codes, no election: every job fails at once.
      const t = await startTestSim({ mode: 'public', now: clock.now });
      const start = (client: number, body: unknown = {}) =>
        publicRequest(t, { method: 'POST', path, client, body });
      const startAndFinish = async (client: number): Promise<void> => {
        const res = await start(client);
        assert.equal(res.statusCode, 202, `${path} client ${client}: ${res.body}`);
        const view = SimJobViewSchema.parse(res.json());
        assert.equal(view.kind, path === '/sim/vote' ? 'vote' : 'close');
        assertGrant(res, path);
        await t.sim.idle();
      };
      try {
        // A bad body costs nothing.
        for (let i = 0; i < 6; i++) expectError(await start(1, { x: 1 }), 400, 'bad_request', path);
        for (let i = 0; i < 4; i++) await startAndFinish(1);
        const denied = await start(1);
        expectError(denied, 429, 'rate_limited', `${path} fifth`);
        assert.equal(denied.headers['retry-after'], '3600');
        assert.match(ErrorBodySchema.parse(denied.json()).message ?? '', /from your address/);
        // The global limit: 4 + 4 + 4 = 12, then everybody waits.
        for (let i = 0; i < 4; i++) await startAndFinish(2);
        for (let i = 0; i < 4; i++) await startAndFinish(3);
        const global = await start(4);
        expectError(global, 429, 'rate_limited', `${path} global`);
        assert.match(ErrorBodySchema.parse(global.json()).message ?? '', /shared demo/);
        // An hour later it is allowed again.
        clock.advance(3600 * 1000);
        await startAndFinish(4);
      } finally {
        await t.close();
      }
    });
  }

  it('POST /sim/my-code: 30 per 10 minutes per client, every attempt counted', async () => {
    const t = await startTestSim({ mode: 'public', now: () => NOW });
    try {
      const body = {
        countyId: 'pine',
        applicationId: '00000000-0000-4000-8000-000000000001',
        statusToken: 'T0kenT0kenT0kenT0kenT0kenT0kenT0kenT0kenT0A',
      };
      for (let i = 0; i < 30; i++) {
        // Bad bodies, unknown counties and unreachable counties all count.
        const b = i % 3 === 0 ? { x: 1 } : i % 3 === 1 ? { ...body, countyId: 'nowhere' } : body;
        const res = await publicRequest(t, { method: 'POST', path: '/sim/my-code', body: b });
        assert.ok([400, 503].includes(res.statusCode), `${i}: ${res.statusCode}`);
      }
      const denied = await publicRequest(t, { method: 'POST', path: '/sim/my-code', body });
      expectError(denied, 429, 'rate_limited', 'my-code 31');
      assert.equal(denied.headers['retry-after'], '600');
      const other = await publicRequest(t, {
        method: 'POST',
        path: '/sim/my-code',
        body,
        client: 2,
      });
      expectError(other, 503, 'tier_unavailable', 'another client');
    } finally {
      await t.close();
    }
  });
  it('POST /sim/next-year: 2 per hour per client and 4 per hour in total, counted only when a job starts', async () => {
    assert.deepEqual(SIM_PUBLIC_LIMITS.nextYearPerClient, { max: 2, windowS: 3600 });
    assert.deepEqual(SIM_PUBLIC_LIMITS.nextYearGlobal, { max: 4, windowS: 3600 });
    const clock = testClock(NOW);
    // No tier, no bootstrap codes: every job fails at once.
    const t = await startTestSim({ mode: 'public', now: clock.now });
    const body = { year: 2027, confirm: true };
    const start = (client: number, b: unknown = body) =>
      publicRequest(t, { method: 'POST', path: '/sim/next-year', client, body: b });
    const startAndFinish = async (client: number): Promise<void> => {
      const res = await start(client);
      assert.equal(res.statusCode, 202, `client ${client}: ${res.body}`);
      const view = SimJobViewV5Schema.parse(res.json());
      assert.equal(view.kind, 'next_year');
      assertGrant(res, 'next-year');
      await t.sim.idle();
      // The deployed site's v4 status never sees this kind of job.
      const v4 = SimStatusSchema.parse((await publicRequest(t, { path: '/sim/status/v4' })).json());
      assert.equal(v4.job, null);
    };
    try {
      // A bad body (no confirm) costs nothing.
      for (let i = 0; i < 4; i++) {
        expectError(await start(1, { year: 2027 }), 400, 'bad_request', 'no confirm');
      }
      for (let i = 0; i < 2; i++) await startAndFinish(1);
      const denied = await start(1);
      expectError(denied, 429, 'rate_limited', 'third next-year');
      assert.equal(denied.headers['retry-after'], '3600');
      assert.match(ErrorBodySchema.parse(denied.json()).message ?? '', /from your address/);
      for (let i = 0; i < 2; i++) await startAndFinish(2);
      const global = await start(3);
      expectError(global, 429, 'rate_limited', 'global next-year');
      assert.match(ErrorBodySchema.parse(global.json()).message ?? '', /shared demo/);
      clock.advance(3600 * 1000);
      await startAndFinish(3);
    } finally {
      await t.close();
    }
  });

  for (const [path, max] of [
    ['/sim/check-in', SIM_PUBLIC_LIMITS.checkInPerClient.max],
    ['/sim/recovery-check-in', SIM_PUBLIC_LIMITS.recoveryPerClient.max],
  ] as const) {
    it(`POST ${path}: ${max} per 10 minutes per client, every attempt counted`, async () => {
      const t = await startTestSim({ mode: 'public', now: () => NOW });
      try {
        const body = {
          countyId: 'pine',
          applicationId: '00000000-0000-4000-8000-000000000001',
          statusToken: 'T0kenT0kenT0kenT0kenT0kenT0kenT0kenT0kenT0A',
        };
        for (let i = 0; i < max; i++) {
          // Bad bodies, unknown counties and unreachable counties all count.
          const b = i % 3 === 0 ? { x: 1 } : i % 3 === 1 ? { ...body, countyId: 'nowhere' } : body;
          const res = await publicRequest(t, { method: 'POST', path, body: b });
          assert.ok([400, 503].includes(res.statusCode), `${i}: ${res.statusCode}`);
          assertGrant(res, path);
        }
        const denied = await publicRequest(t, { method: 'POST', path, body });
        expectError(denied, 429, 'rate_limited', `${path} over`);
        assert.equal(denied.headers['retry-after'], '600');
        const other = await publicRequest(t, { method: 'POST', path, body, client: 2 });
        expectError(other, 503, 'tier_unavailable', 'another client');
      } finally {
        await t.close();
      }
    });
  }

  it('GET /sim/status/v5 and /v6 share the status limit with v3 and v4', async () => {
    const t = await startTestSim({ mode: 'public', now: () => NOW });
    const paths = ['/sim/status', '/sim/status/v4', '/sim/status/v5', '/sim/status/v6'];
    try {
      const n = SIM_PUBLIC_LIMITS.statusPerClient.max;
      for (let i = 0; i < n; i++) {
        const path = paths[i % 4] as string;
        const res = await publicRequest(t, { path, client: 9 });
        if (res.statusCode !== 200) assert.fail(`request ${i}: ${res.statusCode}`);
      }
      for (const path of paths) {
        expectError(await publicRequest(t, { path, client: 9 }), 429, 'rate_limited', path);
      }
    } finally {
      await t.close();
    }
  });
});
