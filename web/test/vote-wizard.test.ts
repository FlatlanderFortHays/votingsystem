// web/src/lib/vote-wizard.ts (Phase 5a, spec 9.3): the voting wizard's reducer. Every transition:
// the opening state (signed-in skip, the already-registered notice, a resume, Start), register and
// "already registered", details -> DMV check-in -> the live checks (with the check-in recorded, or
// failed as a note only), the outcomes (registered with a code, renewed with the passkey kept,
// already registered, year passed, rejected, held), a 503 year_not_current retried on the schedule,
// a 409 registration_year_passed back to Start, "Lost your passkey?" with each recovery outcome and
// error, sign-in, the elections step with per-year eligibility and the link's election, the ballot
// and its receipt; the step bar's marks; the resume-marker side effects; and that no state holds a
// code outside the two passkey steps.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  PASSPHRASE_KDF,
  SIM_CHECK_IN_FORMAT,
  SIM_RECOVERY_FORMAT,
  VOTER_REGISTRATIONS_FORMAT,
  type ApplicationCreated,
  type IdentityInput,
  type PassphraseKey,
  type SimCheckInResponse,
  type SimRecoveryResponse,
  type VoterRegistrationsView,
} from '@vs/shared';
import { ApiError } from '../src/lib/api.js';
import type { FlowView } from '../src/lib/register-flow.js';
import { SimUnavailableError } from '../src/lib/sim.js';
import {
  APPLY_RETRY_DELAYS_MS,
  barIndex,
  barSummary,
  CHECK_IN_TEXT,
  initialWizardState,
  noRegistrationText,
  offersSampleIdentities,
  pickTargetElection,
  RECOVER_DETAILS_NOTE,
  renewedText,
  wizardBar,
  wizardMarkerEffect,
  wizardReducer,
  yearPassedText,
  type VoteWizardState,
  type WizardEvent,
  type WizardInit,
} from '../src/lib/vote-wizard.js';
import type { OpenElection } from '../src/lib/voter.js';

const AT = '2027-01-02T12:00:00.000Z';
const NOW = Date.parse(AT);
const TOKEN = 'T'.repeat(42) + 'Q';
const CODE = 'ABCD-EFGH-JKMN';
const APP_ID = randomUUID();

const IDENTITY: IdentityInput = {
  givenName: 'Test',
  familyName: 'Person',
  dateOfBirth: '1980-01-02',
  addressLine1: '1 Main St',
  city: 'Pine Falls',
  postalCode: '12345',
  licenceNumber: 'AU01000000',
  ssn4: '1234',
};

const init = (over: Partial<WizardInit> = {}): WizardInit => ({
  county: 'pine',
  year: 2027,
  election: null,
  notice: false,
  signedIn: null,
  resume: null,
  nowMs: NOW,
  ...over,
});

const created = (): ApplicationCreated => ({
  applicationId: APP_ID,
  countyId: 'pine',
  status: 'submitted',
  statusToken: TOKEN,
  submittedAt: AT,
});

const view = (over: Partial<FlowView> = {}): FlowView => ({
  applicationId: APP_ID,
  countyId: 'pine',
  status: 'submitted',
  reason: null,
  submittedAt: AT,
  updatedAt: AT,
  registrationYear: 2027,
  account: null,
  passkeyEnrolled: null,
  ...over,
});

function run(state: VoteWizardState, ...events: WizardEvent[]): VoteWizardState {
  return events.reduce(wizardReducer, state);
}

const start = () => initialWizardState(init());

/** Start -> register -> details -> check-in pressed. */
function atCheckIn(mode: 'register' | 'recover' = 'register'): VoteWizardState {
  const s =
    mode === 'register'
      ? run(start(), { type: 'register' })
      : run(start(), { type: 'already_registered' }, { type: 'lost_passkey' });
  return run(s, { type: 'details_done', identity: IDENTITY });
}

/** ... -> created -> the live checks. */
function atChecks(): VoteWizardState {
  return run(
    atCheckIn(),
    { type: 'check_in_started' },
    { type: 'created', created: created(), nowMs: NOW },
  );
}

const status = (v: FlowView): WizardEvent => ({
  type: 'flow',
  event: { type: 'status', view: v, nowMs: NOW + 1000 },
});

