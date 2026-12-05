// The voting wizard (Phase 5a, DESIGN 15): one guided flow at /vote with a visible step bar.
//   Start -> Your details -> DMV check-in (simulated) -> Registration (the live checks: county,
//   state DMV, federal duplicates; then one of: already registered / renewed / new account with a
//   one-time code and a passkey / lost passkey with a recovery code and a new passkey)
//   -> Sign in -> Choose election -> Ballot (the 4b steps) -> Receipt and Check my vote.
// Pure: a reducer over explicit events. The page performs every request and the storage side
// effects (wizardMarkerEffect says which). The registration part reuses register-flow.ts as it is.
//
// What lives where: the identity typed in "Your details" lives only in the check_in state (memory)
// and is dropped as soon as the application is created. An enrollment or recovery code lives only
// in the passkey states (register-flow's 'passkey', and 'recovery_passkey'), never anywhere else,
// and is never stored. A recovery application's status token is never kept in any state.
// The enrollment passphrase: the details step turns it into a key in this browser and the wizard
// receives only the key's public half (with its salt and parameters), held next to the identity in
// the check_in state for the application; the passphrase itself is never in any wizard state.
import type {
  ApplicationCreated,
  IdentityInput,
  PassphraseKey,
  RecoverAccountOutcome,
  SimCheckInResponse,
  SimRecoveryResponse,
  VoterRegistrationsView,
} from '@vs/shared';
import { ApiError } from './api.js';
import { describeError, waitText } from './messages.js';
import {
  flowReducer,
  enrollProblemOf,
  initialFlowState,
  markerEffect,
  type FlowApp,
  type FlowEvent,
  type FlowProblem,
  type FlowState,
  type FlowView,
  type HeldCode,
  type ProgressMark,
} from './register-flow.js';
import { SimUnavailableError } from './sim.js';
import { eligibilityFor, type OpenElection } from './voter.js';

export type WizardMode = 'register' | 'recover';
/** Why the wizard came back to Start: an application this tab followed is gone (a demo reset), a
 *  pasted status code was not recognised, or the demo moved to a new year meanwhile. */
export type StartNotice = 'lost' | 'no_match' | 'year_moved';
export type SignInNotice =
  'already_registered' | 'renewed' | 'enrolled' | 'recovered' | 'session_ended';
/** What happened to the "DMV check-in (simulated)" after the application was created. */
export type CheckInState =
  | 'pending' // sent, no answer yet
  | 'recorded' // the simulated registrar recorded it: approval follows at once
  | 'not_needed' // the application had already moved on
  | 'failed' // not recorded: the 20-second fallback approves it anyway
  | 'no_simulator' // this copy of the site has no simulator
  | 'unknown'; // resumed after a reload: not known here

interface Common {
  county: string;
  /** The year this browser registers for (lib/demo-year.ts); null while it loads. */
  year: number | null;
  /** An election picked by the link (?election=): chosen at once when open and eligible. */
  target: string | null;
}

export type WizardStepState =
  | { step: 'start'; notice: StartNotice | null; retry: FlowApp | null }
  | { step: 'details'; mode: WizardMode; problem: 'no_registration' | null }
  | {
      step: 'check_in';
      mode: WizardMode;
      identity: IdentityInput; // memory only, dropped once the application exists
      /** The passphrase key's public half for the application (public data); null: none made. */
      passphraseKey: PassphraseKey | null;
      busy: boolean;
      problem: string | null;
      /** 503 year_not_current answers so far; the page retries after retryDelayMs. */
      retries: number;
      retryDelayMs: number | null;
      noSimulator: boolean;
    }
  | { step: 'checks'; flow: FlowState; checkIn: CheckInState }
  | { step: 'already_registered' }
  | { step: 'renewed'; registrationYear: number | null }
  | { step: 'rejected'; view: FlowView }
  | { step: 'held'; view: FlowView }
  | { step: 'year_passed'; view: FlowView }
  | {
      step: 'recovery_passkey';
      outcome: RecoverAccountOutcome;
      code: HeldCode | null; // memory only; null when the passkeys were revoked and the voter held
      problem: FlowProblem | null;
    }
  | { step: 'sign_in'; notice: SignInNotice | null }
  | { step: 'elections'; registrations: VoterRegistrationsView | null; problem: string | null }
  | { step: 'ballot'; electionId: string; finished: boolean };

