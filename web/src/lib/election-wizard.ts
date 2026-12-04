// The election wizard's eight steps (DESIGN 15, 20; one step at a time since 2026-12-04): each
// step's mark, short detail and whether it can be opened, the step shown by default and when it
// may be chosen (defaultSettled), the `?step=` parameter, Back / Next with their labels and
// reasons, and the "Next is now possible" note. Every
// input is what this browser verified (federal's records and manifest against the pinned key, the
// follower rows, via setupSteps / verifiedState / record 5) plus the simulator's status only for
// the registered-voter count and the cheats list. Pure: no DOM, so web/test covers it.
import { ELECTION_STATE_ORDER, type ElectionState, type JurisdictionsConfig } from '@vs/shared';
import { registeredVotersLine } from './elections.js';
import type { ProgressMark } from './register-flow.js';

export const ELECTION_STEP_IDS = [
  'create',
  'setup',
  'register',
  'vote',
  'cheat',
  'close',
  'count',
  'results',
] as const;
export type ElectionStepId = (typeof ELECTION_STEP_IDS)[number];

export const ELECTION_STEP_NAMES: Readonly<Record<ElectionStepId, string>> = {
  create: 'Create',
  setup: 'Setup',
  register: 'Register voters',
  vote: 'Vote',
  cheat: 'Cheat (optional)',
  close: 'Close voting',
  count: 'Count',
  results: 'Results',
};

export interface ElectionWizardInput {
  /** verifiedState(verification): the newest verified record's state, else null. */
  state: ElectionState | null;
  /** setupSteps(...)'s rows (only `mark` is read). */
  setup: readonly { mark: ProgressMark }[];
  /** The election's year (electionHeading(...).year), null while unknown. */
  year: number | null;
  /** Simulated voters registered for `year` (registeredForYear), null when not known. */
  registered: number | null;
  /** Simulated cheats done in this election: simEntry.cheats.length; null when not known (no
   *  simulator status, or the status has no entry for it: it lists only the newest elections). */
  cheats: number | null;
  /** verifiedRecord(verification, 5) !== null: the count started (federal's record 5). */
  countStarted: boolean;
  /**
   * Setup was seen done earlier on this page (a latch kept by the page). Register voters stays
   * reachable once Setup was done, so one state or county missing one poll (an unreachable row)
   * never takes it away; Setup's own mark stays live.
   */
  setupSeenDone: boolean;
}

/** One row of the step bar: ProgressSteps' StepRow plus `reachable`. */
export interface ElectionWizardStep {
  id: ElectionStepId;
  label: string;
  detail: string;
  mark: ProgressMark;
  /** Can be opened now: a link in the bar, a Next target. */
  reachable: boolean;
}

const atLeast = (state: ElectionState | null, min: ElectionState): boolean =>
  state !== null && ELECTION_STATE_ORDER.indexOf(state) >= ELECTION_STATE_ORDER.indexOf(min);

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Simulated voters registered for `year`. The simulator's `voters[].registered` counts only the
 * demo's current year, so another year's count is not known (null).
 */
export function registeredForYear(
  cfg: JurisdictionsConfig,
  status: {
    year: { current: number };
    voters: readonly { countyId: string; defaultTarget: number; registered: number }[];
  } | null,
  year: number | null,
): number | null {
  if (status === null || year === null) return null;
  if (status.year.current !== year) return null;
  return registeredVotersLine(cfg, year, status.voters).registered;
}

