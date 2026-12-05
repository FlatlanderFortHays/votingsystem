// Client for the simulator's /sim routes (DESIGN 20; hosting spec 4, 5.2; Phase 5a: the v5 status
// at /sim/status/v5, New election with the form's values, Start next year, the DMV check-in and
// the recovery check-in, and Simulate voting / Close voting for one election), used by the election
// wizard, the voting wizard and the staff roles page. Dev: same-origin /sim through the Vite proxy
// to the simulator `npm run demo` starts. Production with an API origin (VITE_VS_API_ORIGIN): the
// hosted demo's public simulator at <apiOrigin>/sim, cross-origin. Production without one: this
// client never calls fetch and the panels stay hidden. Pure: no DOM, no Vite, so web/test covers
// it. Nothing here logs or stores anything: an enrollment, recovery or bootstrap code is shown once
// and dropped. GET /sim/status (v3) and /sim/status/v4 stay frozen for the site before 5a; this
// site never reads them, and never calls POST /sim/randomize (New election replaces it). Phase 5b:
// the status comes from GET /sim/status/v6 (v5 stays frozen for the 5a site and is never read
// here), plus Count (POST /sim/count) and Simulate cheating (POST /sim/cheat).
import {
  SIM_PATHS,
  SimAccessGrantSchema,
  SimCheckInResponseSchema,
  SimJobViewSchema,
  SimJobViewV5Schema,
  SimJobViewV6Schema,
  SimMyCodeResponseSchema,
  SimRecoveryResponseSchema,
  SimStatusV6Schema,
  type JurisdictionsConfig,
  type SimAccessGrant,
  type SimAutoApprove,
  type SimCheatRequest,
  type SimCheckInRequest,
  type SimCheckInResponse,
  type SimElectionForm,
  type SimJobKindV6,
  type SimJobView,
  type SimJobViewV5,
  type SimJobViewV6,
  type SimLimitsV6,
  type SimMyCodeRequest,
  type SimMyCodeResponse,
  type SimRate,
  type SimRecoveryCheckInRequest,
  type SimRecoveryResponse,
  type SimRegisterRequest,
  type SimStatusV6,
} from '@vs/shared';
import { ApiError, sendJson, type CallOptions, type FetchLike, type Schema } from './api.js';
import { tierNameInText } from './flags.js';
import { federalEnrollPath, PAGE_PATHS, registrarPath, staffEnrollPath } from './routes.js';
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

/** The job-starting buttons of an election's page (New election and Start next year have their own). */
export type SimAction = 'register' | 'vote' | 'close';

export interface SimActionInfo {
  action: SimAction;
  kind: SimJobKindV6;
  /** A SIM_PATHS value (it includes the /sim prefix). */
  path: string;
  label: string;
  description: string;
  /** Asks for confirmation first (ConfirmDialog): the action cannot be undone. */
  confirm: boolean;
}

export const SIM_ACTIONS: readonly SimActionInfo[] = [
  {
    action: 'register',
    kind: 'register',
    path: SIM_PATHS.register,
    label: 'Simulate registration',
    description:
      'Simulated voters register for this year at their county: they check in, the registrar ' +
      'approves them, the state DMV and federal duplicate checks run, and each new voter creates ' +
      'a passkey. Voters registered in an earlier year renew with the passkey they already have. ' +
      'Pressing again tops up and resumes.',
    confirm: false,
  },
  {
    action: 'vote',
    kind: 'vote',
    path: SIM_PATHS.vote,
    label: 'Simulate voting',
    description:
      "In this election, 55 to 85% of each county's simulated voters registered for its year sign " +
      'in, create a voting passkey and cast one encrypted ballot to the county, state and federal ' +
      'at once, checking all three signed confirmations exactly as this website does. Voters who ' +
      'already voted are skipped, so pressing again only tops up.',
    confirm: false,
  },
  {
    action: 'close',
    kind: 'close',
    path: SIM_PATHS.close,
    label: 'Close voting',
    description:
      'Closes this election through the federal election admin. Every database then stops ' +
      'accepting ballots, and each county deletes which alias belongs to which voter.',
    confirm: true,
  },
];

/** The text of the Close voting confirmation. */
export function closeConfirmText(electionId: string | null): string {
  const which = electionId === null ? 'the newest open simulator election' : electionId;
  return (
    `Close ${which}? Every database stops accepting ballots and each county deletes which alias ` +
    'belongs to which voter.'
  );
}

