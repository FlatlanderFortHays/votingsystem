// The local /sim request gate (Phase 4a spec 4.11; hosting spec 4.2 'local', unchanged): Host,
// Origin, methods, content type, body size and JSON, in that order; every answer JSON, no-store,
// nosniff and without any access-control-* header. The hosting phase's new routes (my-code,
// become-*) pass the same gate, and so do Phase 4b's (/sim/status/v4, /sim/vote, /sim/close).
// No tier is reachable here: only the gate and the job-independent routes are exercised. The
// public gate is in public-gate.test.ts.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ErrorBodySchema, SimStatusSchema, SimStatusV3Schema } from '@vs/shared';
import { SIM_BODY_LIMIT } from '../src/index.js';
import { corsHeaders, simRequest, startTestSim, WEB_ORIGIN, type TestSim } from './helpers.js';

let t: TestSim;

function assertCommon(res: { headers: Record<string, unknown> }, label: string): void {
  assert.equal(res.headers['cache-control'], 'no-store', label);
  assert.equal(res.headers['x-content-type-options'], 'nosniff', label);
  assert.match(String(res.headers['content-type']), /^application\/json/, label);
  assert.deepEqual(corsHeaders(res as never), [], label);
}

function expectError(
  res: { statusCode: number; json(): unknown; headers: Record<string, unknown> },
  status: number,
  error: string,
  label: string,
): void {
  assert.equal(res.statusCode, status, `${label}: ${JSON.stringify(res.json())}`);
  const body = ErrorBodySchema.parse(res.json());
  assert.equal(body.error, error, label);
  assertCommon(res, label);
}