const registrations = (
  rows: { year: number; status: 'registered' | 'pending_federal' | 'rejected' }[],
): VoterRegistrationsView => ({
  format: VOTER_REGISTRATIONS_FORMAT,
  countyId: 'pine',
  currentYear: 2027,
  registrations: rows.map((r) => ({
    applicationId: randomUUID(),
    registrationYear: r.year,
    status: r.status,
    reason: r.status === 'rejected' ? 'registration_year_passed' : null,
    statewideId: null,
  })),
});

const openElection = (electionId: string, year: number): OpenElection => ({
  electionId,
  title: 'An election',
  year,
  opensAt: AT,
  closesAt: AT,
  manifestHash: 'h'.repeat(43),
  recordCount: 3,
  headline: null,
  county: { tierId: 'pine', name: 'Pine', status: 'match', state: 'OPEN' },
});

describe('where the wizard opens', () => {
  it('opens at Start by default', () => {
    const s = start();
    assert.equal(s.step, 'start');
    assert.equal(s.county, 'pine');
    assert.equal(s.year, 2027);
  });

  it('skips to the elections when this tab has a voter session (and takes its county)', () => {
    const s = initialWizardState(init({ signedIn: 'cedar', election: 'sim-1', notice: true }));
    assert.equal(s.step, 'elections');
    assert.equal(s.county, 'cedar');
    assert.equal(s.target, 'sim-1');
  });

  it('opens sign-in with the already-registered notice', () => {
    const s = initialWizardState(init({ notice: true }));
    assert.deepEqual(s.step === 'sign_in' && s.notice, 'already_registered');
  });

  it('resumes an application this tab follows, but not one that already has its passkey', () => {
    const app = { countyId: 'cedar', applicationId: APP_ID, statusToken: TOKEN };
    const s = initialWizardState(init({ resume: { app, enrolled: false } }));
    assert.equal(s.step, 'checks');
    assert.equal(s.county, 'cedar');
    assert.ok(s.step === 'checks' && s.flow.step === 'checking' && s.checkIn === 'unknown');
    assert.equal(initialWizardState(init({ resume: { app, enrolled: true } })).step, 'start');
  });
});

