// The guided registration flow (site restructure A4; Phase 5a: the "Registration" step of the
// voting wizard): live progress of the real checks -> the enrollment code in this tab -> the
// passkey -> "You're registered"; or, for a renewal that kept an existing passkey, "renewed". It
// reads the per-year registration view (GET /applications/:id/registration) when the page has it,
// and the plain status view otherwise (both fit FlowView). Pure: a reducer over
// explicit events (the page performs the requests and the storage side effects), the polling
// schedule, the progress steps and every outcome text, so web/test covers all of it under Node.
//
// The enrollment code lives only in the 'passkey' state (memory) and is never written anywhere;
// the 'code' step may also remember the code that just failed (staleCode, memory only) so a
// simulator answer with that same code counts as "no code yet"; the next my-code request names it
// (failedCode), so the simulator drops it and its registrar issues a new one. The passphrase is
// never in any state here.
// The "already registered" outcome carries exactly one fact: the flow shows no other application's
// id, status, code or county.
import {
  formatEnrollmentCode,
  parseEnrollmentCode,
  type AccountKind,
  type ApplicationCreated,
  type ApplicationReason,
  type ApplicationRegistrationView,
  type ApplicationStatusView,
  type SimMyCodeRequest,
  type SimMyCodeResponse,
} from '@vs/shared';
import { ApiError } from './api.js';
import { EnrollmentCodeFormatError } from './enroll.js';
import { describeError, waitText } from './messages.js';
import { SimUnavailableError } from './sim.js';
import type { SavedApplication } from './storage.js';

export type FlowApp = SavedApplication; // { countyId, applicationId, statusToken }

/**
 * What the flow knows about the application: the status view, plus (Phase 5a, from the
 * registration view) its year and whether a registered application renewed an account that keeps
 * its passkey. No personal details.
 */
export type FlowView = ApplicationStatusView & {
  registrationYear?: number;
  account?: AccountKind | null;
  passkeyEnrolled?: boolean | null;
};

/** The registration view (GET /applications/:id/registration) as the flow keeps it. */
export function toFlowView(v: ApplicationRegistrationView): FlowView {
  return {
    applicationId: v.applicationId,
    countyId: v.countyId,
    status: v.status,
    reason: v.reason,
    submittedAt: v.submittedAt,
    updatedAt: v.updatedAt,
    registrationYear: v.registrationYear,
    account: v.account,
    passkeyEnrolled: v.passkeyEnrolled,
  };
}
export interface HeldCode {
  code: string;
  expiresAt: string | null; // null: typed by hand
}
export type FlowProblem =
  | { kind: 'invalid_code' }
  // The enrollment passphrase: the county's one generic answer to a wrong passphrase proof.
  | { kind: 'passphrase_mismatch' }
  | { kind: 'other'; message: string };

/**
 * The POST /sim/my-code request: the application's handle and, when the code that just failed is
 * known (staleCode), that code, so the simulator drops it if it still holds it and asks its
 * registrar for a new one (review PP-1). A code that does not parse is left out.
 */
export function myCodeRequest(app: FlowApp, staleCode: string | null): SimMyCodeRequest {
  const request: SimMyCodeRequest = {
    countyId: app.countyId,
    applicationId: app.applicationId,
    statusToken: app.statusToken,
  };
  const canonical = staleCode === null ? null : parseEnrollmentCode(staleCode);
  if (canonical !== null) request.failedCode = formatEnrollmentCode(canonical);
  return request;
}

/** What a failed code enrollment shows (the wizard's recovery step uses it too). */
export function enrollProblemOf(err: unknown): FlowProblem {
  if (err instanceof ApiError && err.code === 'invalid_code') return { kind: 'invalid_code' };
  if (err instanceof ApiError && err.code === 'passphrase_mismatch') {
    return { kind: 'passphrase_mismatch' };
  }
  if (err instanceof EnrollmentCodeFormatError) return { kind: 'other', message: err.message };
  return { kind: 'other', message: describeError(err) };
}