describe('simulator request gate', () => {
  before(async () => {
    t = await startTestSim();
  });
  after(async () => {
    await t?.close();
  });

  it('GET /sim/status (v3) and /sim/status/v4 without Origin answer schema-valid statuses', async () => {
    for (const host of [`127.0.0.1:${t.port}`, `localhost:${t.port}`]) {
      for (const path of ['/sim/status', '/sim/status/v4']) {
        const res = await simRequest(t, { path, host });
        assert.equal(res.statusCode, 200, host);
        assertCommon(res, host);
        const status =
          path === '/sim/status'
            ? SimStatusV3Schema.parse(res.json())
            : SimStatusSchema.parse(res.json());
        assert.equal(status.ready, false);
        assert.equal(status.job, null);
        assert.deepEqual(
          status.voters.map((v) => [v.countyId, v.defaultTarget, v.simulated, v.enrolled]),
          [
            ['pine', 3, 0, 0],
            ['cedar', 3, 0, 0],
            ['harbor', 3, 0, 0],
          ],
        );
        assert.equal(status.codesWaiting, 0);
      }
    }
    // Only v4 has the voting summary (none yet); the v3 document never does.
    const v4 = SimStatusSchema.parse((await simRequest(t, { path: '/sim/status/v4' })).json());
    assert.equal(v4.voting, null);
    assert.equal(v4.format, 'vs-sim-status/v4');
    const v3 = (await simRequest(t, { path: '/sim/status' })).json<Record<string, unknown>>();
    assert.equal(v3.format, 'vs-sim-status/v3');
    assert.equal('voting' in v3, false);
    // The dev origin itself is fine on a GET too.
    const withOrigin = await simRequest(t, { path: '/sim/status', origin: WEB_ORIGIN });
    assert.equal(withOrigin.statusCode, 200);
    assertCommon(withOrigin, 'GET with origin');
  });

  it('refuses any other Host first (DNS rebinding), even with a valid Origin', async () => {
    for (const host of [
      'evil.example',
      `evil.example:${t.port}`,
      '127.0.0.1',
      `127.0.0.1:${t.port + 1}`,
      `[::1]:${t.port}`,
      `localhost.:${t.port}`,
    ]) {
      expectError(await simRequest(t, { path: '/sim/status', host }), 403, 'forbidden_host', host);
      expectError(
        await simRequest(t, { method: 'POST', path: '/sim/randomize', host }),
        403,
        'forbidden_host',
        `POST ${host}`,
      );
    }
  });

  it('refuses a foreign Origin on GET and POST', async () => {
    for (const origin of [
      'http://evil.example',
      'http://localhost:5174',
      'https://localhost:5173',
      'null',
    ]) {
      expectError(
        await simRequest(t, { path: '/sim/status', origin }),
        403,
        'forbidden_origin',
        origin,
      );
      expectError(
        await simRequest(t, { method: 'POST', path: '/sim/register', origin }),
        403,
        'forbidden_origin',
        `POST ${origin}`,
      );
    }
  });

  it('refuses a POST without Origin', async () => {
    for (const path of [
      '/sim/randomize',
      '/sim/register',
      '/sim/my-code',
      '/sim/vote',
      '/sim/close',
    ]) {
      expectError(
        await simRequest(t, { method: 'POST', path, origin: null }),
        403,
        'forbidden_origin',
        path,
      );
    }
  });

  it('answers 405 to every other method, OPTIONS included, without CORS headers', async () => {
    for (const method of ['OPTIONS', 'PUT', 'DELETE', 'PATCH', 'HEAD']) {
      const res = await t.sim.app.inject({
        method: method as 'OPTIONS',
        url: '/sim/status',
        headers: {
          host: `127.0.0.1:${t.port}`,
          origin: WEB_ORIGIN,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type',
        },
      });
      assert.equal(res.statusCode, 405, method);
      assert.deepEqual(corsHeaders(res), [], method);
      assert.equal(res.headers['cache-control'], 'no-store', method);
      if (method !== 'HEAD') {
        assert.equal(res.json<{ error: string }>().error, 'method_not_allowed');
      }
    }
  });

  it('accepts only application/json bodies (parameters allowed)', async () => {
    for (const contentType of [
      'text/plain',
      'application/x-www-form-urlencoded',
      'multipart/form-data; boundary=x',
      'application/jsonx',
      'application/json-patch+json',
    ]) {
      expectError(
        await simRequest(t, { method: 'POST', path: '/sim/register', contentType, body: '{}' }),
        415,
        'unsupported_media_type',
        contentType,
      );
    }
    expectError(
      await simRequest(t, { method: 'POST', path: '/sim/register', contentType: null, body: '{}' }),
      415,
      'unsupported_media_type',
      'no content-type',
    );
    // A charset parameter is fine: the request passes the gate and reaches the body schema.
    expectError(
      await simRequest(t, {
        method: 'POST',
        path: '/sim/register',
        contentType: 'application/json; charset=utf-8',
        body: { scale: 1, perCounty: 2 },
      }),
      400,
      'bad_request',
      'scale and perCounty',
    );
  });

  it('refuses a body over 16 KiB with 413 and invalid JSON with 400', async () => {
    const big = JSON.stringify({ pad: 'x'.repeat(SIM_BODY_LIMIT) });
    expectError(
      await simRequest(t, { method: 'POST', path: '/sim/randomize', body: big }),
      413,
      'payload_too_large',
      'big',
    );
    for (const body of ['{', '{"a":', 'not json', '']) {
      expectError(
        await simRequest(t, { method: 'POST', path: '/sim/randomize', body }),
        400,
        'bad_request',
        JSON.stringify(body),
      );
    }
  });

  it('validates every request body with its schema', async () => {
    for (const [path, body] of [
      ['/sim/randomize', { x: 1 }],
      ['/sim/register', { scale: 1, perCounty: 2 }],
      ['/sim/register', { scale: 0 }],
      ['/sim/register', { scale: 11 }],
      ['/sim/register', { perCounty: 0 }],
      ['/sim/register', { perCounty: 131 }],
      ['/sim/register', { perCounty: 1.5 }],
      ['/sim/register', { voters: 5 }],
      ['/sim/register', []],
      ['/sim/vote', { x: 1 }],
      ['/sim/vote', { electionId: 'Not An Id' }],
      ['/sim/vote', []],
      ['/sim/close', { confirm: true }],
      ['/sim/close', { electionId: 7 }],
      ['/sim/close', []],
      // Phase 5a
      ['/sim/next-year', {}],
      ['/sim/next-year', { year: 2027 }],
      ['/sim/next-year', { year: 2027, confirm: false }],
      ['/sim/next-year', { year: 1999, confirm: true }],
      ['/sim/next-year', { year: 2027.5, confirm: true }],
      ['/sim/elections', {}],
      ['/sim/elections', { title: 'x', options: [] }],
      ['/sim/check-in', {}],
      ['/sim/check-in', { countyId: 'pine', applicationId: 'x', statusToken: 'y' }],
      ['/sim/recovery-check-in', { countyId: 'pine' }],
    ] as const) {
      expectError(
        await simRequest(t, { method: 'POST', path, body }),
        400,
        'bad_request',
        `${path} ${JSON.stringify(body)}`,
      );
    }
  });

  it('answers 404 not_found for unknown paths (after the gate)', async () => {
    expectError(await simRequest(t, { path: '/sim/nope' }), 404, 'not_found', 'GET');
    expectError(
      await simRequest(t, { method: 'POST', path: '/sim/nope' }),
      404,
      'not_found',
      'POST',
    );
    // The status routes are GET only; an unknown status version is not found.
    expectError(await simRequest(t, { path: '/sim/status/v7' }), 404, 'not_found', 'v7');
    expectError(
      await simRequest(t, { method: 'POST', path: '/sim/status/v5' }),
      404,
      'not_found',
      'POST v5',
    );
    expectError(
      await simRequest(t, { method: 'POST', path: '/sim/status/v4' }),
      404,
      'not_found',
      'POST v4',
    );
    // Approve pending registrations is gone (site restructure B8): the automatic simulated
    // registrar replaced it.
    expectError(
      await simRequest(t, { method: 'POST', path: '/sim/approve-pending' }),
      404,
      'not_found',
      'approve-pending',
    );
    expectError(
      await simRequest(t, { path: '/sim/nope', host: 'evil.example' }),
      403,
      'forbidden_host',
      'unknown path, bad host',
    );
  });

  it('serves real HTTP on 127.0.0.1 only, with the same gate', async () => {
    const base = `http://127.0.0.1:${t.port}`;
    const ok = await fetch(`${base}/sim/status`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    SimStatusV3Schema.parse(await ok.json());
    const v4 = await fetch(`${base}/sim/status/v4`);
    assert.equal(v4.status, 200);
    SimStatusSchema.parse(await v4.json());
    const foreign = await fetch(`${base}/sim/status`, {
      headers: { origin: 'http://evil.example' },
    });
    assert.equal(foreign.status, 403);
    assert.equal(ErrorBodySchema.parse(await foreign.json()).error, 'forbidden_origin');
    const options = await fetch(`${base}/sim/status`, {
      method: 'OPTIONS',
      headers: { origin: WEB_ORIGIN, 'access-control-request-method': 'POST' },
    });
    assert.equal(options.status, 405);
    assert.equal(
      [...options.headers.keys()].some((h) => h.startsWith('access-control-')),
      false,
    );
    await options.body?.cancel();
    assert.equal(t.sim.app.server.address() !== null, true);
    const address = t.sim.app.server.address();
    assert.equal(typeof address === 'object' && address?.address, '127.0.0.1');
  });

  it('local mode: the status says so, with no limits and no grant callback', async () => {
    const status = SimStatusSchema.parse((await simRequest(t, { path: '/sim/status/v4' })).json());
    assert.equal(status.mode, 'local');
    assert.equal(status.limits, null);
    assert.deepEqual(status.access, {
      available: false,
      registrarGrants: 0,
      adminGrants: 0,
      remaining: 500,
    });
  });

  it('the new routes pass the same local gate (hosting spec 4.2)', async () => {
    const routes = [
      ['/sim/my-code', { countyId: 'pine', applicationId: UUID, statusToken: TOKEN }],
      ['/sim/become-registrar', { countyId: 'pine' }],
      ['/sim/become-admin', {}],
      ['/sim/vote', {}],
      ['/sim/close', {}],
      // Phase 5a
      ['/sim/elections', { title: 'x', options: [] }],
      ['/sim/next-year', { year: 2027, confirm: true }],
      ['/sim/check-in', { countyId: 'pine', applicationId: UUID, statusToken: TOKEN }],
      ['/sim/recovery-check-in', { countyId: 'pine', applicationId: UUID, statusToken: TOKEN }],
    ] as const;
    for (const [path, body] of routes) {
      expectError(
        await simRequest(t, { method: 'POST', path, body, origin: null }),
        403,
        'forbidden_origin',
        `${path} no origin`,
      );
      // The production origin is not this mode's origin.
      for (const origin of ['https://votingsystem-61a.pages.dev', 'http://evil.example']) {
        expectError(
          await simRequest(t, { method: 'POST', path, body, origin }),
          403,
          'forbidden_origin',
          `${path} ${origin}`,
        );
      }
      expectError(
        await simRequest(t, { method: 'POST', path, body, host: 'evil.example' }),
        403,
        'forbidden_host',
        `${path} host`,
      );
      expectError(
        await simRequest(t, { method: 'POST', path, body: '{}', contentType: 'text/plain' }),
        415,
        'unsupported_media_type',
        `${path} text/plain`,
      );
      const options = await t.sim.app.inject({
        method: 'OPTIONS',
        url: path,
        headers: {
          host: `127.0.0.1:${t.port}`,
          origin: WEB_ORIGIN,
          'access-control-request-method': 'POST',
        },
      });
      assert.equal(options.statusCode, 405, path);
      assert.deepEqual(corsHeaders(options), [], path);
    }
  });

  it('local mode needs no cf-connecting-ip and validates the new bodies', async () => {
    for (const [path, body] of [
      ['/sim/my-code', { countyId: 'pine' }],
      ['/sim/my-code', { countyId: 'pine', applicationId: 'x', statusToken: TOKEN }],
      ['/sim/my-code', { countyId: 'pine', applicationId: UUID, statusToken: 'short' }],
      ['/sim/become-registrar', {}],
      ['/sim/become-registrar', { countyId: 'pine', extra: 1 }],
      ['/sim/become-admin', { countyId: 'pine' }],
    ] as const) {
      expectError(
        await simRequest(t, { method: 'POST', path, body }),
        400,
        'bad_request',
        `${path} ${JSON.stringify(body)}`,
      );
    }
    expectError(
      await simRequest(t, {
        method: 'POST',
        path: '/sim/my-code',
        body: { countyId: 'aurora', applicationId: UUID, statusToken: TOKEN },
      }),
      400,
      'unknown_county',
      'a state is not a county',
    );
    expectError(
      await simRequest(t, {
        method: 'POST',
        path: '/sim/become-registrar',
        body: { countyId: 'nowhere' },
      }),
      400,
      'unknown_county',
      'unknown county',
    );
    // No grant callback: 503 (after the county check).
    for (const [path, body] of [
      ['/sim/become-registrar', { countyId: 'pine' }],
      ['/sim/become-admin', {}],
    ] as const) {
      expectError(
        await simRequest(t, { method: 'POST', path, body }),
        503,
        'grants_unavailable',
        path,
      );
    }
    // The county cannot be reached (this simulator reaches no tier): 503, after one try.
    expectError(
      await simRequest(t, {
        method: 'POST',
        path: '/sim/my-code',
        body: { countyId: 'pine', applicationId: UUID, statusToken: TOKEN },
        clientIp: '2001:db8::1', // ignored in local mode
      }),
      503,
      'tier_unavailable',
      'county down',
    );
    assert.equal(t.logs.join('\n').includes(TOKEN), false);
  });
});

const UUID = '00000000-0000-4000-8000-000000000001';
const TOKEN = 'T0kenT0kenT0kenT0kenT0kenT0kenT0kenT0kenT0A';
