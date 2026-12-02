// web/src/lib/polling.ts (hosting spec 5.5): no poll while the page is hidden, one at once when it
// becomes visible, delays from the last outcome, and only the newest poll counts.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createPoller, fixedDelay, type PollOutcome } from '../src/lib/polling.js';
import { simPollDelay } from '../src/lib/sim.js';

/** A fake clock and page: timers fire only when `tick` is called. */
function harness(initiallyVisible = true) {
  let visible = initiallyVisible;
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  const runs: number[] = [];
  const pending: ((o: PollOutcome) => void)[] = [];
  const currents: (() => boolean)[] = [];
  const poller = createPoller<number>({
    run: (isCurrent) => {
      runs.push(runs.length + 1);
      currents.push(isCurrent);
      return new Promise<PollOutcome>((resolve) => pending.push(resolve));
    },
    delay: (ok, running) => simPollDelay({ ok, running }),
    isVisible: () => visible,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
  });
  const settle = () => new Promise<void>((r) => setImmediate(r));
  return {
    poller,
    runs,
    currents,
    timers,
    setVisible(v: boolean) {
      visible = v;
      poller.visibilityChanged();
    },
    async finish(outcome: PollOutcome = { ok: true, running: false }) {
      const resolve = pending.shift();
      assert.ok(resolve, 'no poll in flight');
      resolve(outcome);
      await settle();
    },
    /** Fires the single pending timer and returns its delay. */
    fire(): number {
      assert.equal(timers.size, 1, 'expected exactly one timer');
      const [id, t] = [...timers.entries()][0]!;
      timers.delete(id);
      t.fn();
      return t.ms;
    },
  };
}

describe('createPoller', () => {
  it('polls at once when visible, then after the delay of the last outcome', async () => {
    const h = harness();
    h.poller.start();
    assert.equal(h.runs.length, 1);
    await h.finish({ ok: true, running: true });
    assert.equal(h.fire(), 1000);
    assert.equal(h.runs.length, 2);
    await h.finish({ ok: true, running: false });
    assert.equal(h.fire(), 5000);
    await h.finish({ ok: false, running: false });
    assert.equal(h.fire(), 10_000);
    assert.equal(h.runs.length, 4);
    h.poller.stop();
  });

  it('makes no poll while hidden and polls at once on becoming visible', async () => {
    const h = harness(false);
    h.poller.start();
    assert.equal(h.runs.length, 0);
    assert.equal(h.timers.size, 0);
    h.setVisible(true);
    assert.equal(h.runs.length, 1);
    await h.finish();
    assert.equal(h.timers.size, 1);
    // hidden: the timer is cancelled and nothing runs, however long it stays hidden
    h.setVisible(false);
    assert.equal(h.timers.size, 0);
    assert.equal(h.runs.length, 1);
    h.setVisible(true);
    assert.equal(h.runs.length, 2);
    h.poller.stop();
  });

  it('does not schedule after a poll that ended while the page was hidden', async () => {
    const h = harness();
    h.poller.start();
    h.setVisible(false);
    await h.finish();
    assert.equal(h.timers.size, 0);
    h.setVisible(true);
    assert.equal(h.runs.length, 2);
    h.poller.stop();
  });

  it('does not start a second poll on becoming visible while one is in flight', async () => {
    const h = harness();
    h.poller.start();
    h.setVisible(false);
    h.setVisible(true);
    assert.equal(h.runs.length, 1);
    await h.finish();
    assert.equal(h.timers.size, 1);
    h.poller.stop();
  });

  it('a trigger polls now and makes the older poll stale', async () => {
    const h = harness();
    h.poller.start();
    h.poller.trigger();
    assert.equal(h.runs.length, 2);
    assert.equal(h.currents[0]?.(), false);
    assert.equal(h.currents[1]?.(), true);
    await h.finish(); // the stale one: schedules nothing
    assert.equal(h.timers.size, 0);
    await h.finish();
    assert.equal(h.timers.size, 1);
    h.poller.stop();
  });

  it('a trigger while hidden does nothing', () => {
    const h = harness(false);
    h.poller.start();
    h.poller.trigger();
    assert.equal(h.runs.length, 0);
    h.poller.stop();
  });

  it('stop cancels the timer, makes the poll in flight stale and ignores visibility', async () => {
    const h = harness();
    h.poller.start();
    h.poller.stop();
    assert.equal(h.currents[0]?.(), false);
    await h.finish();
    assert.equal(h.timers.size, 0);
    h.setVisible(false);
    h.setVisible(true);
    assert.equal(h.runs.length, 1);
  });

  it('treats a throwing or rejecting poll as a failure (retry delay)', async () => {
    let calls = 0;
    const timers: number[] = [];
    const poller = createPoller<number>({
      run: () => {
        calls++;
        if (calls === 1) throw new Error('sync');
        return Promise.reject(new Error('async'));
      },
      delay: (ok, running) => simPollDelay({ ok, running }),
      isVisible: () => true,
      setTimer: (_fn, ms) => {
        timers.push(ms);
        return timers.length;
      },
      clearTimer: () => {},
    });
    poller.start();
    await new Promise<void>((r) => setImmediate(r));
    assert.deepEqual(timers, [10_000]);
    poller.trigger();
    await new Promise<void>((r) => setImmediate(r));
    assert.deepEqual(timers, [10_000, 10_000]);
    poller.stop();
  });

  it('fixedDelay ignores the outcome', () => {
    const d = fixedDelay(5000);
    assert.equal(d(true, true), 5000);
    assert.equal(d(false, false), 5000);
  });
});
