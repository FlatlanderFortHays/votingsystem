// web/src/lib/register-flow.ts (site restructure A4): the guided Register to vote flow. Every
// transition of the reducer (and the events it ignores), the polling schedule and its 10-minute
// budget, the progress steps and their marks for every status and reason, and the exact outcome
// texts. The enrollment code only ever lives in the 'passkey' state.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  SIM_MY_CODE_FORMAT,
  SimMyCodeRequestSchema,
  type ApplicationCreated,
  type ApplicationReason,
  type ApplicationStatus,
  type ApplicationStatusView,
  type SimMyCodeResponse,
} from '@vs/shared';
import { ApiError } from '../src/lib/api.js';
import { EnrollmentCodeFormatError, PassphraseNeededError } from '../src/lib/enroll.js';
import {
  ALREADY_REGISTERED_TEXT,
  CODE_GAVE_UP_TEXT,
  CODE_RETRY_DELAYS_MS,
  codeRetryDelayMs,
  currentStepText,
  enrollProblemOf,
  flowReducer,
  initialFlowState,
  LOST_TEXT,
  MARK_TEXT,
  markerEffect,
  myCodeRequest,
  nextCodeDelayMs,
  nextStatusDelayMs,
  noMatchText,
  outcomeOf,
  outcomeText,
  progressSteps,
  SLOW_AFTER_MS,
  slowKind,
  slowText,
  STATUS_CODE_NOTE,
  statusPollDelayMs,
  toFlowView,
  type FlowApp,
  type FlowEvent,
  type FlowNames,
  type FlowState,
  type ProgressMark,
} from '../src/lib/register-flow.js';
import { SimUnavailableError } from '../src/lib/sim.js';

const T0 = 1_000_000;
const AT = '2026-12-01T12:00:00.000Z';
const LATER = '2026-12-01T12:15:00.000Z';
const APP_ID = '0123abcd-0000-4000-8000-000000000000';
const OTHER_ID = '0123abcd-0000-4000-8000-000000000001';
const TOKEN = 'S'.repeat(42) + 'Q';
const CODE = 'ABCD-EFGH-JKMN';
const APP: FlowApp = { countyId: 'pine', applicationId: APP_ID, statusToken: TOKEN };
const NAMES: FlowNames = { county: 'Pine County', state: 'Northland' };

const view = (
  status: ApplicationStatus,
  reason: ApplicationReason | null = null,
  over: Partial<ApplicationStatusView> = {},
): ApplicationStatusView => ({
  applicationId: APP_ID,
  countyId: 'pine',
  status,
  reason,
  submittedAt: AT,
  updatedAt: AT,
  ...over,
});

const created: ApplicationCreated = {
  applicationId: APP_ID,
  countyId: 'pine',
  status: 'submitted',
  statusToken: TOKEN,
  submittedAt: AT,
};

const answer = (over: Partial<SimMyCodeResponse> = {}): SimMyCodeResponse => ({
  format: SIM_MY_CODE_FORMAT,
  countyId: 'pine',
  applicationId: APP_ID,
  status: 'registered',
  enrollmentCode: { code: CODE, expiresAt: LATER },
  ...over,
});

const FORM: FlowState = { step: 'form', notice: null };

function checkingState(over: Partial<Extract<FlowState, { step: 'checking' }>> = {}) {
  return {
    step: 'checking' as const,
    app: APP,
    view: view('submitted'),
    polls: 0,
    statusSinceMs: T0,
    problem: null,
    pausedUntilMs: null,
    ...over,
  };
}

function codeState(over: Partial<Extract<FlowState, { step: 'code' }>> = {}) {
  return {
    step: 'code' as const,
    app: APP,
    view: view('registered'),
    attempts: 0,
    problem: null,
    pausedUntilMs: null,
    gaveUp: false,
    staleCode: null,
    ...over,
  };
}

function passkeyState(over: Partial<Extract<FlowState, { step: 'passkey' }>> = {}) {
  return {
    step: 'passkey' as const,
    app: APP,
    view: view('registered'),
    code: { code: CODE, expiresAt: LATER },
    problem: null,
    ...over,
  };
}

const ALL_STATES: FlowState[] = [
  FORM,
  { step: 'form', notice: 'lost' },
  { step: 'form', notice: 'no_match', retry: APP },
  checkingState(),
  checkingState({ view: null, pasted: true }),
  codeState(),
  passkeyState(),
  { step: 'enrolled', app: APP, boardSeq: 7 },
  { step: 'rejected', app: APP, view: view('rejected', 'dmv_no_match') },
  { step: 'held', app: APP, view: view('pending_review', 'same_name_and_dob') },
  { step: 'already_registered', app: APP },
];

describe('initialFlowState', () => {
  it('starts at the form, resumes enrolled, or checks the status at once', () => {
    assert.deepEqual(initialFlowState(null, T0), { step: 'form', notice: null });
    assert.deepEqual(initialFlowState({ app: APP, enrolled: true }, T0), {
      step: 'enrolled',
      app: APP,
      boardSeq: null,
    });
    assert.deepEqual(initialFlowState({ app: APP, enrolled: false }, T0), {
      step: 'checking',
      app: APP,
      view: null,
      polls: 0,
      statusSinceMs: T0,
      problem: null,
      pausedUntilMs: null,
    });
  });
});

