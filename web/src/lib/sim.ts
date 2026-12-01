// Client for the local simulator's /sim routes (DESIGN 20), used by the test-controls panel. The
// simulator only exists next to `npm run demo`; the Vite dev server proxies /sim to it. In
// 'production' mode (the public site) this client never calls fetch: the panel stays hidden and
// the built site makes no /sim request at all. Pure: no DOM, no Vite, so web/test covers it.
// Nothing here logs: manual enrollment codes in a status answer are shown on the panel only.
import {
  SimJobViewSchema,
  SimStatusSchema,
  type SimJobKind,
  type SimJobView,
  type SimManualCode,
  type SimRegisterRequest,
  type SimStatus,
} from '@vs/shared';
import { sendJson, type CallOptions, type FetchLike, type Schema } from './api.js';
import type { ApiMode } from './tiers.js';

/** Same-origin path prefix: the Vite proxy forwards it unchanged to 127.0.0.1:SIM_PORT. */
export const SIM_BASE = '/sim';

/** Polling (DESIGN 15): fast while a job runs, slow when idle, and slower after a failure. */
export const SIM_POLL_RUNNING_MS = 1000;
export const SIM_POLL_IDLE_MS = 5000;
export const SIM_POLL_RETRY_MS = 10_000;

/** The simulator is not available in this mode (the public site). */
export class SimUnavailableError extends Error {
  constructor() {
    super('The simulator only runs next to `npm run demo`.');
    this.name = 'SimUnavailableError';
  }
}

export interface SimClientOptions {
  mode: ApiMode;
  fetch?: FetchLike;
}

/** The job-starting actions; the panel's buttons are this list (4b/5 append vote, close, ...). */
export type SimAction = 'randomize' | 'register' | 'approve_pending';

export interface SimActionInfo {
  action: SimAction;
  kind: SimJobKind;
  path: string;
  label: string;
  description: string;
}

export const SIM_ACTIONS: readonly SimActionInfo[] = [
  {
    action: 'randomize',
    kind: 'randomize',
    path: '/randomize',
    label: 'Randomize election',
    description:
      'Creates a new election (Team C runs about one time in three), runs the key ceremony with ' +
      'the four trustees, checks the signed manifest and opens it.',
  },
  {
    action: 'register',
    kind: 'register',
    path: '/register',
    label: 'Simulate registration',
    description:
      'Simulated voters apply at their county, the registrar approves them, the state and ' +
      'federal checks run, and each voter creates a passkey. Pressing again tops up and resumes.',
  },
  {
    action: 'approve_pending',
    kind: 'approve_pending',
    path: '/approve-pending',
    label: 'Approve pending registrations',
    description:
      'Approves applications you submitted yourself on the Register page and issues their ' +
      'enrollment codes, shown below.',
  },
];

export const SIM_JOB_LABELS: Record<SimJobKind, string> = {
  setup: 'Setup',
  randomize: 'Randomize election',
  register: 'Simulate registration',
  approve_pending: 'Approve pending registrations',
};

/** The simulator client. Every answer is parsed with the shared schemas. */
export function createSimClient(options: SimClientOptions) {
  const fetchFn: FetchLike = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const available = options.mode === 'dev';
  const call = <T>(path: string, opts: CallOptions, schema: Schema<T>): Promise<T> => {
    if (!available) return Promise.reject(new SimUnavailableError());
    return sendJson(fetchFn, `${SIM_BASE}${path}`, opts, schema);
  };
  return {
    /** False on the public site: the panel is never shown and nothing is fetched. */
    available,
    status(): Promise<SimStatus> {
      return call('/status', { method: 'GET' }, SimStatusSchema);
    },
    start(action: SimAction, register: SimRegisterRequest = {}): Promise<SimJobView> {
      const info = SIM_ACTIONS.find((a) => a.action === action);
      if (info === undefined) return Promise.reject(new Error(`unknown action "${action}"`));
      const body: Record<string, unknown> = {};
      if (action === 'register') {
        if (register.scale !== undefined) body.scale = register.scale;
        if (register.perCounty !== undefined) body.perCounty = register.perCounty;
      }
      return call(info.path, { method: 'POST', body }, SimJobViewSchema);
    },
  };
}

export type SimClient = ReturnType<typeof createSimClient>;

/** Delay before the next status poll. */
export function simPollDelay(last: { ok: boolean; running: boolean }): number {
  if (!last.ok) return SIM_POLL_RETRY_MS;
  return last.running ? SIM_POLL_RUNNING_MS : SIM_POLL_IDLE_MS;
}

/** True while a job runs (the buttons are disabled). */
export function jobRunning(status: SimStatus | null): boolean {
  return status?.job?.state === 'running';
}

/**
 * Buttons are enabled whenever the simulator answers and no job runs. Not being ready (setup not
 * done, or a sign-in lost) does not disable them: every job runs the setup steps it needs first,
 * so pressing a button is also how setup is retried.
 */
export function actionsEnabled(status: SimStatus | null): boolean {
  return status !== null && !jobRunning(status);
}

/**
 * The optional scale input of Simulate registration: '' means the default (no field sent);
 * otherwise a number greater than 0 and at most 10.
 */
export function parseScale(
  text: string,
): { ok: true; request: SimRegisterRequest } | { ok: false; message: string } {
  const t = text.trim();
  if (t === '') return { ok: true, request: {} };
  const n = Number(t);
  if (!/^\d*\.?\d+$/.test(t) || !Number.isFinite(n) || n <= 0 || n > 10) {
    return { ok: false, message: 'Enter a scale above 0 and at most 10, or leave it empty.' };
  }
  return { ok: true, request: { scale: n } };
}

/** Progress text, e.g. "12 of 40". Null when the job has no countable total. */
export function jobProgressText(job: SimJobView): string | null {
  return job.total > 0 ? `${job.done} of ${job.total}` : null;
}

/** First eight characters of an application id (the panel shows the full id in a tooltip). */
export function shortApplicationId(id: string): string {
  return id.slice(0, 8);
}

/** Manual codes that have not expired at `nowMs`, oldest expiry first. */
export function activeManualCodes(codes: readonly SimManualCode[], nowMs: number): SimManualCode[] {
  return codes
    .filter((c) => Date.parse(c.expiresAt) > nowMs)
    .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
}
