// The automatic simulated registrar's loop (DESIGN 20; site restructure spec B4). In both demo
// modes it runs approval passes (approve.ts) in the background, so a visitor who registers on the
// website is approved within seconds and never waits for someone to press a button.
//
// - One pass at a time: a pass asked for while one runs (runApprovalPass, or the timer) waits for
//   it. A timer that fires during a pass leaves the scheduling to that pass's end.
// - No pass at all (no tier call, lastPass and totals untouched) while no county registrar session
//   exists: setup belongs to the jobs, never to this loop. It checks again after idleIntervalMs.
// - The next pass is due activeIntervalMs after a pass that approved or issued something, hit a
//   per-pass budget, left a code request open or saw a person's own application waiting for its
//   check-in (Phase 5a), else idleIntervalMs after it. A code request or a check-in (nudge(), from
//   POST /sim/my-code or /sim/check-in) brings it forward, never sooner than nudgeMinGapMs after
//   the previous pass ended. An unexpected (non-tier) error logs once per streak and waits
//   countyBackoffMaxMs.
// - It takes no lock a job waits for and never delays or refuses a job start: it runs alongside
//   Randomize and Simulate registration. That is safe because it never runs setup, never enrolls,
//   never touches a simulated identity, is the only writer of the held codes and
//   issued-codes.json, and shares the registrar sessions through their single-flight login
//   (actors.ts).
// - close(): no new pass, the timer cleared, the pass in flight aborted and awaited (a POST already
//   sent is bounded by callTimeoutMs).
// Timers are unref'd. Backoffs and code-request ages follow sim.now() (tests move that clock); the
// intervals use real time.
import { SIM_AUTO_APPROVE, type SimAutoApprove, type SimAutoApprovePass } from '@vs/shared';
import {
  newApprovalMemory,
  openCodeRequests,
  runApprovalPass,
  type ApprovalMemory,
} from './approve.js';
import type { SimContext } from './context.js';

export interface AutoApproveTimings {
  activeIntervalMs: number;
  idleIntervalMs: number;
  nudgeMinGapMs: number;
}

export class AutoApproverClosedError extends Error {
  constructor() {
    super('the simulator is closing: no more approval passes');
    this.name = 'AutoApproverClosedError';
  }
}

export class AutoApprover {
  readonly enabled: boolean;
  readonly #sim: SimContext;
  readonly #timings: AutoApproveTimings;
  readonly #memory: ApprovalMemory = newApprovalMemory();
  readonly #controller = new AbortController();
  #timer: NodeJS.Timeout | null = null;
  #dueAt: number | null = null; // Date.now() ms when the timer fires
  /** The newest pass asked for (the tail of the one-at-a-time chain); null when none runs. */
  #inFlight: Promise<SimAutoApprovePass> | null = null;
  #nudgedDuringPass = false;
  #lastEnd = 0; // Date.now() ms when the last pass ended
  #failing = false; // a streak of unexpected pass errors
  #closed = false;
  #lastPass: SimAutoApprovePass | null = null;
  readonly #totals = { passes: 0, approved: 0, codesIssued: 0 };

