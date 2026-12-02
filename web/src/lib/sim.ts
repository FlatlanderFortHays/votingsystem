// Client for the simulator's /sim routes (DESIGN 20; hosting spec 4, 5.2), used by the
// test-controls panel and the Register page. Dev: same-origin /sim through the Vite proxy to the
// simulator `npm run demo` starts. Production with an API origin (VITE_VS_API_ORIGIN): the hosted
// demo's public simulator at <apiOrigin>/sim, cross-origin. Production without one: this client
// never calls fetch and the panel stays hidden. Pure: no DOM, no Vite, so web/test covers it.
// Nothing here logs or stores anything: an enrollment or bootstrap code is shown once and dropped.
import {
  SIM_PATHS,
  SimAccessGrantSchema,
  SimJobViewSchema,
  SimMyCodeResponseSchema,
  SimStatusSchema,
  type SimAccessGrant,
  type SimJobKind,
  type SimJobView,
  type SimLimits,
  type SimMyCodeRequest,
  type SimMyCodeResponse,
  type SimRate,
  type SimRegisterRequest,
  type SimStatus,
} from '@vs/shared';
import { ApiError, sendJson, type CallOptions, type FetchLike, type Schema } from './api.js';
import { simBaseUrl, simOrigin, type ApiTarget } from './tiers.js';

/** Polling (DESIGN 15): fast while a job runs, slow when idle, and slower after a failure. */
export const SIM_POLL_RUNNING_MS = 1000;
export const SIM_POLL_IDLE_MS = 5000;
export const SIM_POLL_RETRY_MS = 10_000;

/** This build has no simulator to talk to (production without an API origin). */
export class SimUnavailableError extends Error {
  constructor() {
    super('This build of the website has no simulator; `npm run demo` runs one locally.');
    this.name = 'SimUnavailableError';
  }
}

export interface SimClientOptions {
  target: ApiTarget;
  fetch?: FetchLike;
}

/** The job-starting actions; the panel's buttons are this list (4b/5 append vote, close, ...). */
export type SimAction = 'randomize' | 'register' | 'approve_pending';

export interface SimActionInfo {
  action: SimAction;
  kind: SimJobKind;
  /** A SIM_PATHS value (it includes the /sim prefix). */
  path: string;
  label: string;
  description: string;
}

