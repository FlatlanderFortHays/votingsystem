// The hosted demo's shared shapes (hosting spec 2): the front proxy's port, paths, /healthz answer
// and its own error codes.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  FrontProxyErrorCodeSchema,
  HOST_HEALTH_FORMAT,
  HOST_PATHS,
  HOST_PROXY_DEFAULT_PORT,
  HostHealthSchema,
  SIM_DEFAULT_PORT,
} from '../src/index.js';

const T0 = '2026-12-02T00:00:00.000Z';
const ok = {
  format: HOST_HEALTH_FORMAT,
  status: 'ok',
  tiers: { healthy: 19, total: 19 },
  simulator: 'ok',
  storage: 'ok',
  checkedAt: T0,
};

describe('hosted demo constants', () => {
  test('the proxy port stays clear of the fixed demo ports', () => {
    assert.equal(HOST_PROXY_DEFAULT_PORT, 8790);
    const fixed: number[] = [8690, SIM_DEFAULT_PORT, 5173];
    assert.ok(HOST_PROXY_DEFAULT_PORT > 8635 && !fixed.includes(HOST_PROXY_DEFAULT_PORT));
    assert.deepEqual(HOST_PATHS, {
      federal: '/api/federal',
      statePrefix: '/api/state/',
      countyPrefix: '/api/county/',
      sim: '/sim',
      health: '/healthz',
    });
  });
});

describe('HostHealthSchema', () => {
  test('ok, degraded and starting', () => {
    assert.equal(HostHealthSchema.safeParse(ok).success, true);
    assert.equal(
      HostHealthSchema.safeParse({ ...ok, status: 'degraded', tiers: { healthy: 18, total: 19 } })
        .success,
      true,
    );
    assert.equal(
      HostHealthSchema.safeParse({ ...ok, status: 'degraded', simulator: 'down' }).success,
      true,
    );
    assert.equal(HostHealthSchema.safeParse({ ...ok, storage: 'off' }).success, true);
    assert.equal(
      HostHealthSchema.safeParse({ ...ok, status: 'degraded', storage: 'low' }).success,
      true,
    );
    assert.equal(
      HostHealthSchema.safeParse({
        ...ok,
        status: 'starting',
        tiers: { healthy: 0, total: 19 },
        simulator: 'off',
        checkedAt: null,
      }).success,
      true,
    );
  });
  test('refusals', () => {
    for (const bad of [
      { ...ok, status: 'up' },
      { ...ok, tiers: { healthy: 20, total: 19 } },
      { ...ok, checkedAt: null }, // only while starting
      { ...ok, status: 'starting' }, // starting has no checkedAt
      { ...ok, simulator: 'public' },
      { ...ok, storage: 'low' }, // low storage is never ok
      { ...ok, storage: undefined },
      { ...ok, host: 'example.test' },
      { ...ok, format: 'vs-host-health/v2' },
    ]) {
      assert.equal(HostHealthSchema.safeParse(bad).success, false, JSON.stringify(bad));
    }
  });
});

describe('FrontProxyErrorCodeSchema', () => {
  test('the fixed list', () => {
    assert.deepEqual(FrontProxyErrorCodeSchema.options, [
      'bad_request',
      'client_ip_required',
      'not_found',
      'method_not_allowed',
      'request_timeout',
      'payload_too_large',
      'expectation_failed',
      'rate_limited',
      'upstream_unavailable',
      'sim_unavailable',
      'busy',
      'storage_full',
      'upstream_timeout',
    ]);
  });
});