  constructor(
    sim: SimContext,
    options: { enabled: boolean; timings?: Partial<AutoApproveTimings> },
  ) {
    this.#sim = sim;
    this.enabled = options.enabled;
    this.#timings = {
      activeIntervalMs: options.timings?.activeIntervalMs ?? SIM_AUTO_APPROVE.activeIntervalMs,
      idleIntervalMs: options.timings?.idleIntervalMs ?? SIM_AUTO_APPROVE.idleIntervalMs,
      nudgeMinGapMs: options.timings?.nudgeMinGapMs ?? SIM_AUTO_APPROVE.nudgeMinGapMs,
    };
  }

  /** Starts the loop (when enabled): its first pass is due at once. */
  start(): void {
    if (this.enabled && !this.#closed) this.#schedule(0);
  }

  /** The status view (copies). */
  view(): SimAutoApprove {
    return {
      enabled: this.enabled,
      state: !this.enabled ? 'off' : this.#sim.registrars.size === 0 ? 'waiting_for_setup' : 'on',
      lastPass: this.#lastPass === null ? null : structuredClone(this.#lastPass),
      totals: { ...this.#totals },
    };
  }

  /** One pass now, after any pass in flight, whether or not the loop is enabled. */
  runApprovalPass(): Promise<SimAutoApprovePass> {
    if (this.#closed) return Promise.reject(new AutoApproverClosedError());
    const previous = this.#inFlight;
    const next = (async () => {
      if (previous !== null) await previous.catch(() => undefined);
      return this.#runOne();
    })();
    this.#inFlight = next;
    const clear = (): void => {
      if (this.#inFlight === next) this.#inFlight = null;
    };
    next.then(clear, clear);
    return next;
  }

  /** A code request arrived: bring the next pass forward (spec B4). Off or closed: a no-op. */
  nudge(): void {
    if (!this.enabled || this.#closed) return;
    if (this.#inFlight !== null) {
      this.#nudgedDuringPass = true;
      return;
    }
    const now = Date.now();
    const delay = Math.max(0, this.#lastEnd + this.#timings.nudgeMinGapMs - now);
    if (this.#dueAt === null || now + delay < this.#dueAt) this.#schedule(delay);
  }

  /** Stops scheduling, aborts the pass in flight and waits for it. */
  async close(): Promise<void> {
    this.#closed = true;
    this.#clearTimer();
    this.#controller.abort();
    for (;;) {
      const pending = this.#inFlight;
      if (pending === null) return;
      await pending.catch(() => undefined);
      if (this.#inFlight === pending) return;
    }
  }

  #clearTimer(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#dueAt = null;
  }

  #schedule(delayMs: number): void {
    if (this.#closed || !this.enabled) return;
    this.#clearTimer();
    this.#dueAt = Date.now() + delayMs;
    this.#timer = setTimeout(() => this.#onTimer(), delayMs);
    this.#timer.unref();
  }

  #onTimer(): void {
    this.#timer = null;
    this.#dueAt = null;
    if (this.#closed) return;
    // A pass runs (one asked for by hand): its end schedules the next.
    if (this.#inFlight !== null) return;
    if (this.#sim.registrars.size === 0) {
      // Waiting for setup: no pass at all, no tier call.
      this.#schedule(this.#timings.idleIntervalMs);
      return;
    }
    // The pass's own end schedules the next one, failure included (logged there).
    this.runApprovalPass().catch(() => undefined);
  }

  async #runOne(): Promise<SimAutoApprovePass> {
    if (this.#closed) throw new AutoApproverClosedError();
    this.#clearTimer(); // the next pass is scheduled when this one ends
    this.#nudgedDuringPass = false;
    let result;
    try {
      result = await runApprovalPass(this.#sim, this.#memory, this.#controller.signal);
    } catch (error) {
      this.#lastEnd = Date.now();
      if (!this.#closed) {
        if (!this.#failing) {
          // The name only: an unexpected error's message might quote a value.
          this.#sim.log('error', 'auto-approve pass failed', {
            error: error instanceof Error ? error.name : typeof error,
          });
        }
        this.#failing = true;
        this.#schedule(SIM_AUTO_APPROVE.countyBackoffMaxMs);
      }
      throw error;
    }
    this.#failing = false;
    const { pass, capHit, waiting } = result;
    this.#lastPass = pass;
    this.#totals.passes += 1;
    this.#totals.approved += pass.approved;
    this.#totals.codesIssued += pass.codesIssued;
    this.#lastEnd = Date.now();
    const busy =
      pass.approved + pass.codesIssued > 0 ||
      capHit ||
      waiting ||
      openCodeRequests(this.#sim, this.#memory);
    let delay = busy ? this.#timings.activeIntervalMs : this.#timings.idleIntervalMs;
    if (this.#nudgedDuringPass) delay = Math.min(delay, this.#timings.nudgeMinGapMs);
    this.#schedule(delay);
    return structuredClone(pass);
  }
}