export type FlowState =
  | { step: 'form'; notice: 'lost' | null }
  // A pasted status code the county did not recognise (review F7): wrong county or a typo, not a
  // reset. `retry` (memory only) refills the Continue box so the visitor can fix the county.
  | { step: 'form'; notice: 'no_match'; retry: FlowApp }
  | {
      step: 'checking';
      app: FlowApp;
      view: FlowView | null;
      polls: number;
      statusSinceMs: number;
      problem: string | null;
      pausedUntilMs: number | null;
      /** Set only while a pasted status code has not been confirmed by a status answer yet. */
      pasted?: true;
    }
  | {
      step: 'code';
      app: FlowApp;
      view: FlowView;
      attempts: number;
      problem: string | null;
      pausedUntilMs: number | null;
      gaveUp: boolean;
      /** The code that just failed or expired (memory only): the same code again is no code. */
      staleCode: string | null;
    }
  | {
      step: 'passkey';
      app: FlowApp;
      view: FlowView;
      code: HeldCode;
      problem: FlowProblem | null;
    }
  | { step: 'enrolled'; app: FlowApp; boardSeq: number | null }
  | { step: 'rejected'; app: FlowApp; view: FlowView }
  | { step: 'held'; app: FlowApp; view: FlowView }
  // Phase 5a: registered by renewing an account whose passkey still works: no code, sign in.
  | { step: 'renewed'; app: FlowApp; view: FlowView }
  // Phase 5a: the registration year ended before the application was decided.
  | { step: 'year_passed'; app: FlowApp; view: FlowView }
  | { step: 'already_registered'; app: FlowApp }; // transient: the wizard moves on at once

export type FlowEvent =
  | { type: 'submitted'; created: ApplicationCreated; nowMs: number }
  | { type: 'continued'; app: FlowApp; nowMs: number } // a pasted status code
  | { type: 'status'; view: FlowView; nowMs: number }
  | { type: 'status_failed'; error: unknown; nowMs: number }
  | { type: 'code_answer'; answer: SimMyCodeResponse; nowMs: number }
  | { type: 'code_failed'; error: unknown; nowMs: number }
  | { type: 'ask_again'; nowMs: number } // "Ask again" / "Get a new code"
  | { type: 'code_typed'; code: string } // already formatted XXXX-XXXX-XXXX
  | { type: 'enrolled'; boardSeq: number }
  | { type: 'enroll_failed'; error: unknown }
  | { type: 'restart' };

type Checking = Extract<FlowState, { step: 'checking' }>;
type Code = Extract<FlowState, { step: 'code' }>;

export function initialFlowState(
  resume: { app: FlowApp; enrolled: boolean } | null,
  nowMs: number,
): FlowState {
  if (resume === null) return { step: 'form', notice: null };
  const app = copyApp(resume.app);
  if (resume.enrolled) return { step: 'enrolled', app, boardSeq: null };
  return checking(app, null, 0, nowMs);
}

function copyApp(app: FlowApp): FlowApp {
  return { countyId: app.countyId, applicationId: app.applicationId, statusToken: app.statusToken };
}

function checking(
  app: FlowApp,
  view: FlowView | null,
  polls: number,
  statusSinceMs: number,
): Checking {
  return { step: 'checking', app, view, polls, statusSinceMs, problem: null, pausedUntilMs: null };
}

function freshCode(app: FlowApp, view: FlowView, staleCode: string | null = null): Code {
  return {
    step: 'code',
    app,
    view,
    attempts: 0,
    problem: null,
    pausedUntilMs: null,
    gaveUp: false,
    staleCode,
  };
}

/**
 * What an application's status means for the flow. 'renewed' (Phase 5a): registered, and the
 * county linked it to this voter's account of an earlier year, which still has a passkey.
 */
export function outcomeOf(
  view: Pick<FlowView, 'status' | 'reason' | 'account' | 'passkeyEnrolled'>,
):
  | 'waiting'
  | 'registered'
  | 'renewed'
  | 'already_registered'
  | 'year_passed'
  | 'rejected'
  | 'held' {
  switch (view.status) {
    case 'registered':
      return view.account === 'renewal' && view.passkeyEnrolled === true ? 'renewed' : 'registered';
    case 'rejected':
      if (view.reason === 'already_registered') return 'already_registered';
      if (view.reason === 'registration_year_passed') return 'year_passed';
      return 'rejected';
    case 'pending_review':
      return 'held';
    default:
      return 'waiting';
  }
}