export type VoteWizardState = Common & WizardStepState;
export type WizardStep = VoteWizardState['step'];

export type WizardEvent =
  | { type: 'year_known'; year: number }
  | { type: 'county_changed'; county: string }
  | { type: 'register'; year?: number }
  | { type: 'already_registered' }
  | { type: 'continued'; app: FlowApp; nowMs: number } // a pasted status code
  | { type: 'details_done'; identity: IdentityInput; passphraseKey?: PassphraseKey | null }
  | { type: 'check_in_started' }
  | { type: 'apply_failed'; error: unknown }
  | { type: 'created'; created: ApplicationCreated; nowMs: number }
  | { type: 'check_in_answer'; answer: SimCheckInResponse }
  | { type: 'check_in_failed'; error: unknown }
  | { type: 'flow'; event: FlowEvent }
  | { type: 'recovery_answer'; answer: SimRecoveryResponse }
  | { type: 'recovery_failed'; error: unknown }
  | { type: 'recovery_enrolled'; boardSeq: number }
  | { type: 'recovery_enroll_failed'; error: unknown }
  | { type: 'go_sign_in' }
  | { type: 'lost_passkey' }
  | { type: 'signed_in'; county: string }
  | { type: 'signed_out' }
  | { type: 'registrations'; view: VoterRegistrationsView }
  | { type: 'registrations_failed'; error: unknown }
  | { type: 'election_chosen'; electionId: string }
  | { type: 'ballot_finished' }
  | { type: 'back' }
  | { type: 'restart' };

/** The delays before re-sending an application a county answered 503 year_not_current (it has not
 *  applied federal's newest year record yet); after these, the error is shown. */
export const APPLY_RETRY_DELAYS_MS = [2000, 3000, 5000] as const;

export interface WizardInit {
  county: string;
  year: number | null;
  /** A validated election id from the link, else null. */
  election: string | null;
  /** The link carried the fixed already-registered notice. */
  notice: boolean;
  /** A county where this tab holds a voter session that has not expired, else null. */
  signedIn: string | null;
  /** This tab's Register-flow marker with its saved status handle. */
  resume: { app: FlowApp; enrolled: boolean } | null;
  nowMs: number;
}

/** Where the wizard opens (spec 9.3: a session first, then the notice, then a resume, else Start). */
export function initialWizardState(o: WizardInit): VoteWizardState {
  const common: Common = { county: o.county, year: o.year, target: o.election };
  if (o.signedIn !== null) {
    return {
      ...common,
      county: o.signedIn,
      step: 'elections',
      registrations: null,
      problem: null,
    };
  }
  if (o.notice) return { ...common, step: 'sign_in', notice: 'already_registered' };
  if (o.resume !== null && !o.resume.enrolled) {
    return {
      ...common,
      county: o.resume.app.countyId,
      step: 'checks',
      flow: initialFlowState(o.resume, o.nowMs),
      checkIn: 'unknown',
    };
  }
  return { ...common, step: 'start', notice: null, retry: null };
}

function commonOf(s: VoteWizardState): Common {
  return { county: s.county, year: s.year, target: s.target };
}

function start(c: Common, notice: StartNotice | null = null, retry: FlowApp | null = null) {
  return { ...c, step: 'start' as const, notice, retry };
}

/** A "Register for <Y>" button may know a later year than this tab (an election of that year). */
function withYear(c: Common, year: number | undefined): Common {
  if (year === undefined || (c.year !== null && c.year >= year)) return c;
  return { ...c, year };
}