describe('flowReducer: form', () => {
  it('submitted -> checking with the submitted view', () => {
    assert.deepEqual(flowReducer(FORM, { type: 'submitted', created, nowMs: T0 }), {
      step: 'checking',
      app: APP,
      view: {
        applicationId: APP_ID,
        countyId: 'pine',
        status: 'submitted',
        reason: null,
        submittedAt: AT,
        updatedAt: AT,
      },
      polls: 0,
      statusSinceMs: T0,
      problem: null,
      pausedUntilMs: null,
    });
  });

  it('continued -> checking without a view, marked as a pasted code', () => {
    assert.deepEqual(flowReducer(FORM, { type: 'continued', app: APP, nowMs: T0 }), {
      step: 'checking',
      app: APP,
      view: null,
      polls: 0,
      statusSinceMs: T0,
      problem: null,
      pausedUntilMs: null,
      pasted: true,
    });
  });

  it('ignores every other event', () => {
    const others: FlowEvent[] = [
      { type: 'status', view: view('registered'), nowMs: T0 },
      { type: 'status_failed', error: new Error('x'), nowMs: T0 },
      { type: 'code_answer', answer: answer(), nowMs: T0 },
      { type: 'code_failed', error: new Error('x'), nowMs: T0 },
      { type: 'ask_again', nowMs: T0 },
      { type: 'code_typed', code: CODE },
      { type: 'enrolled', boardSeq: 1 },
      { type: 'enroll_failed', error: new Error('x') },
    ];
    for (const e of others) assert.equal(flowReducer(FORM, e), FORM, e.type);
  });
});

describe('flowReducer: checking', () => {
  it('waiting statuses stay in checking, counting polls and the time of the last change', () => {
    const s0 = checkingState();
    const s1 = flowReducer(s0, { type: 'status', view: view('submitted'), nowMs: T0 + 2000 });
    assert.deepEqual(s1, { ...s0, polls: 1 }); // same status: statusSinceMs unchanged
    const s2 = flowReducer(s1, { type: 'status', view: view('approved'), nowMs: T0 + 4000 });
    assert.deepEqual(s2, { ...s0, view: view('approved'), polls: 2, statusSinceMs: T0 + 4000 });
    const s3 = flowReducer(
      { ...s2, problem: 'old', pausedUntilMs: T0 + 9000 },
      { type: 'status', view: view('pending_federal'), nowMs: T0 + 6000 },
    );
    assert.deepEqual(s3, {
      ...s0,
      view: view('pending_federal'),
      polls: 3,
      statusSinceMs: T0 + 6000,
    });
    // From a pasted code (no view yet), the first answer starts the clock.
    const pasted = checkingState({ view: null, statusSinceMs: 0 });
    const p1 = flowReducer(pasted, { type: 'status', view: view('submitted'), nowMs: T0 });
    assert.equal(p1.step === 'checking' && p1.statusSinceMs, T0);
  });

  it('registered -> code; rejected -> rejected or already_registered; review -> held', () => {
    const s = checkingState();
    assert.deepEqual(flowReducer(s, { type: 'status', view: view('registered'), nowMs: T0 }), {
      step: 'code',
      app: APP,
      view: view('registered'),
      attempts: 0,
      problem: null,
      pausedUntilMs: null,
      gaveUp: false,
      staleCode: null,
    });
    assert.deepEqual(
      flowReducer(s, { type: 'status', view: view('rejected', 'already_registered'), nowMs: T0 }),
      { step: 'already_registered', app: APP },
    );
    for (const reason of [
      'dmv_no_match',
      'identity_not_verified',
      'not_eligible',
      'duplicate_application',
      'other',
      null,
    ] as const) {
      const v = view('rejected', reason);
      assert.deepEqual(flowReducer(s, { type: 'status', view: v, nowMs: T0 }), {
        step: 'rejected',
        app: APP,
        view: v,
      });
    }
    for (const reason of ['same_name_and_dob', 'cross_state_match', null] as const) {
      const v = view('pending_review', reason);
      assert.deepEqual(flowReducer(s, { type: 'status', view: v, nowMs: T0 }), {
        step: 'held',
        app: APP,
        view: v,
      });
    }
  });

  it('a pasted code the county does not know says so, not that the demo was reset (F7)', () => {
    const pasted = flowReducer(FORM, { type: 'continued', app: APP, nowMs: T0 });
    for (const status of [404, 401]) {
      assert.deepEqual(
        flowReducer(pasted, {
          type: 'status_failed',
          error: new ApiError(status, 'not_found', 'x'),
          nowMs: T0,
        }),
        { step: 'form', notice: 'no_match', retry: APP },
      );
    }
    // Still unconfirmed after a network error or a 429.
    const retried = flowReducer(pasted, {
      type: 'status_failed',
      error: new ApiError(0, 'network_error', 'x'),
      nowMs: T0,
    });
    assert.equal(retried.step === 'checking' && retried.pasted, true);
    // Once the county answered, a later 404 means the application is gone.
    const confirmed = flowReducer(pasted, { type: 'status', view: view('submitted'), nowMs: T0 });
    assert.equal(confirmed.step === 'checking' && confirmed.pasted, undefined);
    assert.deepEqual(
      flowReducer(confirmed, {
        type: 'status_failed',
        error: new ApiError(404, 'not_found', 'x'),
        nowMs: T0,
      }),
      { step: 'form', notice: 'lost' },
    );
    assert.deepEqual(noMatchText('Pine County'), {
      title: 'No application matches this status code',
      paragraphs: [
        'No application in Pine County matches this status code. Check the county you applied ' +
          'in and the code, then press Continue again.',
      ],
    });
  });

  it('ignores a status for another application or county', () => {
    const s = checkingState();
    for (const v of [
      view('registered', null, { applicationId: OTHER_ID }),
      view('rejected', 'already_registered', { countyId: 'cedar' }),
    ]) {
      assert.equal(flowReducer(s, { type: 'status', view: v, nowMs: T0 }), s);
    }
  });

  it('a 404 or 401 loses the application; a 429 pauses; anything else retries', () => {
    const s = checkingState({ polls: 4 });
    for (const status of [404, 401]) {
      assert.deepEqual(
        flowReducer(s, {
          type: 'status_failed',
          error: new ApiError(status, 'not_found', 'x'),
          nowMs: T0,
        }),
        { step: 'form', notice: 'lost' },
      );
    }
    assert.deepEqual(
      flowReducer(s, {
        type: 'status_failed',
        error: new ApiError(429, 'rate_limited', 'x', 90),
        nowMs: T0,
      }),
      {
        ...s,
        polls: 5,
        pausedUntilMs: T0 + 90_000,
        problem: 'Status checks are limited per address. Checking again in 90 seconds.',
      },
    );
    const noRetryAfter = flowReducer(s, {
      type: 'status_failed',
      error: new ApiError(429, 'rate_limited', 'x', null),
      nowMs: T0,
    });
    assert.equal(noRetryAfter.step === 'checking' && noRetryAfter.pausedUntilMs, T0 + 60_000);
    assert.deepEqual(
      flowReducer(s, {
        type: 'status_failed',
        error: new ApiError(0, 'network_error', 'x'),
        nowMs: T0,
      }),
      {
        ...s,
        polls: 5,
        problem:
          'Could not check the status just now: The server could not be reached. Check that the ' +
          'tier servers are running. Trying again shortly.',
      },
    );
  });

  it('reaches already_registered only from a rejected/already_registered view', () => {
    const statuses: ApplicationStatus[] = [
      'submitted',
      'approved',
      'pending_federal',
      'registered',
      'rejected',
      'pending_review',
    ];
    const reasons: (ApplicationReason | null)[] = [
      null,
      'identity_not_verified',
      'not_eligible',
      'duplicate_application',
      'other',
      'dmv_no_match',
      'already_registered',
      'same_name_and_dob',
      'cross_state_match',
    ];
    for (const st of statuses) {
      for (const r of reasons) {
        const next = flowReducer(checkingState(), {
          type: 'status',
          view: view(st, r),
          nowMs: T0,
        });
        assert.equal(
          next.step === 'already_registered',
          st === 'rejected' && r === 'already_registered',
          `${st}/${r}`,
        );
      }
    }
    // No other step reaches it, whatever the event.
    const events: FlowEvent[] = [
      { type: 'status', view: view('rejected', 'already_registered'), nowMs: T0 },
      {
        type: 'code_answer',
        answer: answer({ status: 'rejected', enrollmentCode: null }),
        nowMs: T0,
      },
    ];
    for (const s of ALL_STATES.filter((x) => x.step !== 'checking')) {
      for (const e of events) {
        const next = flowReducer(s, e);
        assert.ok(next.step !== 'already_registered' || s.step === 'already_registered');
      }
    }
  });
});