function sameApp(app: FlowApp, other: { applicationId: string; countyId: string }): boolean {
  return app.applicationId === other.applicationId && app.countyId === other.countyId;
}

function retryAfterMs(err: ApiError): number {
  return (err.retryAfterSeconds ?? 60) * 1000;
}

export function flowReducer(state: FlowState, event: FlowEvent): FlowState {
  if (event.type === 'restart') return { step: 'form', notice: null };
  switch (state.step) {
    case 'form':
      if (event.type === 'submitted') {
        const c = event.created;
        const app = {
          countyId: c.countyId,
          applicationId: c.applicationId,
          statusToken: c.statusToken,
        };
        const view: FlowView = {
          applicationId: c.applicationId,
          countyId: c.countyId,
          status: 'submitted',
          reason: null,
          submittedAt: c.submittedAt,
          updatedAt: c.submittedAt,
        };
        return checking(app, view, 0, event.nowMs);
      }
      if (event.type === 'continued') {
        return { ...checking(copyApp(event.app), null, 0, event.nowMs), pasted: true };
      }
      return state;

    case 'checking':
      if (event.type === 'status') {
        const view = event.view;
        if (!sameApp(state.app, view)) return state;
        switch (outcomeOf(view)) {
          case 'waiting': {
            const changed = state.view === null || state.view.status !== view.status;
            return checking(
              state.app,
              view,
              state.polls + 1,
              changed ? event.nowMs : state.statusSinceMs,
            );
          }
          case 'registered':
            return freshCode(state.app, view);
          case 'renewed':
            return { step: 'renewed', app: state.app, view };
          case 'year_passed':
            return { step: 'year_passed', app: state.app, view };
          case 'already_registered':
            return { step: 'already_registered', app: state.app };
          case 'rejected':
            return { step: 'rejected', app: state.app, view };
          case 'held':
            return { step: 'held', app: state.app, view };
        }
        return state;
      }
      if (event.type === 'status_failed') {
        const err = event.error;
        if (err instanceof ApiError && (err.status === 404 || err.status === 401)) {
          // A pasted code never confirmed: the county or the code is wrong (review F7). An
          // application this tab followed before: it is gone (a demo reset).
          return state.pasted === true
            ? { step: 'form', notice: 'no_match', retry: state.app }
            : { step: 'form', notice: 'lost' };
        }
        if (err instanceof ApiError && err.status === 429) {
          const ms = retryAfterMs(err);
          return {
            ...state,
            polls: state.polls + 1,
            pausedUntilMs: event.nowMs + ms,
            problem: `Status checks are limited per address. Checking again in ${waitText(ms / 1000)}.`,
          };
        }
        return {
          ...state,
          polls: state.polls + 1,
          problem: `Could not check the status just now: ${describeError(err)} Trying again shortly.`,
        };
      }
      return state;

    case 'code':
      if (event.type === 'code_answer') {
        const answer = event.answer;
        if (!sameApp(state.app, answer)) return state;
        if (answer.status !== 'registered') return checking(state.app, state.view, 0, event.nowMs);
        if (answer.enrollmentCode !== null && answer.enrollmentCode.code !== state.staleCode) {
          return {
            step: 'passkey',
            app: state.app,
            view: state.view,
            code: { code: answer.enrollmentCode.code, expiresAt: answer.enrollmentCode.expiresAt },
            problem: null,
          };
        }
        const attempts = state.attempts + 1;
        return {
          ...state,
          attempts,
          problem: null,
          pausedUntilMs: null,
          gaveUp: codeRetryDelayMs(attempts) === null,
        };
      }
      if (event.type === 'code_failed') {
        const err = event.error;
        if (err instanceof ApiError && err.status === 404) return { step: 'form', notice: 'lost' };
        if (err instanceof SimUnavailableError) {
          return {
            ...state,
            gaveUp: true,
            problem:
              'This copy of the site has no simulator, so no code can arrive here. Enter a code a ' +
              'registrar gave you.',
          };
        }
        const attempts = state.attempts + 1;
        const gaveUp = codeRetryDelayMs(attempts) === null;
        if (err instanceof ApiError && err.status === 429) {
          const ms = retryAfterMs(err);
          return {
            ...state,
            attempts,
            pausedUntilMs: event.nowMs + ms,
            problem: `Too many requests for your code from your address. Asking again in ${waitText(ms / 1000)}.`,
            gaveUp,
          };
        }
        return {
          ...state,
          attempts,
          problem: `Could not ask for your code: ${describeError(err)}`,
          gaveUp,
        };
      }
      if (event.type === 'code_typed') {
        return {
          step: 'passkey',
          app: state.app,
          view: state.view,
          code: { code: event.code, expiresAt: null },
          problem: null,
        };
      }
      if (event.type === 'ask_again') return freshCode(state.app, state.view, state.staleCode);
      return state;

    case 'passkey':
      if (event.type === 'enrolled') {
        return { step: 'enrolled', app: state.app, boardSeq: event.boardSeq };
      }
      if (event.type === 'enroll_failed')
        return { ...state, problem: enrollProblemOf(event.error) };
      // "Get a new code" after this code failed or expired: the same code is not asked for again.
      if (event.type === 'ask_again') return freshCode(state.app, state.view, state.code.code);
      return state;

    default:
      return state;
  }
}