function details(c: Common, mode: WizardMode, problem: 'no_registration' | null = null) {
  return { ...c, step: 'details' as const, mode, problem };
}

/** Lifts register-flow's end states into the wizard's own steps. */
function liftFlow(c: Common, flow: FlowState, checkIn: CheckInState): VoteWizardState {
  switch (flow.step) {
    case 'already_registered':
      return { ...c, step: 'already_registered' };
    case 'renewed':
      return { ...c, step: 'renewed', registrationYear: flow.view.registrationYear ?? c.year };
    case 'rejected':
      return { ...c, step: 'rejected', view: flow.view };
    case 'held':
      return { ...c, step: 'held', view: flow.view };
    case 'year_passed': {
      // The application's year has ended, so the demo is at least one year later: never offer to
      // register again for the year that just passed (the page also reads the year again).
      const passed = flow.view.registrationYear;
      const year =
        passed !== undefined && (c.year === null || c.year <= passed) ? passed + 1 : c.year;
      return { ...c, year, step: 'year_passed', view: flow.view };
    }
    case 'form':
      return flow.notice === 'no_match'
        ? start(c, 'no_match', flow.retry)
        : start(c, flow.notice === 'lost' ? 'lost' : null);
    default:
      return { ...c, step: 'checks', flow, checkIn };
  }
}

function applyFailure(
  s: Extract<VoteWizardState, { step: 'check_in' }>,
  error: unknown,
): VoteWizardState {
  if (error instanceof ApiError && error.code === 'year_not_current') {
    const delay = APPLY_RETRY_DELAYS_MS[s.retries];
    if (delay !== undefined) {
      return {
        ...s,
        busy: false,
        retries: s.retries + 1,
        retryDelayMs: delay,
        problem:
          `Your county has not reached ${s.year ?? 'the new year'} yet (it picks up the new ` +
          `year within seconds). Trying again in ${waitText(delay / 1000)}.`,
      };
    }
    return { ...s, busy: false, retryDelayMs: null, problem: describeError(error) };
  }
  if (error instanceof ApiError && error.code === 'registration_year_passed') {
    // The demo moved on to a new year: the page reads the year again.
    return start(commonOf(s), 'year_moved');
  }
  return { ...s, busy: false, retryDelayMs: null, problem: describeError(error) };
}

function enrollProblem(err: unknown): FlowProblem {
  return enrollProblemOf(err);
}