describe('flowReducer: code', () => {
  it('a code answer with a code -> passkey; without one -> another attempt', () => {
    const s = codeState();
    assert.deepEqual(flowReducer(s, { type: 'code_answer', answer: answer(), nowMs: T0 }), {
      step: 'passkey',
      app: APP,
      view: view('registered'),
      code: { code: CODE, expiresAt: LATER },
      problem: null,
    });
    const none = answer({ enrollmentCode: null });
    assert.deepEqual(
      flowReducer(codeState({ problem: 'x', pausedUntilMs: 5 }), {
        type: 'code_answer',
        answer: none,
        nowMs: T0,
      }),
      codeState({ attempts: 1 }),
    );
  });

  it('gives up after the schedule is used up (6 retries after the first ask)', () => {
    let s: FlowState = codeState();
    const none = answer({ enrollmentCode: null });
    for (let i = 1; i <= CODE_RETRY_DELAYS_MS.length; i++) {
      s = flowReducer(s, { type: 'code_answer', answer: none, nowMs: T0 });
      assert.equal(s.step === 'code' && s.gaveUp, false, `after ${i}`);
    }
    s = flowReducer(s, { type: 'code_answer', answer: none, nowMs: T0 });
    assert.equal(s.step === 'code' && s.gaveUp, true);
    assert.equal(s.step === 'code' && s.attempts, CODE_RETRY_DELAYS_MS.length + 1);
  });

  it('a status other than registered goes back to checking', () => {
    const s = codeState({ attempts: 3 });
    assert.deepEqual(
      flowReducer(s, {
        type: 'code_answer',
        answer: answer({ status: 'pending_review', enrollmentCode: null }),
        nowMs: T0 + 5,
      }),
      {
        step: 'checking',
        app: APP,
        view: view('registered'),
        polls: 0,
        statusSinceMs: T0 + 5,
        problem: null,
        pausedUntilMs: null,
      },
    );
  });

  it('ignores an answer for another application or county', () => {
    const s = codeState();
    for (const a of [answer({ applicationId: OTHER_ID }), answer({ countyId: 'cedar' })]) {
      assert.equal(flowReducer(s, { type: 'code_answer', answer: a, nowMs: T0 }), s);
    }
  });

  it('maps code failures', () => {
    const s = codeState({ attempts: 2 });
    assert.deepEqual(
      flowReducer(s, {
        type: 'code_failed',
        error: new ApiError(404, 'not_found', 'x'),
        nowMs: T0,
      }),
      { step: 'form', notice: 'lost' },
    );
    assert.deepEqual(
      flowReducer(s, { type: 'code_failed', error: new SimUnavailableError(), nowMs: T0 }),
      {
        ...s,
        gaveUp: true,
        problem:
          'This copy of the site has no simulator, so no code can arrive here. Enter a code a ' +
          'registrar gave you.',
      },
    );
    assert.deepEqual(
      flowReducer(s, {
        type: 'code_failed',
        error: new ApiError(429, 'rate_limited', 'x', 30),
        nowMs: T0,
      }),
      {
        ...s,
        attempts: 3,
        pausedUntilMs: T0 + 30_000,
        problem: 'Too many requests for your code from your address. Asking again in 30 seconds.',
        gaveUp: false,
      },
    );
    assert.deepEqual(
      flowReducer(s, {
        type: 'code_failed',
        error: new ApiError(503, 'tier_unavailable', 'x'),
        nowMs: T0,
      }),
      {
        ...s,
        attempts: 3,
        problem:
          'Could not ask for your code: The county server could not be reached to check your ' +
          'application. Try again in a moment.',
        gaveUp: false,
      },
    );
    const last = codeState({ attempts: CODE_RETRY_DELAYS_MS.length });
    const failedLast = flowReducer(last, {
      type: 'code_failed',
      error: new Error('boom'),
      nowMs: T0,
    });
    assert.equal(failedLast.step === 'code' && failedLast.gaveUp, true);
  });

  it('a typed code -> passkey without an expiry; ask again starts over', () => {
    const s = codeState({ attempts: 7, gaveUp: true, problem: 'p', pausedUntilMs: 9 });
    assert.deepEqual(flowReducer(s, { type: 'code_typed', code: CODE }), {
      step: 'passkey',
      app: APP,
      view: view('registered'),
      code: { code: CODE, expiresAt: null },
      problem: null,
    });
    assert.deepEqual(flowReducer(s, { type: 'ask_again', nowMs: T0 }), codeState());
  });

  it('ignores status and enrollment events', () => {
    const s = codeState();
    for (const e of [
      { type: 'status', view: view('registered'), nowMs: T0 },
      { type: 'enrolled', boardSeq: 3 },
      { type: 'enroll_failed', error: new Error('x') },
      { type: 'submitted', created, nowMs: T0 },
    ] as FlowEvent[]) {
      assert.equal(flowReducer(s, e), s, e.type);
    }
  });
});