/** The eight rows of the step bar, in order, each from what this browser verified. */
export function electionWizardSteps(input: ElectionWizardInput): ElectionWizardStep[] {
  const { state, setup, countStarted } = input;
  const setupFailed = setup.some((s) => s.mark === 'failed');
  const setupDone = setup.length > 0 && setup.every((s) => s.mark === 'done');
  const doneChecks = setup.filter((s) => s.mark === 'done').length;
  const open = atLeast(state, 'OPEN');
  const closed = atLeast(state, 'CLOSED');
  const certified = state === 'CERTIFIED';
  const counting = atLeast(state, 'TALLYING') || countStarted;
  const cheats = input.cheats ?? 0;
  const cheatsKnown = input.cheats !== null;
  const registered = input.registered;
  const y = input.year === null ? 'the year' : String(input.year);

  const raw: {
    id: ElectionStepId;
    reachable: boolean;
    done: boolean;
    failed: boolean;
    detail: string;
  }[] = [
    { id: 'create', reachable: false, done: true, failed: false, detail: 'The election exists.' },
    {
      id: 'setup',
      reachable: true,
      done: setupDone,
      failed: setupFailed,
      detail: setupFailed
        ? 'A setup check failed in this browser'
        : setupDone
          ? 'Every setup check verified in this browser'
          : `${doneChecks} of ${setup.length} setup checks verified`,
    },
    {
      id: 'register',
      reachable: setupDone || input.setupSeenDone,
      done: (registered ?? 0) > 0 || closed,
      failed: false,
      detail:
        registered !== null && registered > 0
          ? `${plural(registered, 'simulated voter')} registered for ${y}`
          : closed
            ? 'Voting has closed'
            : registered === 0
              ? `No simulated voters registered for ${y} yet`
              : 'Simulated voters: not known',
    },
    {
      id: 'vote',
      reachable: open,
      done: closed,
      failed: false,
      detail: closed ? 'Voting has closed' : open ? 'Voting is open' : 'Opens after setup',
    },
    {
      id: 'cheat',
      reachable: open,
      done: cheats > 0 || countStarted,
      failed: false,
      detail:
        cheats > 0
          ? plural(cheats, 'cheat')
          : countStarted
            ? cheatsKnown
              ? 'skipped'
              : 'Closed; the cheats done are not known here'
            : open
              ? 'Optional'
              : 'Optional, once voting is open',
    },
    {
      id: 'close',
      reachable: open,
      done: closed,
      failed: false,
      detail: closed
        ? "Voting closed (federal's record 4 verified)"
        : open
          ? 'Voting is open'
          : 'After voting opens',
    },
    {
      id: 'count',
      reachable: closed,
      done: certified,
      failed: false,
      detail: certified
        ? 'Certified (record 6 verified)'
        : countStarted || state === 'TALLYING'
          ? 'Counting (record 5 verified)'
          : state === 'CLOSED'
            ? 'Ready to count'
            : 'After voting closes',
    },
    {
      id: 'results',
      reachable: counting,
      done: certified,
      failed: false,
      detail: certified
        ? 'Final: certified'
        : counting
          ? 'Not final yet'
          : 'After the count starts',
    },
  ];

  // As in setupSteps: no step after a failed one is "in progress"; Cheat is optional, so it is
  // never the step the election is "at".
  let currentGiven = false;
  return raw.map((r) => {
    let mark: ProgressMark;
    if (r.failed) {
      mark = 'failed';
      currentGiven = true;
    } else if (r.done) mark = 'done';
    else if (r.id !== 'cheat' && !currentGiven) {
      mark = 'current';
      currentGiven = true;
    } else mark = 'pending';
    return {
      id: r.id,
      label: ELECTION_STEP_NAMES[r.id],
      detail: r.detail,
      mark,
      reachable: r.reachable,
    };
  });
}

/** The bar on /elections/new: Create in progress, nothing else yet, nothing reachable. */
export function newElectionBar(): ElectionWizardStep[] {
  return ELECTION_STEP_IDS.map((id) =>
    id === 'create'
      ? {
          id,
          label: ELECTION_STEP_NAMES[id],
          detail: 'Fill in the form, then press Create.',
          mark: 'current' as const,
          reachable: false,
        }
      : {
          id,
          label: ELECTION_STEP_NAMES[id],
          detail: 'After the election is created.',
          mark: 'pending' as const,
          reachable: false,
        },
  );
}

/** The `?step=` value as a step id; null when absent or not exactly one of the ids. */
export function parseStepParam(param: string | null): ElectionStepId | null {
  if (param === null) return null;
  return (ELECTION_STEP_IDS as readonly string[]).includes(param)
    ? (param as ElectionStepId)
    : null;
}

/** The step shown when the URL names none (or one that cannot be opened). */
export function defaultStep(
  input: ElectionWizardInput,
  steps: readonly ElectionWizardStep[],
): ElectionStepId {
  switch (input.state) {
    case null:
    case 'DRAFT':
    case 'KEY_CEREMONY':
      return 'setup';
    case 'OPEN': {
      const chosen: ElectionStepId = input.registered === 0 ? 'register' : 'vote';
      if (chosen === 'register' && steps.find((s) => s.id === 'register')?.reachable !== true) {
        return 'setup';
      }
      return chosen;
    }
    case 'CLOSED':
    case 'TALLYING':
      return 'count';
    case 'CERTIFIED':
      return 'results';
  }
}

/**
 * The step shown. A valid step in the URL is shown when it is reachable, or when it is the step
 * already on screen (the wizard never moves by itself). Until the page has settled, nothing is
 * chosen; then an absent, unknown or unreachable step becomes the default, written into the URL
 * with history replace.
 */
export function resolveStep(input: {
  param: string | null;
  settled: boolean;
  steps: readonly ElectionWizardStep[];
  fallback: ElectionStepId;
  shownBefore: ElectionStepId | null;
}): { shown: ElectionStepId | null; replace: ElectionStepId | null } {
  const id = parseStepParam(input.param);
  if (
    id !== null &&
    (input.steps.find((s) => s.id === id)?.reachable === true || id === input.shownBefore)
  ) {
    return { shown: id, replace: null };
  }
  if (!input.settled) return { shown: null, replace: null };
  return { shown: input.fallback, replace: input.fallback };
}

const stepIndex = (id: ElectionStepId): number => ELECTION_STEP_IDS.indexOf(id);

/** "Step 4 of 8: Vote". */
export function stepHeading(id: ElectionStepId): string {
  return `Step ${stepIndex(id) + 1} of ${ELECTION_STEP_IDS.length}: ${ELECTION_STEP_NAMES[id]}`;
}