describe('Start, details and the DMV check-in', () => {
  it('goes Start -> details (register) -> check-in, holding the identity only there', () => {
    const d = run(start(), { type: 'register' });
    assert.deepEqual(d.step === 'details' && [d.mode, d.problem], ['register', null]);
    const c = run(d, { type: 'details_done', identity: IDENTITY });
    assert.ok(c.step === 'check_in');
    assert.deepEqual(c.identity, IDENTITY);
    // Once the application exists, the identity is gone from the state.
    const after = run(c, { type: 'created', created: created(), nowMs: NOW });
    assert.ok(!JSON.stringify(after).includes(IDENTITY.licenceNumber));
  });

  it('"I\'m already registered" goes to sign-in; county changes are kept', () => {
    const s = run(
      start(),
      { type: 'county_changed', county: 'cedar' },
      { type: 'already_registered' },
    );
    assert.deepEqual([s.step, s.county], ['sign_in', 'cedar']);
  });

  it('goes back step by step', () => {
    assert.equal(run(start(), { type: 'register' }, { type: 'back' }).step, 'start');
    const back = run(atCheckIn(), { type: 'back' });
    assert.deepEqual(back.step === 'details' && back.mode, 'register');
    assert.equal(run(start(), { type: 'already_registered' }, { type: 'back' }).step, 'start');
  });

  it('a pasted status code follows that application', () => {
    const app = { countyId: 'cedar', applicationId: APP_ID, statusToken: TOKEN };
    const s = run(start(), { type: 'continued', app, nowMs: NOW });
    assert.ok(s.step === 'checks' && s.flow.step === 'checking' && s.flow.pasted === true);
    // Not recognised by the county: back to Start, with the code ready to fix.
    const gone = run(s, {
      type: 'flow',
      event: { type: 'status_failed', error: new ApiError(404, 'not_found', 'x'), nowMs: NOW },
    });
    assert.ok(gone.step === 'start' && gone.notice === 'no_match');
    assert.deepEqual(gone.step === 'start' && gone.retry, app);
  });

  it('creates the application, then records the check-in or notes its failure', () => {
    const c = run(atCheckIn(), { type: 'check_in_started' });
    assert.ok(c.step === 'check_in' && c.busy);
    const checks = run(c, { type: 'created', created: created(), nowMs: NOW });
    assert.ok(checks.step === 'checks' && checks.checkIn === 'pending');
    assert.ok(checks.step === 'checks' && checks.flow.step === 'checking');
    const answer: SimCheckInResponse = {
      format: SIM_CHECK_IN_FORMAT,
      countyId: 'pine',
      applicationId: APP_ID,
      status: 'submitted',
      checkedIn: true,
    };
    const recorded = run(checks, { type: 'check_in_answer', answer });
    assert.ok(recorded.step === 'checks' && recorded.checkIn === 'recorded');
    const moved = run(checks, {
      type: 'check_in_answer',
      answer: { ...answer, status: 'approved', checkedIn: false },
    });
    assert.ok(moved.step === 'checks' && moved.checkIn === 'not_needed');
    // A failed check-in is a note, not a stop: the checks go on.
    const failed = run(checks, {
      type: 'check_in_failed',
      error: new ApiError(503, 'tier_unavailable', 'x'),
    });
    assert.ok(failed.step === 'checks' && failed.checkIn === 'failed');
    assert.match(CHECK_IN_TEXT.failed ?? '', /within about 20 seconds anyway/);
    const none = run(checks, { type: 'check_in_failed', error: new SimUnavailableError() });
    assert.ok(none.step === 'checks' && none.checkIn === 'no_simulator');
    const limited = run(checks, {
      type: 'check_in_failed',
      error: new ApiError(429, 'rate_limited', 'x', 30),
    });
    assert.ok(limited.step === 'checks' && limited.checkIn === 'failed');
  });

  it('retries a 503 year_not_current after 2, 3 and 5 seconds, then shows the error', () => {
    const err = new ApiError(503, 'year_not_current', 'x');
    assert.deepEqual([...APPLY_RETRY_DELAYS_MS], [2000, 3000, 5000]);
    let s = run(atCheckIn(), { type: 'check_in_started' });
    for (const delay of APPLY_RETRY_DELAYS_MS) {
      s = run(s, { type: 'apply_failed', error: err });
      assert.ok(s.step === 'check_in');
      assert.equal(s.retryDelayMs, delay);
      assert.equal(s.busy, false);
      assert.match(s.problem ?? '', /has not reached 2027 yet/);
      s = run(s, { type: 'check_in_started' });
      assert.ok(s.step === 'check_in' && s.retryDelayMs === null);
    }
    s = run(s, { type: 'apply_failed', error: err });
    assert.ok(s.step === 'check_in');
    assert.equal(s.retryDelayMs, null);
    assert.match(s.problem ?? '', /has not reached the new year yet/);
  });

  it('a 409 registration_year_passed goes back to Start to read the new year', () => {
    const s = run(
      atCheckIn(),
      { type: 'check_in_started' },
      {
        type: 'apply_failed',
        error: new ApiError(409, 'registration_year_passed', 'x'),
      },
    );
    assert.ok(s.step === 'start' && s.notice === 'year_moved');
    const y = run(s, { type: 'year_known', year: 2028 });
    assert.equal(y.year, 2028);
  });

  it('other apply errors stay on the check-in with the text', () => {
    const s = run(
      atCheckIn(),
      { type: 'check_in_started' },
      {
        type: 'apply_failed',
        error: new ApiError(409, 'application_limit', 'x'),
      },
    );
    assert.ok(s.step === 'check_in' && !s.busy && s.retryDelayMs === null);
    assert.match(s.step === 'check_in' ? (s.problem ?? '') : '', /most applications/);
  });
});