describe('flowReducer: passkey and the end states', () => {
  it('enrolled -> enrolled with the board entry', () => {
    assert.deepEqual(flowReducer(passkeyState(), { type: 'enrolled', boardSeq: 12 }), {
      step: 'enrolled',
      app: APP,
      boardSeq: 12,
    });
  });

  it('maps enrollment failures', () => {
    const s = passkeyState();
    assert.deepEqual(
      flowReducer(s, { type: 'enroll_failed', error: new ApiError(400, 'invalid_code', 'x') }),
      { ...s, problem: { kind: 'invalid_code' } },
    );
    const format = new EnrollmentCodeFormatError();
    assert.deepEqual(flowReducer(s, { type: 'enroll_failed', error: format }), {
      ...s,
      problem: { kind: 'other', message: format.message },
    });
    assert.deepEqual(
      flowReducer(s, { type: 'enroll_failed', error: new ApiError(400, 'credential_exists', 'x') }),
      { ...s, problem: { kind: 'other', message: 'This passkey is already registered.' } },
    );
  });

  it('ask again -> a fresh code step that ignores the failed code; a status event is ignored', () => {
    const s = passkeyState({ problem: { kind: 'invalid_code' } });
    assert.deepEqual(
      flowReducer(s, { type: 'ask_again', nowMs: T0 }),
      codeState({ staleCode: CODE }),
    );
    assert.equal(flowReducer(s, { type: 'status', view: view('registered'), nowMs: T0 }), s);
    assert.equal(flowReducer(s, { type: 'code_answer', answer: answer(), nowMs: T0 }), s);
  });

  it('restart goes to the form from every step', () => {
    for (const s of ALL_STATES) {
      assert.deepEqual(flowReducer(s, { type: 'restart' }), { step: 'form', notice: null });
    }
  });

  it('the end states ignore everything but restart', () => {
    const events: FlowEvent[] = [
      { type: 'status', view: view('registered'), nowMs: T0 },
      { type: 'code_answer', answer: answer(), nowMs: T0 },
      { type: 'enrolled', boardSeq: 1 },
      { type: 'ask_again', nowMs: T0 },
      { type: 'code_typed', code: CODE },
      { type: 'submitted', created, nowMs: T0 },
    ];
    for (const s of ALL_STATES.filter((x) =>
      ['enrolled', 'rejected', 'held', 'already_registered'].includes(x.step),
    )) {
      for (const e of events) assert.equal(flowReducer(s, e), s, `${s.step}/${e.type}`);
    }
  });

  it('never puts a code anywhere but passkey.code', () => {
    const events: FlowEvent[] = [
      { type: 'submitted', created, nowMs: T0 },
      { type: 'continued', app: APP, nowMs: T0 },
      { type: 'status', view: view('registered'), nowMs: T0 },
      { type: 'status_failed', error: new Error('x'), nowMs: T0 },
      { type: 'code_answer', answer: answer(), nowMs: T0 },
      { type: 'code_answer', answer: answer({ enrollmentCode: null }), nowMs: T0 },
      { type: 'code_failed', error: new Error('x'), nowMs: T0 },
      { type: 'ask_again', nowMs: T0 },
      { type: 'code_typed', code: CODE },
      { type: 'enrolled', boardSeq: 1 },
      { type: 'enroll_failed', error: new Error('x') },
      { type: 'restart' },
    ];
    // The enrollment passphrase: the code step may also remember the code that just failed
    // (staleCode, memory only) so the same code from the simulator counts as no code.
    for (const s of ALL_STATES) {
      for (const e of events) {
        const next = flowReducer(s, e);
        const {
          code: _code,
          staleCode: _stale,
          ...rest
        } = next as FlowState & { code?: unknown; staleCode?: unknown };
        assert.ok(!JSON.stringify(rest).includes(CODE), `${s.step}/${e.type}`);
        if (next.step !== 'passkey' && next.step !== 'code') {
          assert.ok(!JSON.stringify(next).includes(CODE));
        }
      }
    }
  });
});

