// The job runner (Phase 4a spec 7.1): one job at a time, setup included. A job reports progress
// (step text, done/total) and checks its AbortSignal between steps; close() aborts it, and it ends
// failed with 'interrupted'. Job kinds form a registry (Phase 4b/5 add vote, close, count, cheat).
// Phase 5a: views carry the election a job acts on (kinds create and next_year). Phase 5b: views
// are the v6 shape (kinds count and cheat); status-v5.ts projects them for the frozen v5 document
// and status-v4.ts that for the frozen v4 and v3 documents.
import { randomUUID } from 'node:crypto';
import type { SimError, SimJobKindV6, SimJobResultV6, SimJobViewV6 } from '@vs/shared';
import { SimJobError } from './errors.js';
import type { SimLog } from './log.js';
import { SimDataError } from './store.js';
import { TierError } from './tiers.js';

export interface JobControl {
  readonly signal: AbortSignal;
  /** Updates the progress view: `step` is human text without PII, codes or tokens. */
  progress(update: { step?: string; done?: number; total?: number }): void;
  /** Records the election this job acts on (shown as the view's electionId from then on). */
  election(electionId: string): void;
}

export type JobFn = (control: JobControl) => Promise<SimJobResultV6>;

/** 409 job_running: another job is still running. */
export class JobRunningError extends Error {
  constructor() {
    super('another simulator job is still running');
    this.name = 'JobRunningError';
  }
}

const STEP_MAX = 200;
const MESSAGE_MAX = 500;

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Maps any thrown value to the job's SimError. Unknown errors never pass their message on. */
export function simErrorOf(error: unknown): SimError {
  if (error instanceof SimJobError) {
    return { code: error.code, message: clip(error.message, MESSAGE_MAX) };
  }
  if (error instanceof TierError) {
    return { code: error.code, message: clip(error.message, MESSAGE_MAX) };
  }
  if (error instanceof SimDataError) {
    return { code: error.code, message: clip(error.message, MESSAGE_MAX) };
  }
  return { code: 'internal', message: 'internal simulator error (see the simulator log)' };
}

interface RunningJob {
  view: SimJobViewV6;
  controller: AbortController;
  promise: Promise<void>;
}

export class JobRunner {
  readonly #now: () => Date;
  readonly #log: SimLog;
  #current: RunningJob | null = null;
  #last: SimJobViewV6 | null = null;
  #closed = false;

  constructor(options: { now: () => Date; log: SimLog }) {
    this.#now = options.now;
    this.#log = options.log;
  }

  /** The running job, else the last finished one since start (a copy). */
  view(): SimJobViewV6 | null {
    const v = this.#current?.view ?? this.#last;
    return v === null ? null : structuredClone(v);
  }

  get running(): boolean {
    return this.#current !== null;
  }

  /**
   * Starts `fn` as a job of `kind`; throws JobRunningError when one runs (or the runner is
   * closed). Returns the running job's view and a promise of its final view.
   */
  start(kind: SimJobKindV6, fn: JobFn): { view: SimJobViewV6; finished: Promise<SimJobViewV6> } {
    if (this.#current !== null || this.#closed) throw new JobRunningError();
    const controller = new AbortController();
    const view: SimJobViewV6 = {
      jobId: randomUUID(),
      kind,
      state: 'running',
      startedAt: this.#now().toISOString(),
      finishedAt: null,
      step: 'starting',
      done: 0,
      total: 0,
      error: null,
      result: null,
      electionId: null,
    };
    const control: JobControl = {
      signal: controller.signal,
      progress: (u) => {
        if (u.step !== undefined) view.step = clip(u.step, STEP_MAX);
        if (u.total !== undefined) view.total = Math.max(0, Math.floor(u.total));
        if (u.done !== undefined) view.done = Math.max(0, Math.floor(u.done));
        if (view.done > view.total) view.total = view.done;
      },
      election: (electionId) => {
        view.electionId = electionId;
      },
    };
    this.#log('info', 'job started', { kind, jobId: view.jobId });
    let resolveFinished: (v: SimJobViewV6) => void = () => undefined;
    const finished = new Promise<SimJobViewV6>((r) => {
      resolveFinished = r;
    });
    const promise = (async () => {
      try {
        const result = await fn(control);
        view.state = 'succeeded';
        view.result = result;
        view.step = 'done';
      } catch (error) {
        const simError = controller.signal.aborted
          ? { code: 'interrupted', message: 'the simulator stopped while the job was running' }
          : simErrorOf(error);
        view.state = 'failed';
        view.error = simError;
        view.result = null;
        if (simError.code === 'internal') {
          // The name only: an unexpected error's message might quote a value.
          this.#log('error', 'job failed unexpectedly', {
            kind,
            jobId: view.jobId,
            error: error instanceof Error ? error.name : typeof error,
          });
        } else {
          this.#log('warn', 'job failed', { kind, jobId: view.jobId, code: simError.code });
        }
      }
      view.finishedAt = this.#now().toISOString();
      if (view.done > view.total) view.total = view.done;
      if (view.state === 'succeeded') {
        this.#log('info', 'job succeeded', { kind, jobId: view.jobId });
      }
      this.#last = view;
      this.#current = null;
      resolveFinished(structuredClone(view));
    })();
    this.#current = { view, controller, promise };
    return { view: structuredClone(view), finished };
  }

  /** Resolves once no job is running. */
  async idle(): Promise<void> {
    while (this.#current !== null) await this.#current.promise;
  }

  /** Refuses new jobs, aborts the running one and waits for it to end. */
  async close(): Promise<void> {
    this.#closed = true;
    this.#current?.controller.abort();
    await this.idle();
  }
}