export const SIM_ACTIONS: readonly SimActionInfo[] = [
  {
    action: 'randomize',
    kind: 'randomize',
    path: SIM_PATHS.randomize,
    label: 'Randomize election',
    description:
      'Creates a new election (Team C runs about one time in three), runs the key ceremony with ' +
      'the four trustees, checks the signed manifest and opens it.',
  },
  {
    action: 'register',
    kind: 'register',
    path: SIM_PATHS.register,
    label: 'Simulate registration',
    description:
      'Simulated voters apply at their county, the registrar approves them, the state and ' +
      'federal checks run, and each voter creates a passkey. Pressing again tops up and resumes.',
  },
  {
    action: 'approve_pending',
    kind: 'approve_pending',
    path: SIM_PATHS.approvePending,
    label: 'Approve pending registrations',
    description:
      "Approves the applications people submitted on the Register page (anyone's, in every " +
      'county) and issues their enrollment codes. Each applicant sees their own code on the ' +
      'Register page of the browser tab that applied.',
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
  const origin = simOrigin(options.target);
  const call = <T>(path: string, opts: CallOptions, schema: Schema<T>): Promise<T> => {
    if (origin === null) return Promise.reject(new SimUnavailableError());
    return sendJson(fetchFn, `${origin}${path}`, opts, schema);
  };
  return {
    /** False when this build has no API origin: the panel is never shown and nothing is fetched. */
    available: simBaseUrl(options.target) !== null,
    status(): Promise<SimStatus> {
      return call(SIM_PATHS.status, { method: 'GET' }, SimStatusSchema);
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
    /**
     * POST /sim/my-code: the enrollment code the simulator holds for this browser's own
     * application. The status token travels only in the JSON body (the simulator has the county
     * verify it), never in a URL. The answer is shown once and never stored.
     */
    myCode(req: SimMyCodeRequest): Promise<SimMyCodeResponse> {
      const body = {
        countyId: req.countyId,
        applicationId: req.applicationId,
        statusToken: req.statusToken,
      };
      return call(SIM_PATHS.myCode, { method: 'POST', body }, SimMyCodeResponseSchema);
    },
    /** POST /sim/become-registrar: a new registrar of this county, with a one-time code. */
    becomeRegistrar(countyId: string): Promise<SimAccessGrant> {
      return call(
        SIM_PATHS.becomeRegistrar,
        { method: 'POST', body: { countyId } },
        SimAccessGrantSchema,
      );
    },
    /** POST /sim/become-admin: a new federal election admin, with a one-time code. */
    becomeAdmin(): Promise<SimAccessGrant> {
      return call(SIM_PATHS.becomeAdmin, { method: 'POST', body: {} }, SimAccessGrantSchema);
    },
  };
}

export type SimClient = ReturnType<typeof createSimClient>;

/**
 * What the panel keeps after a failed status poll (review F6). A 429 means only that this address
 * asked too often (several tabs, or a class behind one address): the simulator is up, so the last
 * status (and a running job's progress) stays on screen with a "refresh paused" note. Any other
 * failure hides the panel until the simulator answers again.
 */
export function afterStatusFailure(
  previous: SimStatus | null,
  err: unknown,
): { status: SimStatus | null; pausedSeconds: number | null } {
  if (err instanceof ApiError && err.status === 429 && previous !== null) {
    return {
      status: previous,
      pausedSeconds: Math.max(err.retryAfterSeconds ?? 0, SIM_POLL_RETRY_MS / 1000),
    };
  }
  return { status: null, pausedSeconds: null };
}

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

/** "4 per hour", "30 per 10 minutes", "1 per 2 hours". */
export function rateText(rate: SimRate): string {
  const w = rate.windowS;
  let window: string;
  if (w === 3600) window = 'hour';
  else if (w % 3600 === 0) window = `${w / 3600} hours`;
  else if (w === 60) window = 'minute';
  else if (w % 60 === 0) window = `${w / 60} minutes`;
  else window = `${w} seconds`;
  return `${rate.max} per ${window}`;
}

/** The public simulator's limits in words, one sentence each (hosting spec 4.5, 5.3). */
export function limitsDescription(limits: SimLimits): string[] {
  return [
    `Randomize election: at most ${rateText(limits.randomizePerClient)} from you, ` +
      `${rateText(limits.randomizeGlobal)} in total.`,
    `Starting any job (randomize, registration, approving): at most ` +
      `${rateText(limits.jobsPerClient)} from you. One job runs at a time for everyone.`,
    `Become a registrar or election admin: at most ${rateText(limits.grantsPerClient)} from ` +
      `you, ${rateText(limits.grantsGlobal)} in total, and ${limits.grantsTotal} ever until the ` +
      `demo is reset.`,
    `Fetching your own enrollment code: at most ${rateText(limits.myCodePerClient)} from you.`,
    `Status refreshes: at most ${rateText(limits.statusPerClient)} from you.`,
    `Each new simulated election closes the previous simulator election; trustee key files are ` +
      `kept for the newest ${limits.keptElections}.`,
  ];
}

/** Where a new registrar or admin goes next: create a passkey with the code, then the console. */
export function grantNextSteps(grant: Pick<SimAccessGrant, 'role' | 'tierId'>): {
  enrollPath: string;
  consolePath: string;
  /** The enroll link opens in a new tab (review F5): an in-app link would unmount the panel and
   *  lose the code, which is shown only once and can never be fetched again. */
  enrollLink: { href: string; target: '_blank'; rel: 'noopener noreferrer' };
} {
  const tier = encodeURIComponent(grant.tierId);
  const paths =
    grant.role === 'registrar'
      ? { enrollPath: `/enroll?county=${tier}`, consolePath: '/registrar' }
      : { enrollPath: `/enroll?tier=${tier}`, consolePath: '/admin' };
  return {
    ...paths,
    enrollLink: { href: paths.enrollPath, target: '_blank', rel: 'noopener noreferrer' },
  };
}