describe('markerEffect (the resume marker)', () => {
  it('clears the marker when an application ends without a passkey (F5)', () => {
    const c = checkingState();
    assert.equal(markerEffect('checking', c), null, 'a poll within the same step');
    assert.equal(markerEffect('form', c), null);
    assert.equal(
      markerEffect('checking', { step: 'already_registered', app: APP }),
      'navigate_sign_in',
    );
    assert.equal(markerEffect('checking', { step: 'form', notice: 'lost' }), 'clear');
    assert.equal(
      markerEffect('checking', { step: 'form', notice: 'no_match', retry: APP }),
      'clear',
    );
    assert.equal(markerEffect('checking', { step: 'form', notice: null }), null);
    assert.equal(
      markerEffect('checking', {
        step: 'rejected',
        app: APP,
        view: view('rejected', 'dmv_no_match'),
      }),
      'clear',
    );
    assert.equal(
      markerEffect('checking', {
        step: 'held',
        app: APP,
        view: view('pending_review', 'same_name_and_dob'),
      }),
      'clear',
    );
    // A reload that resumes on an ended application clears it too.
    assert.equal(
      markerEffect('form', { step: 'rejected', app: APP, view: view('rejected', 'not_eligible') }),
      'clear',
    );
    const enrolled: FlowState = { step: 'enrolled', app: APP, boardSeq: 3 };
    assert.equal(markerEffect('passkey', enrolled), 'save_enrolled');
    assert.equal(markerEffect('enrolled', enrolled), null);
    assert.equal(markerEffect('checking', codeState()), null);
    assert.equal(markerEffect('code', passkeyState()), null);
  });
});

describe('outcomeOf', () => {
  it('classifies every status', () => {
    assert.equal(outcomeOf(view('registered')), 'registered');
    assert.equal(outcomeOf(view('rejected', 'already_registered')), 'already_registered');
    assert.equal(outcomeOf(view('rejected', 'dmv_no_match')), 'rejected');
    assert.equal(outcomeOf(view('rejected', null)), 'rejected');
    assert.equal(outcomeOf(view('pending_review', 'same_name_and_dob')), 'held');
    for (const s of ['submitted', 'approved', 'pending_federal'] as const) {
      assert.equal(outcomeOf(view(s)), 'waiting');
    }
  });
});

describe('timing', () => {
  it('slows status polls down as an application waits', () => {
    const expected: [number, number][] = [
      [0, 2000],
      [3, 2000],
      [4, 3000],
      [5, 3000],
      [6, 5000],
      [7, 5000],
      [8, 10_000],
      [17, 10_000],
      [18, 60_000],
      [500, 60_000],
    ];
    for (const [polls, ms] of expected) assert.equal(statusPollDelayMs(polls), ms, String(polls));
  });

  it('waits out a 429 pause', () => {
    const s = checkingState({ polls: 2 });
    assert.equal(nextStatusDelayMs(s, T0), 2000);
    assert.equal(nextStatusDelayMs({ ...s, pausedUntilMs: T0 + 90_000 }, T0), 90_000);
    assert.equal(nextStatusDelayMs({ ...s, pausedUntilMs: T0 + 500 }, T0), 2000);
  });

  it('asks for the code at once, then on 6 delays, then gives up', () => {
    assert.deepEqual([...CODE_RETRY_DELAYS_MS], [2000, 3000, 5000, 10_000, 15_000, 30_000]);
    for (let i = 1; i <= 6; i++) assert.equal(codeRetryDelayMs(i), CODE_RETRY_DELAYS_MS[i - 1]);
    assert.equal(codeRetryDelayMs(7), null);
    assert.equal(codeRetryDelayMs(0), null);
    assert.equal(nextCodeDelayMs(codeState(), T0), 0);
    assert.equal(nextCodeDelayMs(codeState({ attempts: 2 }), T0), 3000);
    assert.equal(
      nextCodeDelayMs(codeState({ attempts: 1, pausedUntilMs: T0 + 30_000 }), T0),
      30_000,
    );
    assert.equal(nextCodeDelayMs(codeState({ attempts: 7, gaveUp: true }), T0), null);
  });

  it('says it is slow after 45 s in the same status', () => {
    assert.equal(SLOW_AFTER_MS, 45_000);
    const sub = checkingState();
    assert.equal(slowKind(sub, T0 + 44_900), null);
    assert.equal(slowKind(sub, T0 + 45_000), 'registrar');
    for (const st of ['approved', 'pending_federal'] as const) {
      const s = checkingState({ view: view(st) });
      assert.equal(slowKind(s, T0 + 44_900), null);
      assert.equal(slowKind(s, T0 + 45_000), 'checks');
    }
    assert.equal(slowKind(checkingState({ view: null }), T0 + 100_000), null);
    assert.equal(slowKind(codeState(), T0 + 100_000), null);
  });

  it('spends at most 26 status checks in the first 10 minutes of a stuck application', () => {
    // The hosted demo allows 30 county status checks per 10 minutes per address (DESIGN 6).
    let state: FlowState = flowReducer(FORM, { type: 'submitted', created, nowMs: 0 });
    let t = 0; // the first poll is at once
    let polls = 0;
    while (t <= 600_000) {
      polls++;
      state = flowReducer(state, { type: 'status', view: view('submitted'), nowMs: t });
      assert.equal(state.step, 'checking');
      if (state.step !== 'checking') break;
      t += nextStatusDelayMs(state, t);
    }
    assert.ok(polls <= 26, `${polls} polls`);
    assert.ok(polls >= 20, `${polls} polls`); // still checking regularly
  });
});

