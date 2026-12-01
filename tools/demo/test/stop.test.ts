// How the demo stops (tools/demo/src/stop.ts): every signal that must run the ordered shutdown,
// including SIGHUP (a closed terminal); the bound on a shutdown step that never finishes; and the
// hint for a PostgreSQL left running from an earlier demo.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEMO_STOP_SIGNALS,
  leftoverPostgresHint,
  PG_STOP_TIMEOUT_MS,
  postmasterPidOf,
  withTimeout,
} from '../src/stop.js';

describe('demo stop', () => {
  it('takes over SIGINT, SIGTERM, SIGBREAK and SIGHUP', () => {
    assert.deepEqual([...DEMO_STOP_SIGNALS].sort(), ['SIGBREAK', 'SIGHUP', 'SIGINT', 'SIGTERM']);
  });

  it('bounds a step that never finishes, and passes a finished one and a rejection through', async () => {
    const never = new Promise<void>(() => undefined);
    const started = Date.now();
    assert.equal(await withTimeout(never, 50), 'timeout');
    assert.ok(Date.now() - started < 5_000);
    assert.equal(await withTimeout(Promise.resolve(), 10_000), 'done');
    await assert.rejects(withTimeout(Promise.reject(new Error('boom')), 10_000), /boom/);
    // Longer than pg_ctl's own 60 s wait, so a clean shutdown is never cut short.
    assert.ok(PG_STOP_TIMEOUT_MS > 60_000);
  });

  it('reads the postmaster pid and names it in the leftover hint', () => {
    assert.equal(postmasterPidOf('4242\r\nD:/x/demo-data/pg\r\n'), 4242);
    assert.equal(postmasterPidOf('4242\n'), 4242);
    for (const bad of ['', 'abc\n', '-1\n', '0\n']) assert.equal(postmasterPidOf(bad), null);
    const text = leftoverPostgresHint(4242).join('\n');
    assert.match(text, /kill -INT 4242/);
    assert.match(text, /Task Manager/);
    assert.match(leftoverPostgresHint(null).join('\n'), /kill -INT <pid>/);
  });
});