export function wizardReducer(s: VoteWizardState, e: WizardEvent): VoteWizardState {
  const c = commonOf(s);
  // Events every step understands.
  switch (e.type) {
    case 'year_known':
      return s.year === e.year ? s : { ...s, year: e.year };
    case 'restart':
      return start(c);
    case 'signed_out':
      return s.step === 'elections' || s.step === 'ballot'
        ? { ...c, step: 'sign_in', notice: 'session_ended' }
        : s;
    default:
      break;
  }

  switch (s.step) {
    case 'start':
      if (e.type === 'county_changed') return { ...s, county: e.county };
      if (e.type === 'register') {
        return details(withYear(c, e.year), 'register');
      }
      if (e.type === 'already_registered') return { ...c, step: 'sign_in', notice: null };
      if (e.type === 'continued') {
        const flow = flowReducer(initialFlowState(null, e.nowMs), {
          type: 'continued',
          app: e.app,
          nowMs: e.nowMs,
        });
        return { ...c, county: e.app.countyId, step: 'checks', flow, checkIn: 'unknown' };
      }
      return s;

    case 'details':
      if (e.type === 'county_changed') return { ...s, county: e.county, problem: null };
      if (e.type === 'details_done') {
        return {
          ...c,
          step: 'check_in',
          mode: s.mode,
          identity: e.identity,
          passphraseKey: e.passphraseKey ?? null,
          busy: false,
          problem: null,
          retries: 0,
          retryDelayMs: null,
          noSimulator: false,
        };
      }
      if (e.type === 'back') return start(c);
      return s;

    case 'check_in':
      if (e.type === 'check_in_started') {
        return { ...s, busy: true, problem: null, retryDelayMs: null, noSimulator: false };
      }
      if (e.type === 'apply_failed') return applyFailure(s, e.error);
      if (e.type === 'created' && s.mode === 'register') {
        const flow = flowReducer(initialFlowState(null, e.nowMs), {
          type: 'submitted',
          created: e.created,
          nowMs: e.nowMs,
        });
        return { ...c, county: e.created.countyId, step: 'checks', flow, checkIn: 'pending' };
      }
      if (e.type === 'recovery_answer' && s.mode === 'recover') {
        const a = e.answer;
        return {
          ...c,
          step: 'recovery_passkey',
          outcome: a.outcome,
          code:
            a.enrollmentCode === null
              ? null
              : { code: a.enrollmentCode.code, expiresAt: a.enrollmentCode.expiresAt },
          problem: null,
        };
      }
      if (e.type === 'recovery_failed' && s.mode === 'recover') {
        const err = e.error;
        if (err instanceof ApiError && err.code === 'no_registration') {
          return details(c, 'recover', 'no_registration');
        }
        if (err instanceof SimUnavailableError) {
          return {
            ...s,
            busy: false,
            noSimulator: true,
            problem:
              'This copy of the site has no simulated registrar. Ask a county registrar to ' +
              'recover your passkey: they re-check your ID and give you a recovery code.',
          };
        }
        return { ...s, busy: false, problem: describeError(err) };
      }
      if (e.type === 'back') return details(c, s.mode);
      return s;

    case 'checks':
      if (e.type === 'check_in_answer') {
        return { ...s, checkIn: e.answer.checkedIn ? 'recorded' : 'not_needed' };
      }
      if (e.type === 'check_in_failed') {
        return {
          ...s,
          checkIn: e.error instanceof SimUnavailableError ? 'no_simulator' : 'failed',
        };
      }
      if (e.type === 'flow') return liftFlow(c, flowReducer(s.flow, e.event), s.checkIn);
      if (e.type === 'go_sign_in' && s.flow.step === 'enrolled') {
        return { ...c, step: 'sign_in', notice: 'enrolled' };
      }
      return s;

    case 'already_registered':
      if (e.type === 'go_sign_in') return { ...c, step: 'sign_in', notice: 'already_registered' };
      if (e.type === 'back') return start(c);
      return s;

    case 'renewed':
      if (e.type === 'go_sign_in') return { ...c, step: 'sign_in', notice: 'renewed' };
      if (e.type === 'back') return start(c);
      return s;

    case 'rejected':
    case 'held':
      if (e.type === 'register') return details(c, 'register');
      if (e.type === 'back') return start(c);
      return s;

    case 'year_passed':
      if (e.type === 'register') {
        return details(withYear(c, e.year), 'register');
      }
      if (e.type === 'back') return start(c);
      return s;

    case 'recovery_passkey':
      if (e.type === 'recovery_enrolled') return { ...c, step: 'sign_in', notice: 'recovered' };
      if (e.type === 'recovery_enroll_failed') return { ...s, problem: enrollProblem(e.error) };
      if (e.type === 'lost_passkey') return details(c, 'recover');
      if (e.type === 'back' || e.type === 'go_sign_in')
        return { ...c, step: 'sign_in', notice: null };
      return s;

    case 'sign_in':
      if (e.type === 'county_changed') return { ...s, county: e.county, notice: null };
      if (e.type === 'lost_passkey') return details(c, 'recover');
      if (e.type === 'register') return details(c, 'register');
      if (e.type === 'signed_in') {
        return { ...c, county: e.county, step: 'elections', registrations: null, problem: null };
      }
      if (e.type === 'back') return start(c);
      return s;

    case 'elections':
      if (e.type === 'registrations') {
        return e.view.countyId === s.county ? { ...s, registrations: e.view, problem: null } : s;
      }
      if (e.type === 'registrations_failed') return { ...s, problem: describeError(e.error) };
      if (e.type === 'election_chosen') {
        return { ...c, target: null, step: 'ballot', electionId: e.electionId, finished: false };
      }
      if (e.type === 'register') {
        return details(withYear(c, e.year), 'register');
      }
      return s;

    case 'ballot':
      if (e.type === 'ballot_finished') return { ...s, finished: true };
      if (e.type === 'back') {
        return { ...c, step: 'elections', registrations: null, problem: null };
      }
      return s;
  }
}