describe('progress steps', () => {
  const marks = (status: ApplicationStatus, reason: ApplicationReason | null = null) =>
    progressSteps({ status, reason }, NAMES).map((s) => s.mark);
  const D: ProgressMark = 'done';
  const C: ProgressMark = 'current';
  const P: ProgressMark = 'pending';
  const F: ProgressMark = 'failed';
  const H: ProgressMark = 'held';

  it('marks every status and reason', () => {
    assert.deepEqual(marks('submitted'), [D, C, P, P, P]);
    assert.deepEqual(marks('approved'), [D, D, C, P, P]);
    assert.deepEqual(marks('pending_federal'), [D, D, D, C, P]);
    assert.deepEqual(marks('registered'), [D, D, D, D, D]);
    assert.deepEqual(marks('rejected', 'dmv_no_match'), [D, D, F, P, P]);
    assert.deepEqual(marks('rejected', 'already_registered'), [D, D, F, P, P]);
    for (const r of [
      'identity_not_verified',
      'not_eligible',
      'duplicate_application',
      'other',
      null,
    ] as const) {
      assert.deepEqual(marks('rejected', r), [D, F, P, P, P], String(r));
    }
    assert.deepEqual(marks('pending_review', 'same_name_and_dob'), [D, D, H, P, P]);
    assert.deepEqual(marks('pending_review', null), [D, D, H, P, P]);
    assert.deepEqual(marks('pending_review', 'cross_state_match'), [D, D, D, H, P]);
  });

  it('names each check with the county and state', () => {
    const steps = progressSteps({ status: 'submitted', reason: null }, NAMES);
    assert.deepEqual(
      steps.map((s) => [s.id, s.label]),
      [
        ['received', 'Application received'],
        ['registrar', 'County registrar approval'],
        ['state', 'State registry and DMV check'],
        ['federal', 'Federal duplicate check'],
        ['registered', 'Registered'],
      ],
    );
    assert.equal(steps[0]?.detail, 'Pine County has your application.');
    assert.equal(
      steps[2]?.detail,
      'Northland checks every detail against its DMV record, then makes sure you are not ' +
        'already registered in Northland.',
    );
    assert.equal(steps[4]?.detail, 'Pine County issues your one-time enrollment code.');
    assert.match(steps[3]?.detail ?? '', /never your name/);
  });

  it('says where the application is', () => {
    const text = (status: ApplicationStatus, reason: ApplicationReason | null = null) =>
      currentStepText(progressSteps({ status, reason }, NAMES));
    assert.equal(text('submitted'), 'County registrar approval: in progress');
    assert.equal(text('pending_federal'), 'Federal duplicate check: in progress');
    assert.equal(text('rejected', 'dmv_no_match'), 'State registry and DMV check: failed');
    assert.equal(text('rejected', 'other'), 'County registrar approval: failed');
    assert.equal(text('pending_review', 'cross_state_match'), 'Federal duplicate check: on hold');
    assert.equal(text('registered'), 'All checks passed: you are registered.');
    assert.deepEqual(MARK_TEXT, {
      done: 'done',
      current: 'in progress',
      pending: 'not started',
      failed: 'failed',
      held: 'on hold',
    });
  });
});