describe('the registration outcomes', () => {
  it('a new account: registered -> the code step -> passkey -> enrolled -> sign in', () => {
    const reg = run(
      atChecks(),
      status(view({ status: 'registered', account: 'new', passkeyEnrolled: false })),
    );
    assert.ok(reg.step === 'checks' && reg.flow.step === 'code');
    const withCode = run(reg, {
      type: 'flow',
      event: {
        type: 'code_answer',
        nowMs: NOW,
        answer: {
          format: 'vs-sim-my-code/v1',
          countyId: 'pine',
          applicationId: APP_ID,
          status: 'registered',
          enrollmentCode: { code: CODE, expiresAt: AT },
        },
      },
    });
    assert.ok(withCode.step === 'checks' && withCode.flow.step === 'passkey');
    const enrolled = run(withCode, { type: 'flow', event: { type: 'enrolled', boardSeq: 7 } });
    assert.ok(enrolled.step === 'checks' && enrolled.flow.step === 'enrolled');
    const signIn = run(enrolled, { type: 'go_sign_in' });
    assert.deepEqual(signIn.step === 'sign_in' && signIn.notice, 'enrolled');
  });

  it('a renewal whose account still has a passkey: renewed, no code, sign in', () => {
    const s = run(
      atChecks(),
      status(view({ status: 'registered', account: 'renewal', passkeyEnrolled: true })),
    );
    assert.deepEqual(s.step === 'renewed' && s.registrationYear, 2027);
    assert.equal(
      renewedText(2027, 'Pine County'),
      'Your registration for 2027 renewed your account at Pine County. Sign in with the passkey ' +
        'you already have.',
    );
    const signIn = run(s, { type: 'go_sign_in' });
    assert.deepEqual(signIn.step === 'sign_in' && signIn.notice, 'renewed');
  });

  it('a renewal of an account without a passkey still gets a code', () => {
    const s = run(
      atChecks(),
      status(view({ status: 'registered', account: 'renewal', passkeyEnrolled: false })),
    );
    assert.ok(s.step === 'checks' && s.flow.step === 'code');
  });

  it('already registered for this year -> its own step -> sign in with the notice', () => {
    const s = run(atChecks(), status(view({ status: 'rejected', reason: 'already_registered' })));
    assert.equal(s.step, 'already_registered');
    const signIn = run(s, { type: 'go_sign_in' });
    assert.deepEqual(signIn.step === 'sign_in' && signIn.notice, 'already_registered');
  });

  it('the year passed before the application was decided -> register for the new year', () => {
    const v = view({
      status: 'rejected',
      reason: 'registration_year_passed',
      registrationYear: 2026,
    });
    const s = run(atChecks(), status(v));
    assert.equal(s.step, 'year_passed');
    assert.equal(
      yearPassedText(v, 2027),
      'This application was for 2026; the demo is now in 2027.',
    );
    const again = run(s, { type: 'register' });
    assert.deepEqual(again.step === 'details' && again.mode, 'register');
  });

  it('year_passed never says "for Y; the demo is now in Y" (review flows F2)', () => {
    // This tab still believed 2026 when the 2026 application was rejected for its year: the
    // wizard moves on to at least 2027 at once (the page also reads the year again).
    const tab2026 = run(atChecks(), { type: 'year_known', year: 2026 });
    assert.equal(tab2026.year, 2026);
    const v = view({
      status: 'rejected',
      reason: 'registration_year_passed',
      registrationYear: 2026,
    });
    const s = run(tab2026, status(v));
    assert.ok(s.step === 'year_passed');
    assert.equal(s.year, 2027);
    assert.equal(
      yearPassedText(s.view, s.year),
      'This application was for 2026; the demo is now in 2027.',
    );
    const again = run(s, { type: 'register' });
    assert.ok(again.step === 'details' && again.year === 2027);
    // A tab that already knows a later year keeps it.
    const ahead = run(run(atChecks(), { type: 'year_known', year: 2028 }), status(v));
    assert.equal(ahead.year, 2028);
    // year_known with the same year changes nothing (no new state object).
    assert.equal(run(s, { type: 'year_known', year: 2027 }), s);
  });

  it('rejected and held stop with their view; a new application starts over', () => {
    const rejected = run(atChecks(), status(view({ status: 'rejected', reason: 'dmv_no_match' })));
    assert.equal(rejected.step, 'rejected');
    const held = run(
      atChecks(),
      status(view({ status: 'pending_review', reason: 'same_name_and_dob' })),
    );
    assert.equal(held.step, 'held');
    assert.equal(run(held, { type: 'register' }).step, 'details');
  });

  it('an application that is gone (a demo reset) goes back to Start, saying so', () => {
    const s = run(atChecks(), {
      type: 'flow',
      event: { type: 'status_failed', error: new ApiError(404, 'not_found', 'x'), nowMs: NOW },
    });
    assert.ok(s.step === 'start' && s.notice === 'lost');
  });
});