// ---- storage side effects (the page performs them) ----

/**
 * What the page does with this tab's resume marker (vs.registerFlow) between two states: 'clear'
 * when a followed application has ended without a new passkey (or the visitor starts over),
 * 'save_enrolled' once there is nothing left to resume (passkey created, or a renewal that kept
 * the passkey). The marker and the saved status handle are written by the page when an
 * application is created in register mode; a recovery application is never saved.
 */
export function wizardMarkerEffect(
  prev: VoteWizardState,
  next: VoteWizardState,
): 'clear' | 'save_enrolled' | null {
  if (prev.step !== 'checks') return null;
  if (next.step === 'checks') {
    const effect = markerEffect(prev.flow.step, next.flow);
    return effect === 'navigate_sign_in' ? 'clear' : effect;
  }
  if (next.step === 'renewed') return 'save_enrolled';
  if (next.step === 'sign_in') return null; // from 'enrolled': already saved
  return 'clear'; // already registered, rejected, held, year passed, back to Start
}

// ---- elections ----

/** The open election the link asked for, when this voter can vote in it; else null. */
export function pickTargetElection(
  target: string | null,
  open: readonly OpenElection[],
  registrations: VoterRegistrationsView | null,
): string | null {
  if (target === null || registrations === null) return null;
  const election = open.find((o) => o.electionId === target);
  if (election === undefined) return null;
  return eligibilityFor(registrations, election.year).eligible ? election.electionId : null;
}

// ---- the step bar ----

export type WizardBarId =
  | 'start'
  | 'details'
  | 'check_in'
  | 'registration'
  | 'sign_in'
  | 'elections'
  | 'ballot'
  | 'receipt';

export interface WizardBarStep {
  id: WizardBarId;
  label: string;
  detail: string;
  mark: ProgressMark;
}

const BAR: readonly { id: WizardBarId; label: string }[] = [
  { id: 'start', label: 'Start' },
  { id: 'details', label: 'Your details' },
  { id: 'check_in', label: 'DMV check-in' },
  { id: 'registration', label: 'Registration' },
  { id: 'sign_in', label: 'Sign in' },
  { id: 'elections', label: 'Choose election' },
  { id: 'ballot', label: 'Ballot' },
  { id: 'receipt', label: 'Receipt' },
];

/** The bar position of a wizard step. */
export function barIndex(s: VoteWizardState): number {
  switch (s.step) {
    case 'start':
      return 0;
    case 'details':
      return 1;
    case 'check_in':
      return 2;
    case 'checks':
    case 'already_registered':
    case 'renewed':
    case 'rejected':
    case 'held':
    case 'year_passed':
    case 'recovery_passkey':
      return 3;
    case 'sign_in':
      return 4;
    case 'elections':
      return 5;
    case 'ballot':
      return s.finished ? 7 : 6;
  }
}