describe('outcome texts', () => {
  it('says exactly "It looks like you are already registered" and nothing more', () => {
    assert.deepEqual(ALREADY_REGISTERED_TEXT, {
      title: 'It looks like you are already registered',
      paragraphs: [
        'Sign in with the passkey you created when you registered.',
        'Used a sample identity? Everyone using this demo shares the same samples, so someone ' +
          "(perhaps you, earlier) may have registered this one already. If it isn't yours, " +
          'register again with another sample.',
      ],
    });
    assert.equal(
      outcomeText({ status: 'rejected', reason: 'already_registered' }, NAMES),
      ALREADY_REGISTERED_TEXT,
    );
  });

  it('says what the status code gives away (F6) and offers sign-in when no code comes (F4)', () => {
    assert.match(STATUS_CODE_NOTE, /reveals no personal details/);
    assert.match(
      STATUS_CODE_NOTE,
      /anyone who has it can follow this application and collect its enrollment code, so keep it private until your passkey is created\.$/,
    );
    assert.match(CODE_GAVE_UP_TEXT, /No new code is issued once this application has a passkey,/);
    // review PP-3: the simulated registrar's daily limit, and the way out.
    assert.match(
      CODE_GAVE_UP_TEXT,
      /after 3 codes in one day \(each allows 5 passphrase tries\): then use "Lost your passkey\?" to register again with a new passphrase\.$/,
    );
  });

  it('names the code that just failed in the my-code request (review PP-1)', () => {
    const app = { countyId: 'pine', applicationId: APP_ID, statusToken: TOKEN };
    assert.deepEqual(myCodeRequest(app, null), app);
    assert.deepEqual(myCodeRequest(app, 'k7m2-qx9p-h3n8-0001'), {
      ...app,
      failedCode: 'K7M2-QX9P-H3N8-0001',
    });
    assert.deepEqual(myCodeRequest(app, 'K7M2-QX9P-H3N8'), {
      ...app,
      failedCode: 'K7M2-QX9P-H3N8',
    });
    assert.deepEqual(myCodeRequest(app, 'not a code'), app);
    // The request schema the simulator parses accepts it.
    assert.ok(SimMyCodeRequestSchema.safeParse(myCodeRequest(app, 'K7M2-QX9P-H3N8-0001')).success);
  });

  it('has the lost-application text', () => {
    assert.deepEqual(LOST_TEXT, {
      title: "We can't find this application any more",
      paragraphs: [
        'The demo may have been reset since you applied, which deletes every application. Start ' +
          'a new application.',
      ],
    });
  });

  it('titles every rejection and hold', () => {
    const title = (status: ApplicationStatus, reason: ApplicationReason | null) =>
      outcomeText({ status, reason }, NAMES)?.title;
    assert.equal(
      title('rejected', 'dmv_no_match'),
      "We couldn't match these details with the DMV record",
    );
    assert.equal(
      title('rejected', 'identity_not_verified'),
      'The registrar could not verify your identity',
    );
    assert.equal(
      title('rejected', 'not_eligible'),
      'The registrar found you are not eligible to register',
    );
    assert.equal(
      title('rejected', 'duplicate_application'),
      'The registrar closed this as a duplicate application',
    );
    assert.equal(title('rejected', 'other'), 'The registrar did not accept this application');
    assert.equal(title('rejected', null), 'The registrar did not accept this application');
    for (const r of ['same_name_and_dob', 'cross_state_match', null] as const) {
      assert.equal(title('pending_review', r), 'A county registrar must look at this one');
    }
    for (const s of ['submitted', 'approved', 'pending_federal', 'registered'] as const) {
      assert.equal(outcomeText({ status: s, reason: null }, NAMES), null);
    }
  });

  it('explains each outcome with the county and state names', () => {
    const dmv = outcomeText({ status: 'rejected', reason: 'dmv_no_match' }, NAMES);
    assert.deepEqual(dmv?.paragraphs, [
      'Northland compares every detail you entered with its DMV record (simulated), and at ' +
        "least one didn't match, so the application was not accepted.",
      'Use a sample identity exactly as it fills the form, or check for typos, and apply again.',
    ]);
    const reg = outcomeText({ status: 'rejected', reason: 'not_eligible' }, NAMES);
    assert.deepEqual(reg?.paragraphs, [
      'A registrar of Pine County rejected this application. In this demo anyone can act as a ' +
        "registrar (an election's page, Behind the scenes, Staff roles).",
      'You can apply again.',
    ]);
    const held = outcomeText({ status: 'pending_review', reason: 'same_name_and_dob' }, NAMES);
    assert.equal(held?.paragraphs.length, 3);
    assert.match(held?.paragraphs[0] ?? '', /^Another voter registered in Northland/);
    assert.match(held?.paragraphs[1] ?? '', /Become a registrar for Pine County, then County/);
    assert.equal(
      held?.paragraphs[2],
      'To finish registering now, start a new application with a Regular voter sample.',
    );
    const cross = outcomeText({ status: 'pending_review', reason: 'cross_state_match' }, NAMES);
    assert.match(cross?.paragraphs[0] ?? '', /keyed fingerprint, never your name\.$/);
    const unknown = outcomeText({ status: 'pending_review', reason: null }, NAMES);
    assert.equal(unknown?.paragraphs[0], 'The registration is on hold until a person reviews it.');
  });

  it('has the slow texts', () => {
    assert.match(slowText('registrar', NAMES), /^This is taking longer than usual\./);
    assert.match(slowText('registrar', NAMES), /Become a registrar for Pine County, then open/);
    assert.equal(
      slowText('checks', NAMES),
      'The Northland or federal server is taking a while. These checks are retried ' +
        'automatically; you can keep this tab open or come back to it later.',
    );
  });
});

// ---- Phase 5a: the per-year registration view ----