describe('Lost your passkey?', () => {
  const answer = (over: Partial<SimRecoveryResponse> = {}): SimRecoveryResponse => ({
    format: SIM_RECOVERY_FORMAT,
    countyId: 'pine',
    applicationId: APP_ID,
    outcome: 'recovered',
    enrollmentCode: { code: CODE, expiresAt: AT },
    ...over,
  });

  it('sign-in -> details (recover) -> check-in -> the recovery code -> new passkey -> sign in', () => {
    const d = run(start(), { type: 'already_registered' }, { type: 'lost_passkey' });
    assert.deepEqual(d.step === 'details' && d.mode, 'recover');
    const c = run(d, { type: 'details_done', identity: IDENTITY }, { type: 'check_in_started' });
    const p = run(c, { type: 'recovery_answer', answer: answer() });
    assert.ok(p.step === 'recovery_passkey');
    assert.deepEqual(p.step === 'recovery_passkey' && p.code, { code: CODE, expiresAt: AT });
    assert.ok(!JSON.stringify(p).includes(TOKEN)); // the recovery application's token is never kept
    const bad = run(p, {
      type: 'recovery_enroll_failed',
      error: new ApiError(400, 'invalid_code', 'x'),
    });
    assert.deepEqual(bad.step === 'recovery_passkey' && bad.problem, { kind: 'invalid_code' });
    const done = run(p, { type: 'recovery_enrolled', boardSeq: 9 });
    assert.deepEqual(done.step === 'sign_in' && done.notice, 'recovered');
  });

  it('code_issued gives an enrollment code; revoked_held gives none', () => {
    const c = atCheckIn('recover');
    const issued = run(c, {
      type: 'recovery_answer',
      answer: answer({ outcome: 'code_issued' }),
    });
    assert.ok(
      issued.step === 'recovery_passkey' &&
        issued.outcome === 'code_issued' &&
        issued.code !== null,
    );
    const held = run(c, {
      type: 'recovery_answer',
      answer: answer({ outcome: 'revoked_held', enrollmentCode: null }),
    });
    assert.ok(held.step === 'recovery_passkey' && held.code === null);
    assert.equal(run(held, { type: 'back' }).step, 'sign_in');
  });

  it('no matching registration goes back to the details with the reason', () => {
    const s = run(atCheckIn('recover'), {
      type: 'recovery_failed',
      error: new ApiError(409, 'no_registration', 'x'),
    });
    assert.deepEqual(s.step === 'details' && [s.mode, s.problem], ['recover', 'no_registration']);
    assert.equal(
      noRegistrationText(2027, 'Pine County'),
      'No registration for 2027 at Pine County matches these details. Check them, or register ' +
        'for 2027 first.',
    );
  });

  it('other recovery errors stay on the check-in with their text', () => {
    for (const code of [
      'held_for_review',
      'registration_year_passed',
      'not_ready',
      'tier_unavailable',
      'not_submitted',
    ]) {
      const s = run(
        atCheckIn('recover'),
        { type: 'check_in_started' },
        {
          type: 'recovery_failed',
          error: new ApiError(409, code, 'server text'),
        },
      );
      assert.ok(s.step === 'check_in' && !s.busy, code);
      assert.ok(
        s.step === 'check_in' && s.problem !== null && !s.problem.includes('server text'),
        code,
      );
    }
    const limited = run(atCheckIn('recover'), {
      type: 'recovery_failed',
      error: new ApiError(429, 'rate_limited', 'x', 60),
    });
    assert.match(limited.step === 'check_in' ? (limited.problem ?? '') : '', /Too many attempts/);
  });

  it('without a simulator: ask a county registrar', () => {
    const s = run(atCheckIn('recover'), {
      type: 'recovery_failed',
      error: new SimUnavailableError(),
    });
    assert.ok(s.step === 'check_in' && s.noSimulator);
    assert.match(s.step === 'check_in' ? (s.problem ?? '') : '', /Ask a county registrar/);
  });

  it('a recovery never creates the register-mode checks', () => {
    const s = run(atCheckIn('recover'), { type: 'created', created: created(), nowMs: NOW });
    assert.equal(s.step, 'check_in');
  });
});

