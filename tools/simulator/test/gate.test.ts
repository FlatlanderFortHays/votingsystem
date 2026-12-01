// The /sim request gate (Phase 4a spec 4.11): Host, Origin, methods, content type, body size and
// JSON, in that order; every answer JSON, no-store, nosniff and without any access-control-*
// header. No tier is reachable here: only the gate and the job-independent routes are exercised.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ErrorBodySchema, SimStatusSchema } from '@vs/shared';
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

  it('GET /sim/status without Origin answers a schema-valid status', async () => {
    for (const host of [`127.0.0.1:${t.port}`, `localhost:${t.port}`]) {
      const res = await simRequest(t, { path: '/sim/status', host });
      assert.equal(res.statusCode, 200, host);
      assertCommon(res, host);
      const status = SimStatusSchema.parse(res.json());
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
      assert.deepEqual(status.manualCodes, []);
    }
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
    for (const path of ['/sim/randomize', '/sim/register', '/sim/approve-pending']) {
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
      ['/sim/approve-pending', { all: true }],
      ['/sim/register', { scale: 0 }],
      ['/sim/register', { scale: 11 }],
      ['/sim/register', { perCounty: 0 }],
      ['/sim/register', { perCounty: 131 }],
      ['/sim/register', { perCounty: 1.5 }],
      ['/sim/register', { voters: 5 }],
      ['/sim/register', []],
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
      await simRequest(t, { method: 'POST', path: '/sim/vote' }),
      404,
      'not_found',
      'POST',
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
    SimStatusSchema.parse(await ok.json());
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
});