describe('the registration view (Phase 5a)', () => {
  const regView = (over: Record<string, unknown> = {}) => ({
    format: 'vs-application-registration/v1' as const,
    applicationId: APP_ID,
    countyId: 'pine',
    registrationYear: 2027,
    status: 'registered' as const,
    reason: null,
    account: 'renewal' as const,
    passkeyEnrolled: true,
    submittedAt: AT,
    updatedAt: LATER,
    ...over,
  });
  const checking = (): FlowState =>
    flowReducer(initialFlowState(null, T0), { type: 'submitted', created, nowMs: T0 });

  it('keeps the year and the account kind, without the format field', () => {
    const v = toFlowView(regView());
    assert.deepEqual(v, {
      applicationId: APP_ID,
      countyId: 'pine',
      status: 'registered',
      reason: null,
      submittedAt: AT,
      updatedAt: LATER,
      registrationYear: 2027,
      account: 'renewal',
      passkeyEnrolled: true,
    });
  });

  it('a renewal that kept a passkey is "renewed": no code step', () => {
    assert.equal(outcomeOf(toFlowView(regView())), 'renewed');
    const next = flowReducer(checking(), {
      type: 'status',
      view: toFlowView(regView()),
      nowMs: T0 + 1,
    });
    assert.equal(next.step, 'renewed');
    assert.equal(markerEffect('checking', next), 'save_enrolled');
  });

  it('a new account, or a renewal without a passkey, goes to the code step', () => {
    for (const over of [
      { account: 'new', passkeyEnrolled: false },
      { account: 'renewal', passkeyEnrolled: false },
    ]) {
      const v = toFlowView(regView(over));
      assert.equal(outcomeOf(v), 'registered');
      assert.equal(
        flowReducer(checking(), { type: 'status', view: v, nowMs: T0 + 1 }).step,
        'code',
      );
    }
    // The plain status view (no account) still works as before.
    assert.equal(outcomeOf(view('registered')), 'registered');
  });

  it('a registration year that passed stops the flow with its own step and text', () => {
    const v = toFlowView(
      regView({
        status: 'rejected',
        reason: 'registration_year_passed',
        account: null,
        passkeyEnrolled: null,
      }),
    );
    assert.equal(outcomeOf(v), 'year_passed');
    const next = flowReducer(checking(), { type: 'status', view: v, nowMs: T0 + 1 });
    assert.equal(next.step, 'year_passed');
    assert.equal(markerEffect('checking', next), 'clear');
    assert.equal(outcomeText(v, NAMES)?.title, 'This registration year has ended');
    // The state answered it: the state step is the one marked failed.
    assert.deepEqual(
      progressSteps(v, NAMES).map((p) => p.mark),
      ['done', 'done', 'failed', 'pending', 'pending'],
    );
  });
});

describe('the enrollment passphrase in the flow', () => {
  const LONG = 'ABCD-EFGH-JKMN-PQRS';

  it('a wrong passphrase is its own problem (the field says it; the code stays)', () => {
    const s = passkeyState({ code: { code: LONG, expiresAt: LATER } });
    const mismatch = new ApiError(400, 'passphrase_mismatch', 'That passphrase does not match');
    assert.deepEqual(flowReducer(s, { type: 'enroll_failed', error: mismatch }), {
      ...s,
      problem: { kind: 'passphrase_mismatch' },
    });
    assert.deepEqual(enrollProblemOf(mismatch), { kind: 'passphrase_mismatch' });
    assert.deepEqual(enrollProblemOf(new ApiError(400, 'invalid_code', 'x')), {
      kind: 'invalid_code',
    });
    assert.deepEqual(enrollProblemOf(new ApiError(400, 'passphrase_challenge_invalid', 'x')), {
      kind: 'other',
      message: "The county's one-time challenge expired or was already used. Please try again.",
    });
    assert.deepEqual(enrollProblemOf(new PassphraseNeededError()), {
      kind: 'other',
      message: 'Type your passphrase.',
    });
  });

  it('"Get a new code" after a cancelled code ignores that same code from the simulator', () => {
    const failed = flowReducer(passkeyState({ code: { code: LONG, expiresAt: LATER } }), {
      type: 'enroll_failed',
      error: new ApiError(400, 'invalid_code', 'x'),
    });
    const asking = flowReducer(failed, { type: 'ask_again', nowMs: T0 });
    assert.deepEqual(asking, codeState({ staleCode: LONG }));
    // The simulated registrar has not replaced it yet: the same code is "no code yet".
    const same = answer({ enrollmentCode: { code: LONG, expiresAt: LATER } });
    const s1 = flowReducer(asking, { type: 'code_answer', answer: same, nowMs: T0 + 2000 });
    assert.deepEqual(s1, codeState({ staleCode: LONG, attempts: 1 }));
    // Asking again keeps remembering it.
    const s2 = flowReducer(s1, { type: 'ask_again', nowMs: T0 + 3000 });
    assert.deepEqual(s2, codeState({ staleCode: LONG }));
    // A new code moves on to the passkey, and the stale one is forgotten.
    const NEW = 'WXYZ-0123-4567-89AB';
    const s3 = flowReducer(s2, {
      type: 'code_answer',
      answer: answer({ enrollmentCode: { code: NEW, expiresAt: LATER } }),
      nowMs: T0 + 4000,
    });
    assert.deepEqual(s3, {
      step: 'passkey',
      app: APP,
      view: view('registered'),
      code: { code: NEW, expiresAt: LATER },
      problem: null,
    });
    assert.ok(!JSON.stringify(s3).includes(LONG));
  });

  it('a 16-character code typed by hand goes to the passkey step', () => {
    const s = codeState({ gaveUp: true });
    assert.deepEqual(flowReducer(s, { type: 'code_typed', code: LONG }), {
      step: 'passkey',
      app: APP,
      view: view('registered'),
      code: { code: LONG, expiresAt: null },
      problem: null,
    });
  });
});