describe('sign-in, the elections and the ballot', () => {
  const signedIn = () =>
    run(start(), { type: 'already_registered' }, { type: 'signed_in', county: 'pine' });

  it('signs in to the elections step; a sign-out or lost session goes back', () => {
    const s = signedIn();
    assert.ok(s.step === 'elections' && s.registrations === null);
    const out = run(s, { type: 'signed_out' });
    assert.deepEqual(out.step === 'sign_in' && out.notice, 'session_ended');
    // A signed_out outside the signed-in steps changes nothing.
    assert.equal(run(start(), { type: 'signed_out' }).step, 'start');
  });

  it('keeps only the registrations of its own county', () => {
    const s = signedIn();
    const regs = registrations([{ year: 2027, status: 'registered' }]);
    const loaded = run(s, { type: 'registrations', view: regs });
    assert.deepEqual(loaded.step === 'elections' && loaded.registrations, regs);
    const other = run(s, { type: 'registrations', view: { ...regs, countyId: 'cedar' } });
    assert.ok(other.step === 'elections' && other.registrations === null);
    const failed = run(s, {
      type: 'registrations_failed',
      error: new ApiError(0, 'network_error', 'x'),
    });
    assert.ok(failed.step === 'elections' && failed.problem !== null);
  });

  it('chooses an election, finishes the ballot (Receipt) and goes back', () => {
    const b = run(signedIn(), { type: 'election_chosen', electionId: 'sim-1' });
    assert.deepEqual(b.step === 'ballot' && [b.electionId, b.finished], ['sim-1', false]);
    assert.equal(barIndex(b), 6);
    const r = run(b, { type: 'ballot_finished' });
    assert.equal(barIndex(r), 7);
    assert.equal(barSummary(r), 'Step 8 of 8: Receipt');
    assert.equal(run(r, { type: 'back' }).step, 'elections');
    assert.deepEqual(run(r, { type: 'signed_out' }).step, 'sign_in');
  });

  it('"Register for <Y>" from an election of a later year raises the year', () => {
    const s = run({ ...signedIn(), year: 2026 }, { type: 'register', year: 2027 });
    assert.deepEqual(s.step === 'details' && [s.mode, s.year], ['register', 2027]);
    const same = run({ ...signedIn(), year: 2028 }, { type: 'register', year: 2027 });
    assert.equal(same.year, 2028);
  });

  it("picks the link's election only when it is open and this voter is registered for its year", () => {
    const open = [openElection('sim-26', 2026), openElection('sim-27', 2027)];
    const regs = registrations([
      { year: 2027, status: 'registered' },
      { year: 2026, status: 'rejected' },
    ]);
    assert.equal(pickTargetElection('sim-27', open, regs), 'sim-27');
    assert.equal(pickTargetElection('sim-26', open, regs), null); // not registered for 2026
    assert.equal(pickTargetElection('sim-99', open, regs), null); // not open
    assert.equal(pickTargetElection(null, open, regs), null);
    assert.equal(pickTargetElection('sim-27', open, null), null); // registrations not loaded
    const chosen = run(signedIn(), { type: 'election_chosen', electionId: 'sim-27' });
    assert.equal(chosen.target, null); // used once
  });
});

describe('the step bar', () => {
  it('names the eight steps in order', () => {
    assert.deepEqual(
      wizardBar(start()).map((b) => b.label),
      [
        'Start',
        'Your details',
        'DMV check-in',
        'Registration',
        'Sign in',
        'Choose election',
        'Ballot',
        'Receipt',
      ],
    );
  });

  it('marks done, current and pending (glyph and word, never colour alone)', () => {
    const marks = (s: VoteWizardState) => wizardBar(s).map((b) => b.mark);
    assert.deepEqual(marks(start()), ['current', ...Array(7).fill('pending')]);
    assert.deepEqual(marks(atCheckIn()), ['done', 'done', 'current', ...Array(5).fill('pending')]);
    assert.deepEqual(marks(atChecks()).slice(0, 4), ['done', 'done', 'done', 'current']);
    const failed = run(atChecks(), status(view({ status: 'rejected', reason: 'dmv_no_match' })));
    assert.equal(marks(failed)[3], 'failed');
    const held = run(
      atChecks(),
      status(view({ status: 'pending_review', reason: 'cross_state_match' })),
    );
    assert.equal(marks(held)[3], 'held');
    const passed = run(
      atChecks(),
      status(view({ status: 'rejected', reason: 'registration_year_passed' })),
    );
    assert.equal(marks(passed)[3], 'failed');
    // A signed-in voter skips ahead: the earlier steps count as done.
    const elections = initialWizardState(init({ signedIn: 'pine' }));
    assert.deepEqual(marks(elections), [...Array(5).fill('done'), 'current', 'pending', 'pending']);
    assert.equal(barSummary(atCheckIn()), 'Step 3 of 8: DMV check-in');
  });

  it('describes the recovery path in the Registration step', () => {
    const bar = wizardBar(atCheckIn('recover'));
    assert.match(bar[3]?.detail ?? '', /recovery code/);
    assert.match(wizardBar(atCheckIn())[3]?.detail ?? '', /DMV and federal duplicate checks/);
  });
});