/** "Vote · <election title>" (PageTitle adds " · VotingSystem"). Text only. */
export function stepDocumentTitle(id: ElectionStepId, title: string): string {
  return `${ELECTION_STEP_NAMES[id]} · ${title}`;
}

/** Why Next is disabled: the verified fact the target step waits for. */
export const UNREACHABLE_REASONS: Readonly<Record<ElectionStepId, string>> = {
  create: '',
  setup: '',
  register: 'Register voters opens once every setup check is verified in this browser.',
  vote: "Available once voting is open: federal's signed record 3, verified in this browser.",
  cheat: "Available once voting is open: federal's signed record 3, verified in this browser.",
  close: "Available once voting is open: federal's signed record 3, verified in this browser.",
  count: "Available once voting has closed: federal's signed record 4, verified in this browser.",
  results:
    "Available once the count has started: federal's signed record 5, verified in this browser.",
};

export interface StepNav {
  back: { id: ElectionStepId; label: string } | null;
  next: { id: ElectionStepId; label: string; enabled: boolean; reason: string | null } | null;
}

/** Back (the nearest reachable earlier step) and Next (the next step in order) below a step. */
export function stepNav(
  shown: ElectionStepId,
  steps: readonly ElectionWizardStep[],
  cheats: number | null,
): StepNav {
  const at = stepIndex(shown);
  const reachable = (id: ElectionStepId) => steps.find((s) => s.id === id)?.reachable === true;

  let back: StepNav['back'] = null;
  for (let i = at - 1; i >= 0; i -= 1) {
    const id = ELECTION_STEP_IDS[i] as ElectionStepId;
    if (reachable(id)) {
      back = { id, label: `Back: ${ELECTION_STEP_NAMES[id]}` };
      break;
    }
  }

  let next: StepNav['next'] = null;
  if (shown !== 'create' && shown !== 'results') {
    const target = ELECTION_STEP_IDS[at + 1] as ElectionStepId;
    const enabled = reachable(target);
    const label =
      shown === 'cheat'
        ? (cheats ?? 0) > 0
          ? 'Next: Close voting'
          : 'Skip cheating'
        : `Next: ${ELECTION_STEP_NAMES[target]}`;
    next = { id: target, label, enabled, reason: enabled ? null : UNREACHABLE_REASONS[target] };
  }
  return { back, next };
}

/** The polite note shown on a step once a verified change makes a later step possible. */
export function readyNote(
  shown: ElectionStepId,
  input: ElectionWizardInput,
  steps: readonly ElectionWizardStep[],
): { text: string; target: ElectionStepId } | null {
  const certifiedNote = {
    text: "The election is certified: federal's record 6 is verified in this browser.",
    target: 'results' as const,
  };
  switch (shown) {
    case 'setup':
      return steps.find((s) => s.id === 'setup')?.mark === 'done'
        ? {
            text: 'Setup is complete: every check is verified in this browser.',
            target: 'register',
          }
        : null;
    case 'register':
    case 'vote':
    case 'cheat':
    case 'close':
      // Each note says only what is true now: a certified election's count is not "to start".
      if (input.state === 'CERTIFIED') return certifiedNote;
      if (input.state === 'TALLYING' || input.countStarted) {
        return {
          text: "The count has started: federal's record 5 is verified in this browser.",
          target: 'count',
        };
      }
      return input.state === 'CLOSED'
        ? {
            text: "Voting has closed: federal's record 4 is verified in this browser, so the count can start.",
            target: 'count',
          }
        : null;
    case 'count':
      return input.state === 'CERTIFIED' ? certifiedNote : null;
    default:
      return null;
  }
}

/** How many failed federal polls in a row settle the default without a verified record. */
export const SETTLE_AFTER_FAILURES = 3;

/**
 * Whether the page knows enough to choose the default step (resolveStep's `settled`). Federal's
 * view must be verified (one failed poll is not enough to give up: the default would be Setup and
 * stay in the URL; only SETTLE_AFTER_FAILURES failures in a row are). For an OPEN election the
 * default also needs the simulator's registered count (or to know it will not come), and, while
 * Register voters is not reachable, one more federal poll: one state or county missing the first
 * poll would otherwise make the default Setup.
 */
export function defaultSettled(input: {
  /** The federal tier is deployed in this build (else nothing will be verified). */
  deployed: boolean;
  /** A federal detail was read and verified on this page. */
  verified: boolean;
  /** Federal polls that failed in a row since the last success. */
  failedPolls: number;
  /** Federal polls that succeeded on this page. */
  okPolls: number;
  state: ElectionState | null;
  registerReachable: boolean;
  /** The simulator's client is available in this build. */
  simAvailable: boolean;
  /** The simulator's status is known. */
  simKnown: boolean;
  /** The simulator's status poll failed with nothing to show. */
  simFailed: boolean;
}): boolean {
  if (!input.deployed) return true;
  if (!input.verified) return input.failedPolls >= SETTLE_AFTER_FAILURES;
  if (input.state !== 'OPEN') return true;
  const simSettled = !input.simAvailable || input.simKnown || input.simFailed;
  return simSettled && (input.registerReachable || input.okPolls >= 2);
}