// ---- timing (all polling runs only while the page is visible) ----

/** Delay before the next status poll; `polls` = answers (ok or failed) so far in this checking step. */
export function statusPollDelayMs(polls: number): number {
  if (polls <= 3) return 2000;
  if (polls <= 5) return 3000;
  if (polls <= 7) return 5000;
  if (polls <= 17) return 10_000;
  return 60_000;
}

export function nextStatusDelayMs(state: Checking, nowMs: number): number {
  return Math.max(statusPollDelayMs(state.polls), (state.pausedUntilMs ?? 0) - nowMs);
}

export const CODE_RETRY_DELAYS_MS = [2000, 3000, 5000, 10_000, 15_000, 30_000] as const;

/** attempts >= 1; null when the schedule is used up (then gaveUp). */
export function codeRetryDelayMs(attempts: number): number | null {
  if (!Number.isInteger(attempts) || attempts < 1) return null;
  return CODE_RETRY_DELAYS_MS[attempts - 1] ?? null;
}

/** null if gaveUp; attempts 0 asks now; else the schedule's delay, or longer while paused. */
export function nextCodeDelayMs(state: Code, nowMs: number): number | null {
  if (state.gaveUp) return null;
  const base = state.attempts === 0 ? 0 : (codeRetryDelayMs(state.attempts) ?? 0);
  return Math.max(base, (state.pausedUntilMs ?? 0) - nowMs);
}

export const SLOW_AFTER_MS = 45_000;

/** 'registrar' when status submitted, 'checks' when approved | pending_federal, for >= SLOW_AFTER_MS
 *  since statusSinceMs; else null. */
export function slowKind(state: FlowState, nowMs: number): 'registrar' | 'checks' | null {
  if (state.step !== 'checking' || state.view === null) return null;
  if (nowMs - state.statusSinceMs < SLOW_AFTER_MS) return null;
  const s = state.view.status;
  if (s === 'submitted') return 'registrar';
  if (s === 'approved' || s === 'pending_federal') return 'checks';
  return null;
}

// ---- the progress view ----

export type ProgressStepId = 'received' | 'registrar' | 'state' | 'federal' | 'registered';
export type ProgressMark = 'done' | 'current' | 'pending' | 'failed' | 'held';
export interface ProgressStep {
  id: ProgressStepId;
  label: string;
  detail: string;
  mark: ProgressMark;
}
export interface FlowNames {
  county: string;
  state: string;
} // display names from the config

export const MARK_TEXT: Record<ProgressMark, string> = {
  done: 'done',
  current: 'in progress',
  pending: 'not started',
  failed: 'failed',
  held: 'on hold',
};

const STATE_REASONS: ReadonlySet<ApplicationReason> = new Set<ApplicationReason>([
  'dmv_no_match',
  'already_registered',
  'registration_year_passed',
]);