describe('passkey recovery never offers the shared sample identities (review flows F1)', () => {
  it('the details step offers samples to register, never to recover', () => {
    assert.equal(offersSampleIdentities('register'), true);
    assert.equal(offersSampleIdentities('recover'), false);
    assert.match(RECOVER_DETAILS_NOTE, /exact details you registered with/);
    assert.match(RECOVER_DETAILS_NOTE, /take over their account/);
  });
});

describe('the resume marker side effects', () => {
  it('clears the marker when a followed application ends without a new passkey', () => {
    const checks = atChecks();
    for (const v of [
      view({ status: 'rejected', reason: 'already_registered' }),
      view({ status: 'rejected', reason: 'dmv_no_match' }),
      view({ status: 'pending_review', reason: 'same_name_and_dob' }),
      view({ status: 'rejected', reason: 'registration_year_passed' }),
    ]) {
      assert.equal(wizardMarkerEffect(checks, run(checks, status(v))), 'clear', v.reason ?? '');
    }
    assert.equal(wizardMarkerEffect(checks, run(checks, { type: 'restart' })), 'clear');
  });

  it('marks it done once the passkey exists (created, or kept by a renewal)', () => {
    const checks = atChecks();
    const renewed = run(
      checks,
      status(view({ status: 'registered', account: 'renewal', passkeyEnrolled: true })),
    );
    assert.equal(wizardMarkerEffect(checks, renewed), 'save_enrolled');
    const passkey = run(
      checks,
      status(view({ status: 'registered', account: 'new', passkeyEnrolled: false })),
      { type: 'flow', event: { type: 'code_typed', code: CODE } },
    );
    const enrolled = run(passkey, { type: 'flow', event: { type: 'enrolled', boardSeq: 1 } });
    assert.equal(wizardMarkerEffect(passkey, enrolled), 'save_enrolled');
    // A new poll answer within the same step, or anything outside the checks: nothing.
    assert.equal(
      wizardMarkerEffect(checks, run(checks, status(view({ status: 'approved' })))),
      null,
    );
    assert.equal(wizardMarkerEffect(start(), run(start(), { type: 'register' })), null);
  });
});

describe('no state holds a code outside the passkey steps', () => {
  it('walks every path and finds the code only in the two passkey steps', () => {
    const seen: VoteWizardState[] = [];
    const walk = (s: VoteWizardState, ...events: WizardEvent[]) => {
      let cur = s;
      seen.push(cur);
      for (const e of events) {
        cur = wizardReducer(cur, e);
        seen.push(cur);
      }
      return cur;
    };
    const codeAnswer: WizardEvent = {
      type: 'flow',
      event: {
        type: 'code_answer',
        nowMs: NOW,
        answer: {
          format: 'vs-sim-my-code/v1',
          countyId: 'pine',
          applicationId: APP_ID,
          status: 'registered',
          enrollmentCode: { code: CODE, expiresAt: AT },
        },
      },
    };
    walk(
      atChecks(),
      status(view({ status: 'registered', account: 'new', passkeyEnrolled: false })),
      codeAnswer,
      { type: 'flow', event: { type: 'enrolled', boardSeq: 1 } },
      { type: 'go_sign_in' },
      { type: 'signed_in', county: 'pine' },
      { type: 'election_chosen', electionId: 'sim-1' },
      { type: 'ballot_finished' },
    );
    walk(
      atCheckIn('recover'),
      {
        type: 'recovery_answer',
        answer: {
          format: SIM_RECOVERY_FORMAT,
          countyId: 'pine',
          applicationId: APP_ID,
          outcome: 'recovered',
          enrollmentCode: { code: CODE, expiresAt: AT },
        },
      },
      { type: 'recovery_enrolled', boardSeq: 2 },
      { type: 'signed_in', county: 'pine' },
    );
    for (const s of seen) {
      const holds = JSON.stringify(s).includes(CODE);
      const passkeyStep =
        (s.step === 'checks' && s.flow.step === 'passkey') || s.step === 'recovery_passkey';
      assert.equal(holds, passkeyStep, `${s.step}${s.step === 'checks' ? `/${s.flow.step}` : ''}`);
    }
  });
});

