// A polling scheduler that only polls while the page is visible (hosting spec 5.5). Pure: the
// clock and the visibility come in as functions, so node tests drive it without a DOM; the hook in
// web/src/use-polling.ts wires it to `document`. No request is made while the page is hidden; when
// it becomes visible again, it polls at once.

/** What one poll found; the delay before the next one depends on it. */
export interface PollOutcome {
  ok: boolean;
  running: boolean;
}

export interface PollerOptions<H> {
  /**
   * One poll. `isCurrent()` turns false once a newer poll started or the poller stopped: an
   * answer that arrives after that must not be applied.
   */
  run: (isCurrent: () => boolean) => Promise<PollOutcome>;
  /** Milliseconds before the next poll after one that ended with this outcome. */
  delay: (lastOk: boolean, running: boolean) => number;
  isVisible: () => boolean;
  setTimer: (fn: () => void, ms: number) => H;
  clearTimer: (handle: H) => void;
}

export interface Poller {
  /** Polls now if visible (otherwise as soon as the page becomes visible). */
  start(): void;
  /** Stops for good: clears the timer; a poll in flight is no longer current. */
  stop(): void;
  /** Call on every visibilitychange: visible polls at once, hidden cancels the timer. */
  visibilityChanged(): void;
  /** Polls now (after a button press), if visible; the older poll in flight stops counting. */
  trigger(): void;
}

export function createPoller<H>(options: PollerOptions<H>): Poller {
  let timer: { handle: H } | null = null;
  let generation = 0;
  let inFlight = false;
  let stopped = true;

  const clear = (): void => {
    if (timer !== null) options.clearTimer(timer.handle);
    timer = null;
  };

  const schedule = (outcome: PollOutcome): void => {
    clear();
    if (stopped || !options.isVisible()) return; // resumes on the next visibilitychange
    const ms = options.delay(outcome.ok, outcome.running);
    timer = {
      handle: options.setTimer(() => {
        timer = null;
        if (!stopped && options.isVisible()) runNow();
      }, ms),
    };
  };

  const runNow = (): void => {
    clear();
    const mine = ++generation;
    const isCurrent = (): boolean => !stopped && mine === generation;
    inFlight = true;
    let result: Promise<PollOutcome>;
    try {
      result = options.run(isCurrent);
    } catch {
      result = Promise.resolve({ ok: false, running: false });
    }
    void result
      .catch((): PollOutcome => ({ ok: false, running: false }))
      .then((outcome) => {
        if (!isCurrent()) return;
        inFlight = false;
        schedule(outcome);
      });
  };

  return {
    start() {
      stopped = false;
      if (options.isVisible()) runNow();
    },
    stop() {
      stopped = true;
      generation++;
      inFlight = false;
      clear();
    },
    visibilityChanged() {
      if (stopped) return;
      if (!options.isVisible()) {
        clear();
        return;
      }
      // A poll still in flight schedules the next one when it ends; otherwise poll at once.
      if (!inFlight) runNow();
    },
    trigger() {
      if (stopped || !options.isVisible()) return;
      runNow();
    },
  };
}

/** A fixed delay whatever the outcome (the map and /election refresh every 5 s). */
export function fixedDelay(ms: number): (lastOk: boolean, running: boolean) => number {
  return () => ms;
}