function marksFor(
  view: Pick<FlowView, 'status' | 'reason'>,
): [ProgressMark, ProgressMark, ProgressMark, ProgressMark, ProgressMark] {
  switch (view.status) {
    case 'submitted':
      return ['done', 'current', 'pending', 'pending', 'pending'];
    case 'approved':
      return ['done', 'done', 'current', 'pending', 'pending'];
    case 'pending_federal':
      return ['done', 'done', 'done', 'current', 'pending'];
    case 'registered':
      return ['done', 'done', 'done', 'done', 'done'];
    case 'rejected':
      return view.reason !== null && STATE_REASONS.has(view.reason)
        ? ['done', 'done', 'failed', 'pending', 'pending']
        : ['done', 'failed', 'pending', 'pending', 'pending'];
    case 'pending_review':
      return view.reason === 'cross_state_match'
        ? ['done', 'done', 'done', 'held', 'pending']
        : ['done', 'done', 'held', 'pending', 'pending'];
  }
}

export function progressSteps(
  view: Pick<FlowView, 'status' | 'reason'>,
  names: FlowNames,
): ProgressStep[] {
  const [received, registrar, state, federal, registered] = marksFor(view);
  return [
    {
      id: 'received',
      label: 'Application received',
      detail: `${names.county} has your application.`,
      mark: received,
    },
    {
      id: 'registrar',
      label: 'County registrar approval',
      detail:
        'A county registrar checks your ID, as they would in person. In this demo a simulated ' +
        'registrar does it within seconds.',
      mark: registrar,
    },
    {
      id: 'state',
      label: 'State registry and DMV check',
      detail:
        `${names.state} checks every detail against its DMV record, then makes sure you are not ` +
        `already registered in ${names.state}.`,
      mark: state,
    },
    {
      id: 'federal',
      label: 'Federal duplicate check',
      detail:
        'Federal compares a keyed fingerprint of you (never your name) with every other state, to ' +
        'catch a registration in two states.',
      mark: federal,
    },
    {
      id: 'registered',
      label: 'Registered',
      detail: `${names.county} issues your one-time enrollment code.`,
      mark: registered,
    },
  ];
}

export function currentStepText(steps: readonly ProgressStep[]): string {
  const current = steps.find((s) => s.mark === 'current');
  if (current !== undefined) return `${current.label}: in progress`;
  const failed = steps.find((s) => s.mark === 'failed');
  if (failed !== undefined) return `${failed.label}: failed`;
  const held = steps.find((s) => s.mark === 'held');
  if (held !== undefined) return `${held.label}: on hold`;
  return 'All checks passed: you are registered.';
}

// ---- outcome texts ----

export interface OutcomeText {
  title: string;
  paragraphs: string[];
}

export const ALREADY_REGISTERED_TEXT: OutcomeText = {
  title: 'It looks like you are already registered',
  paragraphs: [
    'Sign in with the passkey you created when you registered.',
    'Used a sample identity? Everyone using this demo shares the same samples, so someone ' +
      "(perhaps you, earlier) may have registered this one already. If it isn't yours, register " +
      'again with another sample.',
  ],
};

/** A pasted status code the county does not recognise (review F7). */
export function noMatchText(county: string): OutcomeText {
  return {
    title: 'No application matches this status code',
    paragraphs: [
      `No application in ${county} matches this status code. Check the county you applied in ` +
        'and the code, then press Continue again.',
    ],
  };
}

/** Under "Continue in another tab or browser" (review F6: say what the code gives away). */
export const STATUS_CODE_NOTE =
  'This tab remembers your application until you close it. To continue somewhere else, copy ' +
  'this status code and paste it under Vote, "Continue an application". It reveals ' +
  'no personal details, but anyone who has it can follow this application and collect its ' +
  'enrollment code, so keep it private until your passkey is created.';

/** The code step after the retry schedule is used up (review F4: a way out when a passkey
 *  already exists, since then no code is ever issued again). */
export const CODE_GAVE_UP_TEXT =
  'The simulated registrar issues your code within a few seconds of asking, but none has ' +
  'arrived. Ask again, or enter a code a registrar gave you. No new code is issued once this ' +
  'application has a passkey, or after 3 codes in one day (each allows 5 passphrase tries): ' +
  'then use "Lost your passkey?" to register again with a new passphrase.';

/**
 * What the page does with this tab's resume marker (vs.registerFlow) on entering `next.step` from
 * `prev`: 'navigate_sign_in' (and clear) for already registered; 'clear' when the application has
 * ended without a passkey (lost, unknown pasted code, rejected or held: review F5, so the Vote
 * landing stops offering to continue it); 'save_enrolled' once the passkey exists; else null.
 */