describe('the enrollment passphrase in the wizard', () => {
  const KEY: PassphraseKey = {
    publicKey: 'YQpfbGYWs9824yqBB0zd3EQSP4S23YFdpnhYDtiQ1iQ',
    kdf: { ...PASSPHRASE_KDF, salt: 'AAECAwQFBgcICQoLDA0ODw' },
  };
  const LONG = 'ABCD-EFGH-JKMN-PQRS';

  it('details_done carries the key (public data only) into the check-in, next to the identity', () => {
    const d = run(start(), { type: 'register' });
    const c = run(d, { type: 'details_done', identity: IDENTITY, passphraseKey: KEY });
    assert.ok(c.step === 'check_in');
    assert.deepEqual(c.step === 'check_in' && c.passphraseKey, KEY);
    // Without one (an older caller): null, so the application is filed without a key.
    const legacy = run(d, { type: 'details_done', identity: IDENTITY });
    assert.equal(legacy.step === 'check_in' && legacy.passphraseKey, null);
    // The check-in's retry and busy transitions keep the key.
    const busy = run(c, { type: 'check_in_started' });
    assert.deepEqual(busy.step === 'check_in' && busy.passphraseKey, KEY);
    // Once the application exists, the wizard drops the key with the identity.
    const after = run(busy, { type: 'created', created: created(), nowMs: NOW });
    assert.ok(!JSON.stringify(after).includes(KEY.publicKey));
    assert.ok(!JSON.stringify(after).includes(KEY.kdf.salt));
  });

  it('no wizard state has a field for the passphrase itself', () => {
    const c = run(
      start(),
      { type: 'register' },
      {
        type: 'details_done',
        identity: IDENTITY,
        passphraseKey: KEY,
      },
    );
    const keys = JSON.stringify(c);
    assert.ok(!/passphrase"\s*:/i.test(keys.replace(/passphraseKey/g, '')), keys);
  });

  it('recover mode: the fresh application carries the new key; a long recovery code is held', () => {
    const d = run(start(), { type: 'already_registered' }, { type: 'lost_passkey' });
    assert.ok(d.step === 'details' && d.mode === 'recover');
    const c = run(d, { type: 'details_done', identity: IDENTITY, passphraseKey: KEY });
    assert.deepEqual(c.step === 'check_in' && [c.mode, c.passphraseKey], ['recover', KEY]);
    const p = run(
      c,
      { type: 'check_in_started' },
      {
        type: 'recovery_answer',
        answer: {
          format: SIM_RECOVERY_FORMAT,
          countyId: 'pine',
          applicationId: APP_ID,
          outcome: 'recovered',
          enrollmentCode: { code: LONG, expiresAt: AT },
        },
      },
    );
    assert.deepEqual(p.step === 'recovery_passkey' && p.code, { code: LONG, expiresAt: AT });
    assert.ok(!JSON.stringify(p).includes(KEY.publicKey));
    const wrong = run(p, {
      type: 'recovery_enroll_failed',
      error: new ApiError(400, 'passphrase_mismatch', 'That passphrase does not match this code'),
    });
    assert.deepEqual(wrong.step === 'recovery_passkey' && wrong.problem, {
      kind: 'passphrase_mismatch',
    });
  });

  it('describes a refused key and an out-of-date page', () => {
    const c = run(atCheckIn(), { type: 'check_in_started' });
    for (const [code, text] of [
      [
        'invalid_passphrase_key',
        'The county could not use the passphrase key this page made. Reload the page and try again.',
      ],
      [
        'long_code_not_accepted',
        'This page is out of date for this registration. Reload the page and try again.',
      ],
    ] as const) {
      const s = run(c, { type: 'apply_failed', error: new ApiError(400, code, 'x') });
      assert.equal(s.step === 'check_in' && s.problem, text);
    }
  });
});