/** The Start next year confirmation (decision 3: it disrupts everyone using the demo). */
export function nextYearConfirmText(current: number): { title: string; paragraphs: string[] } {
  const next = current + 1;
  return {
    title: `Start ${next}?`,
    paragraphs: [
      `Every open election closes, and everyone's registration expires: voters register again ` +
        `for ${next} (with the same passkey).`,
      'This affects everyone using the demo. It cannot be undone; a demo reset returns to the ' +
        'calendar year.',
    ],
  };
}

export const SIM_JOB_LABELS: Record<SimJobKindV6, string> = {
  setup: 'Setup',
  create: 'New election',
  register: 'Simulate registration',
  vote: 'Simulate voting',
  close: 'Close voting',
  next_year: 'Start next year',
  count: 'Count',
  cheat: 'Simulate cheating',
};

/** The simulator client. Every answer is parsed with the shared schemas. */
export function createSimClient(options: SimClientOptions) {
  const fetchFn: FetchLike = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const origin = simOrigin(options.target);
  const call = <T>(path: string, opts: CallOptions, schema: Schema<T>): Promise<T> => {
    if (origin === null) return Promise.reject(new SimUnavailableError());
    return sendJson(fetchFn, `${origin}${path}`, opts, schema);
  };
  const handle = (req: SimCheckInRequest): Record<string, unknown> => ({
    countyId: req.countyId,
    applicationId: req.applicationId,
    statusToken: req.statusToken,
  });
  // The enrollment passphrase: this page can show a 16-character code (a registration with a
  // passphrase). The old site never sends it, so the simulator never gives it one.
  const longCodes = (req: SimCheckInRequest): Record<string, unknown> => ({
    ...handle(req),
    acceptLongCodes: true,
  });
  const register = (request: SimRegisterRequest = {}): Promise<SimJobView> => {
    const body: Record<string, unknown> = {};
    if (request.scale !== undefined) body.scale = request.scale;
    if (request.perCounty !== undefined) body.perCounty = request.perCounty;
    return call(SIM_PATHS.register, { method: 'POST', body }, SimJobViewSchema);
  };
  const withElection = (path: string, req: { electionId?: string }): Promise<SimJobView> => {
    const body: Record<string, unknown> = {};
    if (req.electionId !== undefined) body.electionId = req.electionId;
    return call(path, { method: 'POST', body }, SimJobViewSchema);
  };
  return {
    /** False when this build has no API origin: the panels are never shown and nothing is fetched. */
    available: simBaseUrl(options.target) !== null,
    /** GET /sim/status/v6 (Phase 5b). A simulator before 5b answers 404. */
    status(): Promise<SimStatusV6> {
      return call(SIM_PATHS.statusV6, { method: 'GET' }, SimStatusV6Schema);
    },
    /**
     * POST /sim/count { electionId, lyingTrustee }: the Count job (start the count, the trustees'
     * decryption shares, every database's results, certify). `lyingTrustee` (a configured trustee
     * id, or null) first uploads a false share, which federal must refuse.
     */
    count(electionId: string, lyingTrustee: string | null = null): Promise<SimJobViewV6> {
      return call(
        SIM_PATHS.count,
        { method: 'POST', body: { electionId, lyingTrustee } },
        SimJobViewV6Schema,
      );
    },
    /** POST /sim/cheat: Simulate cheating (a county stuffs or tosses, a state edits). */
    cheat(request: SimCheatRequest): Promise<SimJobViewV6> {
      const body = {
        electionId: request.electionId,
        method: request.method,
        countyId: request.countyId,
        optionId: request.optionId,
        count: request.count,
      };
      return call(SIM_PATHS.cheat, { method: 'POST', body }, SimJobViewV6Schema);
    },
    /** POST /sim/register (`{}`, `{scale}` or `{perCounty}`); answers the v4 job view. */
    register,
    /** POST /sim/vote { electionId }: Simulate voting in this election (v4 job view). */
    vote: (req: { electionId?: string } = {}) => withElection(SIM_PATHS.vote, req),
    /** POST /sim/close { electionId }: Close voting in this election (v4 job view). */
    close: (req: { electionId?: string } = {}) => withElection(SIM_PATHS.close, req),
    /** One of the election page's buttons. */
    start(
      action: SimAction,
      opts: { electionId?: string; register?: SimRegisterRequest } = {},
    ): Promise<SimJobView> {
      if (action === 'register') return register(opts.register);
      const req = opts.electionId === undefined ? {} : { electionId: opts.electionId };
      return withElection(action === 'vote' ? SIM_PATHS.vote : SIM_PATHS.close, req);
    },
    /**
     * POST /sim/elections: New election with the form's values (the name and team names are
     * untrusted text: sent as JSON, never in a URL). Answers the v5 job view of a `create` job.
     */
    createElection(form: SimElectionForm): Promise<SimJobViewV5> {
      const body = {
        title: form.title,
        options: form.options.map((o) => ({
          optionId: o.optionId,
          label: o.label,
          percent: o.percent,
        })),
      };
      return call(SIM_PATHS.elections, { method: 'POST', body }, SimJobViewV5Schema);
    },
    /** POST /sim/next-year { year, confirm: true }: Start next year (v5 job view). */
    nextYear(year: number): Promise<SimJobViewV5> {
      return call(
        SIM_PATHS.nextYear,
        { method: 'POST', body: { year, confirm: true } },
        SimJobViewV5Schema,
      );
    },
    /**
     * POST /sim/my-code: the enrollment code the simulator holds for this browser's own
     * application. The status token travels only in the JSON body (the simulator has the county
     * verify it), never in a URL. The answer is shown once and never stored. `failedCode`: the
     * code this page saw fail, so the simulator drops it if it still holds it and asks for a new
     * one (review PP-1); sent only in the body.
     */
    myCode(req: SimMyCodeRequest): Promise<SimMyCodeResponse> {
      const body = longCodes(req);
      if (req.failedCode !== undefined) body.failedCode = req.failedCode;
      return call(SIM_PATHS.myCode, { method: 'POST', body }, SimMyCodeResponseSchema);
    },
    /** POST /sim/check-in: the wizard's "DMV check-in (simulated)", proved by the status token. */
    checkIn(req: SimCheckInRequest): Promise<SimCheckInResponse> {
      return call(
        SIM_PATHS.checkIn,
        { method: 'POST', body: handle(req) },
        SimCheckInResponseSchema,
      );
    },
    /**
     * POST /sim/recovery-check-in ("Lost your passkey?"): a fresh application re-proves the
     * voter's details; the simulated registrar runs the county's recovery. The recovery code comes
     * only in this answer and is never stored.
     */
    recoveryCheckIn(req: SimRecoveryCheckInRequest): Promise<SimRecoveryResponse> {
      return call(
        SIM_PATHS.recoveryCheckIn,
        { method: 'POST', body: longCodes(req) },
        SimRecoveryResponseSchema,
      );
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
 * What a panel keeps after a failed status poll (review F6). A 429 means only that this address
 * asked too often (several tabs, or a class behind one address): the simulator is up, so the last
 * status (and a running job's progress) stays on screen with a "refresh paused" note. Any other
 * failure hides the panel until the simulator answers again.
 */
export function afterStatusFailure<S>(
  previous: S | null,
  err: unknown,
): { status: S | null; pausedSeconds: number | null } {
  if (err instanceof ApiError && err.status === 429 && previous !== null) {
    return {
      status: previous,
      pausedSeconds: Math.max(err.retryAfterSeconds ?? 0, SIM_POLL_RETRY_MS / 1000),
    };
  }
  return { status: null, pausedSeconds: null };
}

/**
 * What a panel says while it has no status to show. A 404 from the v6 route, or a 2xx answer that
 * fails the shared schema, means the simulator runs, but as another version than this website
 * (review F1: the website and the demo server deploy separately; the server must be updated
 * first). Anything else: it is not answering.
 */
export function statusFailureNotice(err: unknown): { title: string; text: string } {
  if (err instanceof SimUnavailableError) {
    return {
      title: 'This copy of the site has no simulator',
      text: 'The simulator runs inside npm run demo and the hosted demo.',
    };
  }
  const oldSimulator = err instanceof ApiError && err.status === 404;
  if (
    oldSimulator ||
    (err instanceof ApiError &&
      err.code === 'bad_response' &&
      err.status >= 200 &&
      err.status < 300)
  ) {
    return {
      title: 'The simulator answered in a format this site does not understand',
      text:
        'This website and the demo server are different versions: the demo server needs ' +
        'updating to match. Retrying every 10 seconds.',
    };
  }
  return {
    title: 'The simulator is not answering',
    text: 'It runs inside npm run demo and the hosted demo. Retrying every 10 seconds.',
  };
}

/** Delay before the next status poll. */
export function simPollDelay(last: { ok: boolean; running: boolean }): number {
  if (!last.ok) return SIM_POLL_RETRY_MS;
  return last.running ? SIM_POLL_RUNNING_MS : SIM_POLL_IDLE_MS;
}

/** True while a job runs (the buttons are disabled). */
export function jobRunning(status: Pick<SimStatusV6, 'job'> | null): boolean {
  return status?.job?.state === 'running';
}

/**
 * Buttons are enabled whenever the simulator answers and no job runs. Not being ready (setup not
 * done, or a sign-in lost) does not disable them: every job runs the setup steps it needs first,
 * so pressing a button is also how setup is retried.
 */
export function actionsEnabled(status: Pick<SimStatusV6, 'job'> | null): boolean {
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
export function jobProgressText(job: Pick<SimJobViewV6, 'done' | 'total'>): string | null {
  return job.total > 0 ? `${job.done} of ${job.total}` : null;
}

function sum<T>(rows: readonly T[], pick: (r: T) => number): number {
  return rows.reduce((n, r) => n + pick(r), 0);
}

/**
 * A finished job's result in words (counts, years and ids only: never an alias, a credential, a
 * tracking code, a choice, an election name or a team name). Null when there is nothing to say.
 */
/** With `cfg`, tiers are named ("Dallas County", "the State of Texas") instead of shown as ids. */
export function jobResultText(
  job: Pick<SimJobViewV6, 'result'>,
  cfg?: JurisdictionsConfig,
): string | null {
  const r = job.result;
  if (r === null) return null;
  switch (r.kind) {
    case 'vote': {
      const voted = sum(r.counties, (c) => c.voted);
      const target = sum(r.counties, (c) => c.target);
      const failed = sum(r.counties, (c) => c.failed);
      return (
        `${r.castThisRun} ${r.castThisRun === 1 ? 'ballot' : 'ballots'} cast this run, ` +
        `${r.skipped} already voted; ${voted} of ${target} selected voters have voted` +
        (failed > 0 ? `, ${failed} failed.` : '.')
      );
    }
    case 'close':
      return (
        `Closed ${r.electionId}: ${r.followers.closed} of ${r.followers.total} state and county ` +
        'servers have applied the close so far.'
      );
    case 'create':
      return (
        `Created ${r.electionId} for ${r.year}: ${r.followers.open} of ${r.followers.total} state ` +
        'and county servers have it open so far' +
        (r.closedPrevious > 0
          ? `; closed ${r.closedPrevious} earlier simulator election${r.closedPrevious === 1 ? '' : 's'}.`
          : '.')
      );
    case 'register': {
      const registered = sum(r.counties, (c) => c.registered);
      const target = sum(r.counties, (c) => c.target);
      const renewed = sum(r.counties, (c) => c.renewed);
      const failed = sum(r.counties, (c) => c.failed);
      const waiting = sum(r.counties, (c) => c.waiting);
      return (
        `${registered} of ${target} simulated voters are registered for ${r.year}` +
        (renewed > 0 ? `; ${renewed} renewed this run with the passkey they had` : '') +
        (waiting > 0 ? `; ${waiting} still waiting` : '') +
        (failed > 0 ? `; ${failed} failed.` : '.')
      );
    }
    case 'next_year':
      return (
        `The demo is now in ${r.year}` +
        (r.closedElections > 0
          ? ` (${r.closedElections} open election${r.closedElections === 1 ? '' : 's'} closed first)`
          : '') +
        `: ${r.followers.current} of ${r.followers.total} state and county servers have checked ` +
        "federal's signed record so far."
      );
    case 'count': {
      const n = (o: string) => r.counties.filter((c) => c.outcome === o).length;
      const refused = r.refusals.length;
      return (
        `Counted ${r.electionId}: count basis ${n('agreed')} agreed, ${n('two_of_three')} two ` +
        `of three, ${n('withheld')} withheld; ` +
        (refused > 0
          ? `${count(refused, 'false decryption share upload')} refused by federal; `
          : '') +
        `results verified at ${r.results.published} of ${r.results.total} servers; ` +
        (r.certified ? 'certified (record 6).' : 'not certified yet.')
      );
    }
    case 'cheat': {
      const verb = r.method === 'stuff' ? 'written' : r.method === 'toss' ? 'deleted' : 'rewritten';
      const name = (id: string): string => (cfg === undefined ? id : tierNameInText(cfg, id));
      return (
        `Simulated cheating (${r.method}) in ${name(r.tierId)}'s database, ${name(r.countyId)}'s ` +
        `ballots: ${r.affected} of ${r.requested} ${r.requested === 1 ? 'ballot' : 'ballots'} ${verb}` +
        (r.affected < r.requested ? ' (no more ballots were there to change).' : '.')
      );
    }
    case 'setup':
      return null;
  }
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
export function limitsDescription(limits: SimLimitsV6): string[] {
  return [
    `New election: at most ${rateText(limits.randomizePerClient)} from you, ` +
      `${rateText(limits.randomizeGlobal)} in total.`,
    `Starting any job (new election, registration, voting, closing, next year, count, ` +
      `simulated cheating): at most ` +
      `${rateText(limits.jobsPerClient)} from you. One job runs at a time for everyone.`,
    `Become a registrar or election admin: at most ${rateText(limits.grantsPerClient)} from ` +
      `you, ${rateText(limits.grantsGlobal)} in total, and ${limits.grantsTotal} ever until the ` +
      `demo is reset.`,
    `Simulate voting: at most ${rateText(limits.votePerClient)} from you, ` +
      `${rateText(limits.voteGlobal)} in total.`,
    `Close voting: at most ${rateText(limits.closePerClient)} from you, ` +
      `${rateText(limits.closeGlobal)} in total.`,
    `Start next year: at most ${rateText(limits.nextYearPerClient)} from you, ` +
      `${rateText(limits.nextYearGlobal)} in total.`,
    `Count: at most ${rateText(limits.countPerClient)} from you, ` +
      `${rateText(limits.countGlobal)} in total.`,
    `Simulate cheating: at most ${rateText(limits.cheatPerClient)} from you, ` +
      `${rateText(limits.cheatGlobal)} in total; 1 to ${limits.cheatMaxBallots} ballots each ` +
      `time, and at most ${limits.cheatsPerElection} simulated cheats per election.`,
    `DMV check-ins: at most ${rateText(limits.checkInPerClient)} from you. Passkey recovery ` +
      `("Lost your passkey?"): at most ${rateText(limits.recoveryPerClient)} from you.`,
    `Fetching your own enrollment code: at most ${rateText(limits.myCodePerClient)} from you.`,
    `Status refreshes: at most ${rateText(limits.statusPerClient)} from you.`,
    `Each new simulated election closes the previous simulator election; trustee key files are ` +
      `kept for the newest ${limits.keptElections}, so an older election can no longer be counted.`,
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
  const paths =
    grant.role === 'registrar'
      ? { enrollPath: staffEnrollPath(grant.tierId), consolePath: registrarPath(grant.tierId) }
      : { enrollPath: federalEnrollPath(grant.tierId), consolePath: PAGE_PATHS['manage-admin'] };
  return {
    ...paths,
    enrollLink: { href: paths.enrollPath, target: '_blank', rel: 'noopener noreferrer' },
  };
}

// ---- the automatic simulated registrar (site restructure A8; Phase 5a check-in) ----

/** 'just now', '42 seconds ago', '3 minutes ago'. */
export function agoText(ms: number): string {
  if (ms < 2000) return 'just now';
  if (ms < 120_000) return `${Math.round(ms / 1000)} seconds ago`;
  return `${Math.round(ms / 60_000)} minutes ago`;
}

/** "1 approval", "0 approvals", "2 codes issued". */
function count(n: number, singular: string, plural = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : plural}`;
}

/** The Simulated registrar block, in words (counts only, never ids). */
export function autoApproveText(
  a: SimAutoApprove,
  nowMs: number,
): { summary: string; detail: string | null; problem: string | null } {
  const summary =
    a.state === 'off'
      ? 'Automatic approval is off in this simulator: approve applications yourself as a county ' +
        'registrar (Become a registrar below).'
      : a.state === 'waiting_for_setup'
        ? 'The simulated registrar starts approving applications once the simulator has signed in ' +
          'its county registrars. Starting any job on an election page retries the setup.'
        : 'A simulated registrar approves applications from the website automatically, in every ' +
          "county: at once after the applicant's DMV check-in, otherwise after about 20 seconds. " +
          "It never touches the simulated voters' applications, and it leaves applications held " +
          'for review to a human registrar.';
  const pass = a.lastPass;
  let detail: string | null;
  if (pass === null) {
    detail = a.state === 'off' ? null : 'No check has finished yet.';
  } else {
    const skipped = pass.countiesSkipped;
    const skippedText =
      skipped > 0 ? `, ${skipped} ${skipped === 1 ? 'county' : 'counties'} skipped` : '';
    detail =
      `Last check ${agoText(nowMs - Date.parse(pass.finishedAt))}: ` +
      `${count(pass.approved, 'approval')}, ` +
      `${count(pass.codesIssued, 'code issued', 'codes issued')}${skippedText}. ` +
      `Since the simulator started: ${count(a.totals.approved, 'approval')}, ` +
      `${count(a.totals.codesIssued, 'code issued', 'codes issued')}.`;
  }
  const problem =
    pass !== null && pass.problem !== null
      ? `Last problem: ${pass.problem.message} (${pass.problem.code})`
      : null;
  return { summary, detail, problem };
}