export function markerEffect(
  prev: FlowState['step'],
  next: FlowState,
): 'navigate_sign_in' | 'clear' | 'save_enrolled' | null {
  if (prev === next.step) return null;
  switch (next.step) {
    case 'already_registered':
      return 'navigate_sign_in';
    case 'form':
      return next.notice !== null ? 'clear' : null;
    case 'rejected':
    case 'held':
    case 'year_passed':
      return 'clear';
    case 'renewed':
      return 'save_enrolled'; // the account's passkey already exists: nothing left to resume
    case 'enrolled':
      return prev === 'passkey' ? 'save_enrolled' : null;
    default:
      return null;
  }
}

export const LOST_TEXT: OutcomeText = {
  title: "We can't find this application any more",
  paragraphs: [
    'The demo may have been reset since you applied, which deletes every application. Start a ' +
      'new application.',
  ],
};

const REGISTRAR_TITLES: Partial<Record<ApplicationReason, string>> = {
  identity_not_verified: 'The registrar could not verify your identity',
  not_eligible: 'The registrar found you are not eligible to register',
  duplicate_application: 'The registrar closed this as a duplicate application',
};

/** null for waiting and registered. */
export function outcomeText(
  view: Pick<FlowView, 'status' | 'reason'>,
  names: FlowNames,
): OutcomeText | null {
  if (view.status === 'rejected') {
    if (view.reason === 'already_registered') return ALREADY_REGISTERED_TEXT;
    if (view.reason === 'registration_year_passed') {
      return {
        title: 'This registration year has ended',
        paragraphs: [
          'The demo moved to a new year before this application was decided, so it was not ' +
            'accepted. Register again for the new year: your passkey keeps working if you ' +
            'already have one.',
        ],
      };
    }
    if (view.reason === 'dmv_no_match') {
      return {
        title: "We couldn't match these details with the DMV record",
        paragraphs: [
          `${names.state} compares every detail you entered with its DMV record (simulated), and ` +
            "at least one didn't match, so the application was not accepted.",
          'Use a sample identity exactly as it fills the form, or check for typos, and apply again.',
        ],
      };
    }
    return {
      title:
        (view.reason === null ? undefined : REGISTRAR_TITLES[view.reason]) ??
        'The registrar did not accept this application',
      paragraphs: [
        `A registrar of ${names.county} rejected this application. In this demo anyone can act as ` +
          "a registrar (an election's page, Behind the scenes, Staff roles).",
        'You can apply again.',
      ],
    };
  }
  if (view.status === 'pending_review') {
    const first =
      view.reason === 'same_name_and_dob'
        ? `Another voter registered in ${names.state} has the same name and date of birth, so a ` +
          'person must confirm that you are two different people. Nothing was rejected: the ' +
          'application is on hold.'
        : view.reason === 'cross_state_match'
          ? 'The federal duplicate check found the same person registered in another state, so ' +
            'both registrations are on hold until a person reviews them. Federal compared only a ' +
            'keyed fingerprint, never your name.'
          : 'The registration is on hold until a person reviews it.';
    return {
      title: 'A county registrar must look at this one',
      paragraphs: [
        first,
        'Resolving a held registration is not built in this demo yet, so it stays on hold. You ' +
          'can look at it yourself as a registrar: Behind the scenes, Staff roles, Become a ' +
          `registrar for ${names.county}, then County registrar.`,
        'To finish registering now, start a new application with a Regular voter sample.',
      ],
    };
  }
  return null;
}

export function slowText(kind: 'registrar' | 'checks', names: FlowNames): string {
  if (kind === 'registrar') {
    return (
      'This is taking longer than usual. The simulated registrar normally approves applications ' +
      'within a few seconds of your DMV check-in; it may not be set up yet or may be switched off ' +
      '(see Behind the scenes, Staff roles). You can also approve it yourself there: Become a ' +
      `registrar for ${names.county}, then open County registrar.`
    );
  }
  return (
    `The ${names.state} or federal server is taking a while. These checks are retried ` +
    'automatically; you can keep this tab open or come back to it later.'
  );
}
