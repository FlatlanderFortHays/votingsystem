// BackgroundLoop (Phase 3 spec 7): one run at a time, a fixed pause between runs, a run never
// throws, and stop() waits for the run in flight. Pure timing tests: no database.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BackgroundLoop, type ExtensionLog } from '../src/index.js';

interface LogLine {
  level: string;
  message: string;
  data: unknown;
}

function capture(): { log: ExtensionLog; lines: LogLine[] } {
  const lines: LogLine[] = [];
  const log: ExtensionLog = (level, message, data) => {
    lines.push({ level, message, data });
  };
  return { log, lines };
}

/** A promise with its resolve function exposed. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not reached in time');
    await delay(5);
  }
}

describe('BackgroundLoop', () => {
  it('a disabled loop never runs on its own, but runOnce works', async () => {
    let runs = 0;
    const loop = new BackgroundLoop({
      name: 'test loop',
      enabled: false,
      intervalMs: 10,
      run: async () => {
        runs++;
      },
      log: capture().log,
    });
    loop.start();
    await delay(60);
    assert.equal(runs, 0);
    await loop.runOnce();
    assert.equal(runs, 1);
    await loop.stop();
  });

  it('an enabled loop runs after intervalMs and keeps going', async () => {
    let runs = 0;
    const loop = new BackgroundLoop({
      name: 'test loop',
      enabled: true,
      intervalMs: 10,
      run: async () => {
        runs++;
      },
      log: capture().log,
    });
    loop.start();
    assert.equal(runs, 0, 'nothing runs before the first pause');
    await waitFor(() => runs >= 3);
    await loop.stop();
  });

  it('start() twice schedules once', async () => {
    let runs = 0;
    const loop = new BackgroundLoop({
      name: 'test loop',
      enabled: true,
      intervalMs: 100,
      run: async () => {
        runs++;
      },
      log: capture().log,
    });
    loop.start();
    loop.start();
    await waitFor(() => runs >= 1);
    // Two schedules would have produced two runs in the same tick window.
    await delay(30);
    assert.equal(runs, 1);
    await loop.stop();
  });

  it('runOnce while a run is in flight runs right after it, never concurrently', async () => {
    const first = gate();
    let active = 0;
    let maxActive = 0;
    let runs = 0;
    const loop = new BackgroundLoop({
      name: 'test loop',
      enabled: false,
      intervalMs: 10,
      run: async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        runs++;
        if (runs === 1) await first.promise;
        active--;
      },
      log: capture().log,
    });
    const a = loop.runOnce();
    const b = loop.runOnce();
    await delay(20);
    assert.equal(runs, 1, 'the second pass waits for the first');
    first.open();
    await Promise.all([a, b]);
    assert.equal(runs, 2);
    assert.equal(maxActive, 1);
    await loop.stop();
  });

  it('a throwing run is logged at error with the loop name and never rejects', async () => {
    const { log, lines } = capture();
    const loop = new BackgroundLoop({
      name: 'test loop',
      enabled: false,
      intervalMs: 10,
      run: async () => {
        throw new Error('boom');
      },
      log,
    });
    await loop.runOnce(); // resolves
    assert.equal(lines.length, 1);
    assert.equal(lines[0]?.level, 'error');
    assert.match(lines[0]?.message ?? '', /^test loop: /);
    assert.deepEqual(lines[0]?.data, { error: 'boom' });
    await loop.stop();
  });

  it('a throwing scheduled run does not stop the loop', async () => {
    let runs = 0;
    const { log, lines } = capture();
    const loop = new BackgroundLoop({
      name: 'test loop',
      enabled: true,
      intervalMs: 10,
      run: async () => {
        runs++;
        throw new Error('again');
      },
      log,
    });
    loop.start();
    await waitFor(() => runs >= 2);
    await loop.stop();
    assert.ok(lines.every((l) => l.level === 'error'));
  });

  it('stop() waits for the run in flight and prevents further runs', async () => {
    const inFlight = gate();
    let started = 0;
    let finished = 0;
    const loop = new BackgroundLoop({
      name: 'test loop',
      enabled: true,
      intervalMs: 10,
      run: async () => {
        started++;
        if (started === 1) await inFlight.promise;
        finished++;
      },
      log: capture().log,
    });
    loop.start();
    await waitFor(() => started === 1);
    let stopped = false;
    const stopping = loop.stop().then(() => {
      stopped = true;
    });
    await delay(20);
    assert.equal(stopped, false, 'stop() waits for the run in flight');
    inFlight.open();
    await stopping;
    assert.equal(finished, 1);
    await delay(50);
    assert.equal(started, 1, 'no run after stop()');
  });
});