function barDetail(id: WizardBarId, s: VoteWizardState): string {
  const recover =
    (s.step === 'details' || s.step === 'check_in') && s.mode === 'recover'
      ? true
      : s.step === 'recovery_passkey';
  const year = s.year === null ? 'this year' : String(s.year);
  switch (id) {
    case 'start':
      return `Register for ${year}, or sign in if you are already registered.`;
    case 'details':
      return recover
        ? 'The details you registered with, to prove it is you.'
        : 'Your name, date of birth, address, driver licence and SSN digits (made up).';
    case 'check_in':
      return 'Show your ID at the county office (simulated).';
    case 'registration':
      return recover
        ? 'A registrar re-checks you and gives a recovery code; you create a new passkey.'
        : 'County registrar, state DMV and federal duplicate checks; then your passkey.';
    case 'sign_in':
      return 'Sign in to your county with your passkey.';
    case 'elections':
      return 'Pick an open election you are registered for.';
    case 'ballot':
      return 'Encrypted in this browser, cast to county, state and federal at once.';
    case 'receipt':
      return 'Your receipt, and Check my vote.';
  }
}

/** The eight steps with their marks (glyph and word on screen, never colour alone). */
export function wizardBar(s: VoteWizardState): WizardBarStep[] {
  const index = barIndex(s);
  return BAR.map((b, i) => {
    let mark: ProgressMark = i < index ? 'done' : i === index ? 'current' : 'pending';
    if (i === 3 && index === 3) {
      if (s.step === 'rejected' || s.step === 'year_passed') mark = 'failed';
      if (s.step === 'held') mark = 'held';
    }
    return { id: b.id, label: b.label, detail: barDetail(b.id, s), mark };
  });
}

/** "Step 3 of 8: DMV check-in". */
export function barSummary(s: VoteWizardState): string {
  const index = barIndex(s);
  return `Step ${index + 1} of ${BAR.length}: ${BAR[index]?.label ?? ''}`;
}

// ---- texts ----

export function noRegistrationText(year: number | null, county: string): string {
  const y = year === null ? 'this year' : String(year);
  return (
    `No registration for ${y} at ${county} matches these details. Check them, or register for ` +
    `${y} first.`
  );
}

export const CHECK_IN_TEXT: Readonly<Record<CheckInState, string | null>> = {
  pending: 'Telling the simulated registrar that you checked in…',
  recorded:
    'DMV check-in recorded: the simulated registrar approves your application in a few seconds.',
  not_needed: 'Your application had already moved on, so no check-in was needed.',
  failed:
    'The simulated registrar did not get your check-in; it approves your application within ' +
    'about 20 seconds anyway.',
  no_simulator:
    'This copy of the site has no simulated registrar: a county registrar must approve your ' +
    'application.',
  unknown: null,
};

/**
 * Whether the details step offers "Use a sample identity". Never for passkey recovery: the sample
 * identities are shared by every visitor of the demo, so a random one there would match (and take
 * over) another visitor's registration.
 */
export function offersSampleIdentities(mode: WizardMode): boolean {
  return mode !== 'recover';
}

export const RECOVER_DETAILS_NOTE =
  'Type the exact details you registered with. Sample identities are shared by everyone who ' +
  "tries this demo, so this step does not offer them: recovering with someone else's details " +
  'would take over their account and lock them out.';

export function renewedText(year: number | null, county: string): string {
  return (
    `Your registration for ${year ?? 'this year'} renewed your account at ${county}. Sign in ` +
    'with the passkey you already have.'
  );
}

export function yearPassedText(view: FlowView, current: number | null): string {
  const was =
    view.registrationYear === undefined ? 'an earlier year' : String(view.registrationYear);
  return current === null
    ? `This application was for ${was}; the demo has moved on to a new year.`
    : `This application was for ${was}; the demo is now in ${current}.`;
}

export const RECOVERY_TEXT: Readonly<Record<RecoverAccountOutcome, string>> = {
  recovered:
    'Your identity was re-checked by the simulated registrar, and every passkey you had was ' +
    'revoked (recorded on the county board). Create a new passkey with this recovery code.',
  code_issued:
    'Your identity was re-checked by the simulated registrar. Your registration had no working ' +
    'passkey, so this is a one-time enrollment code: create your passkey with it.',
  revoked_held:
    'Your identity was re-checked and every passkey you had was revoked, but your registration ' +
    'is held for review, so no new code can be issued until a person reviews it.',
};
