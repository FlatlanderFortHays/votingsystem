// Vote (Phase 5a, DESIGN 15): the voting wizard, one guided flow with a visible step bar.
//   Start -> Your details -> DMV check-in (simulated) -> Registration -> Sign in -> Choose election
//   -> Ballot -> Receipt and Check my vote.
// The state machine is lib/vote-wizard.ts (registration: lib/register-flow.ts; the ballot:
// lib/ballot-flow.ts in BallotFlow). This page performs the requests and the storage side effects:
// - storage: only the existing keys. A register-mode application's status handle (vs.applications)
//   and the resume marker (vs.registerFlow), and the per-county voter session. The identity, every
//   enrollment or recovery code, a recovery application's status token, the voter's choice and the
//   ballot randomness are never stored;
// - every security step is named as it happens: the year from federal's signed record checked in
//   this browser, the DMV check-in, the county / state DMV / federal checks, the passkey, the
//   verified open elections, and the ballot's own checklist.
// Server text, election names and team names are rendered as text only.
// The enrollment passphrase (DESIGN 5, 15): "Your details" (register, and "Lost your passkey?")
// asks for a passphrase, turns it into a key in a Web Worker and hands the wizard only the key's
// public half for the application; the passphrase is cleared at once and never stored or sent.
import { useEffect, useMemo, useReducer, useRef, useState, type RefObject } from 'react';
import {
  ElectionIdSchema,
  type IdentityInput,
  type PasskeyView,
  type VoterRegistrationsView,
} from '@vs/shared';
import { useApp } from '../app-context.js';
import { ApplicationForm } from '../components/ApplicationForm.js';
import { PassphraseFields } from '../components/PassphraseFields.js';
import { ProgressSteps } from '../components/ProgressSteps.js';
import {
  CheckingStep,
  CodePasskeyForm,
  CodeStep,
  ContinueApplication,
  PasskeyStep,
} from '../components/RegisterSteps.js';
import {
  Alert,
  AsyncButton,
  CountySelect,
  ErrorAlert,
  NotDeployedNotice,
  PageTitle,
  formatTime,
  useFocusOnChange,
  useTierDeployed,
} from '../components.js';
import { demoYearText, type DemoYearView } from '../lib/demo-year.js';
import { describeError, isSessionEnded, reasonText, STATUS_LABELS } from '../lib/messages.js';
import {
  PASSPHRASE_CHECK_IN_NOTE,
  PASSPHRASE_KEY_FAILED,
  PASSPHRASE_RECOVERY_CODE_HINT,
  passphraseFieldErrors,
  type PassphraseFieldErrors,
} from '../lib/passphrase.js';
import { makePassphraseKeyOffThread } from '../lib/passphrase-runner.js';
import { fixedDelay } from '../lib/polling.js';
import {
  ALREADY_REGISTERED_TEXT,
  LOST_TEXT,
  outcomeText,
  progressSteps,
  type FlowApp,
  type FlowEvent,
  type FlowNames,
  type FlowState,
} from '../lib/register-flow.js';
import {
  checkVotePath,
  electionStatusPath,
  hasAlreadyRegisteredNotice,
  PAGE_PATHS,
  registrarPath,
  voterEnrollPath,
} from '../lib/routes.js';
import { createSimClient, SimUnavailableError } from '../lib/sim.js';
import {
  clearRegisterFlow,
  loadSession,
  resumeApplication,
  saveApplication,
  saveRegisterFlow,
} from '../lib/storage.js';
import { countyChoices, countyName, stateNameOfCounty } from '../lib/tiers.js';
import {
  barSummary,
  CHECK_IN_TEXT,
  initialWizardState,
  noRegistrationText,
  offersSampleIdentities,
  pickTargetElection,
  RECOVER_DETAILS_NOTE,
  RECOVERY_TEXT,
  renewedText,
  wizardBar,
  wizardMarkerEffect,
  wizardReducer,
  yearPassedText,
  type VoteWizardState,
  type WizardEvent,
} from '../lib/vote-wizard.js';
import {
  countyLine,
  eligibilityFor,
  ineligibleText,
  loadOpenElections,
  OPEN_ELECTIONS_POLL_MS,
  VOTE_BUTTON_LABEL,
  VOTE_NOTE,
  type OpenElectionsResult,
} from '../lib/voter.js';
import { createPasskey, passkeysSupported } from '../lib/webauthn.js';
import { Link, useLocation } from '../router.js';
import { useDemoYear } from '../use-demo-year.js';
import { usePolling } from '../use-polling.js';
import { useSession } from '../use-session.js';
import { BallotFlow } from './BallotPage.js';

type StateOf<S extends VoteWizardState['step']> = Extract<VoteWizardState, { step: S }>;
type Dispatch = (event: WizardEvent) => void;

/** The query this page understands: anything else is ignored (never used as a link target). */
function useWizardInit(): Parameters<typeof initialWizardState>[0] {
  const { cfg, store } = useApp();
  const { search } = useLocation();
  // Read once, when the wizard opens.
  const [init] = useState(() => {
    const choices = countyChoices(cfg);
    const countyParam = search.get('county');
    const county = choices.find((c) => c.id === countyParam)?.id ?? choices[0]?.id ?? '';
    const electionParam = search.get('election');
    const election =
      electionParam !== null && ElectionIdSchema.safeParse(electionParam).success
        ? electionParam
        : null;
    const now = new Date();
    const withSession = choices
      .map((c) => c.id)
      .filter((id) => loadSession(store, id, 'voter', now) !== null);
    const signedIn =
      countyParam !== null && withSession.includes(county)
        ? county
        : withSession.length === 1
          ? (withSession[0] ?? null)
          : null;
    return {
      county,
      year: null,
      election,
      notice: hasAlreadyRegisteredNotice(search),
      signedIn,
      resume: resumeApplication(store),
      nowMs: Date.now(),
    };
  });
  return init;
}

export function VoteWizardPage() {
  const { cfg, api, store } = useApp();
  const init = useWizardInit();
  const [state, rawDispatch] = useReducer(wizardReducer, init, initialWizardState);
  const dispatch: Dispatch = rawDispatch;
  const focusKey = state.step === 'checks' ? `checks-${state.flow.step}` : state.step;
  const headingRef = useFocusOnChange<HTMLHeadingElement>(focusKey);
  const names: FlowNames = {
    county: countyName(cfg, state.county),
    state: stateNameOfCounty(cfg, state.county),
  };

  // The year this browser registers for: federal's signed records, checked here. Read on mount,
  // every 30 s while the page is visible (a tab left open across Start next year or January 1st
  // picks up the new year), and at once whenever a county answered that the year has moved on.
  const [yearNonce, setYearNonce] = useState(0);
  const yearView = useDemoYear(yearNonce);
  // Federal answered at least once (claimed is null only for the calendar fallback).
  const yearFromFederal = yearView !== null && yearView.claimed !== null;
  useEffect(() => {
    if (yearView !== null) dispatch({ type: 'year_known', year: yearView.year });
  }, [yearView]);

  // Storage side effects between two states (the resume marker; see wizardMarkerEffect).
  const prev = useRef<VoteWizardState>(state);
  useEffect(() => {
    const before = prev.current;
    prev.current = state;
    if (before === state) return;
    if (
      (state.step === 'start' && state.notice === 'year_moved' && before.step !== 'start') ||
      (state.step === 'year_passed' && before.step !== 'year_passed')
    ) {
      setYearNonce((n) => n + 1);
    }
    const effect = wizardMarkerEffect(before, state);
    if (effect === 'clear') clearRegisterFlow(store);
    if (effect === 'save_enrolled' && before.step === 'checks') {
      const app = flowApp(state.step === 'checks' ? state.flow : before.flow);
      if (app !== null)
        saveRegisterFlow(store, { applicationId: app.applicationId, enrolled: true });
    }
  }, [state, store]);

  const deployed = useTierDeployed(state.county);
  const bar = wizardBar(state);

  return (
    <>
      <PageTitle>Vote</PageTitle>
      <div className="wizard-bar">
        <ProgressSteps steps={bar} ariaLabel="Voting steps" compact />
        <p className="hint wizard-bar-summary" aria-live="polite">
          {barSummary(state)}
        </p>
      </div>
      {!deployed ? (
        <>
          <NotDeployedNotice />
          <p>
            <Link to={checkVotePath()}>Check my vote</Link>
          </p>
        </>
      ) : (
        <StepBody
          state={state}
          dispatch={dispatch}
          headingRef={headingRef}
          names={names}
          yearView={yearView}
          registrationYear={yearFromFederal ? (state.year ?? undefined) : undefined}
        />
      )}
    </>
  );
}

function flowApp(flow: FlowState): FlowApp | null {
  return 'app' in flow ? flow.app : null;
}

interface BodyProps {
  state: VoteWizardState;
  dispatch: Dispatch;
  headingRef: RefObject<HTMLHeadingElement | null>;
  names: FlowNames;
  yearView: DemoYearView | null;
  /** Sent with an application only when federal's year was read (else the county decides). */
  registrationYear: number | undefined;
}

function StepBody(p: BodyProps) {
  const { state } = p;
  switch (state.step) {
    case 'start':
      return <StartStep {...p} state={state} />;
    case 'details':
      return <DetailsStep {...p} state={state} />;
    case 'check_in':
      return <CheckInStep {...p} state={state} />;
    case 'checks':
      return <ChecksStep {...p} state={state} />;
    case 'already_registered':
      return (
        <section className="panel" aria-labelledby="wizard-step">
          <h2 id="wizard-step" ref={p.headingRef} tabIndex={-1}>
            You are already registered for {state.year ?? 'this year'}
          </h2>
          {ALREADY_REGISTERED_TEXT.paragraphs.map((t) => (
            <p key={t}>{t}</p>
          ))}
          <div className="actions">
            <button type="button" onClick={() => p.dispatch({ type: 'go_sign_in' })}>
              Sign in
            </button>
            <button
              type="button"
              className="button-secondary"
              onClick={() => p.dispatch({ type: 'restart' })}
            >
              Register with another sample
            </button>
          </div>
        </section>
      );
    case 'renewed':
      return (
        <section className="panel" aria-labelledby="wizard-step">
          <h2 id="wizard-step" ref={p.headingRef} tabIndex={-1}>
            Registration renewed
          </h2>
          <Alert tone="success">
            <p>{renewedText(state.registrationYear, p.names.county)}</p>
          </Alert>
          <p className="hint">
            The county recognised your driver licence from an earlier year and linked this year's
            registration to the same voter account, so no new code was needed. The state gave you a
            new statewide voter id for this year, and federal's duplicate check used a fingerprint
            that includes the year, so it cannot link your registrations across years.
          </p>
          <div className="actions">
            <button type="button" onClick={() => p.dispatch({ type: 'go_sign_in' })}>
              Sign in
            </button>
          </div>
        </section>
      );
    case 'rejected':
    case 'held': {
      const text = outcomeText(state.view, p.names);
      return (
        <section className="panel" aria-labelledby="wizard-step">
          <h2 id="wizard-step" ref={p.headingRef} tabIndex={-1}>
            {text?.title ?? 'The application stopped'}
          </h2>
          {text?.paragraphs.map((t) => (
            <p key={t}>{t}</p>
          ))}
          <ProgressSteps steps={progressSteps(state.view, p.names)} />
          <div className="actions">
            <button type="button" onClick={() => p.dispatch({ type: 'register' })}>
              Start a new application
            </button>
            {state.step === 'held' && <Link to={PAGE_PATHS['manage-dev']}>Open Staff roles</Link>}
          </div>
        </section>
      );
    }
    case 'year_passed':
      return (
        <section className="panel" aria-labelledby="wizard-step">
          <h2 id="wizard-step" ref={p.headingRef} tabIndex={-1}>
            This registration year has ended
          </h2>
          <p>{yearPassedText(state.view, state.year)}</p>
          <p className="hint">
            Registration expires every January 1st (midnight, US Central time), or when someone
            presses Start next year on the Simulated elections page. Your passkey keeps working:
            registering again renews your account.
          </p>
          <div className="actions">
            <button type="button" onClick={() => p.dispatch({ type: 'register' })}>
              Register for {state.year ?? 'this year'}
            </button>
          </div>
        </section>
      );
    case 'recovery_passkey':
      return <RecoveryStep {...p} state={state} />;
    case 'sign_in':
      return <SignInStep {...p} state={state} />;
    case 'elections':
      return <ElectionsStep {...p} state={state} />;
    case 'ballot':
      return (
        <>
          <h2 id="wizard-step" ref={p.headingRef} tabIndex={-1}>
            {state.finished ? 'Your receipt' : 'Your ballot'}
          </h2>
          <BallotFlow
            countyId={state.county}
            electionId={state.electionId}
            onStep={(step) => {
              if (step === 'finished') p.dispatch({ type: 'ballot_finished' });
            }}
            onBack={() => p.dispatch({ type: 'back' })}
            onSignIn={() => p.dispatch({ type: 'signed_out' })}
          />
          <div className="actions">
            <button
              type="button"
              className="button-secondary"
              onClick={() => p.dispatch({ type: 'back' })}
            >
              Back to your elections
            </button>
            <Link to={checkVotePath(state.county)}>Check my vote</Link>
          </div>
        </>
      );
  }
}

// ---- Start ----

function StartStep({
  state,
  dispatch,
  headingRef,
  yearView,
}: BodyProps & { state: StateOf<'start'> }) {
  const { target } = useApp();
  const publicDemo = target.mode === 'production' && target.apiOrigin !== null;
  const year = state.year;
  return (
    <>
      {state.notice === 'lost' && (
        <Alert tone="info" title={LOST_TEXT.title}>
          {LOST_TEXT.paragraphs.map((t) => (
            <p key={t}>{t}</p>
          ))}
        </Alert>
      )}
      {state.notice === 'year_moved' && (
        <Alert tone="info" title="The demo moved to a new year">
          <p>
            Your county answered that the year you were registering for has ended. Register for{' '}
            {year ?? 'the new year'}.
          </p>
        </Alert>
      )}
      <section className="panel" aria-labelledby="wizard-step">
        <h2 id="wizard-step" ref={headingRef} tabIndex={-1}>
          Register or sign in
        </h2>
        <p>
          Voting here works like a mail-in ballot, only digital: register with your county for the
          year, create a passkey, then vote in any open election of that year from this browser.
          Registration expires every January 1st.
        </p>
        <p className="hint" role="status">
          {yearView === null
            ? "Reading the demo year from federal's signed records…"
            : demoYearText(yearView)}
        </p>
        <CountySelect
          value={state.county}
          onChange={(county) => dispatch({ type: 'county_changed', county })}
          label="Your county"
        />
        <div className="actions">
          <button
            type="button"
            onClick={() => dispatch({ type: 'register' })}
            disabled={year === null}
          >
            Register to vote for {year ?? '…'}
          </button>
          <button
            type="button"
            className="button-secondary"
            onClick={() => dispatch({ type: 'already_registered' })}
          >
            I'm already registered
          </button>
        </div>
        {publicDemo && (
          <p className="hint">
            Public demo: anyone can become a registrar here and read applications. Use a sample
            identity; never enter real personal details.
          </p>
        )}
      </section>
      <ContinueApplication
        key={state.notice === 'no_match' ? 'retry' : 'new'}
        countyId={state.county}
        retry={state.notice === 'no_match' ? state.retry : null}
        onContinued={(app) => dispatch({ type: 'continued', app, nowMs: Date.now() })}
      />
      <p>
        Already voted? <Link to={checkVotePath()}>Check my vote</Link> with your receipt or tracking
        code: no sign-in needed.
      </p>
    </>
  );
}

// ---- Your details ----

function DetailsStep({
  state,
  dispatch,
  headingRef,
  names,
}: BodyProps & { state: StateOf<'details'> }) {
  const recover = state.mode === 'recover';
  const year = state.year ?? 'this year';
  // The passphrase: React state only while typed; cleared once its key is made.
  const [pass, setPass] = useState({ passphrase: '', confirm: '' });
  const [passErrors, setPassErrors] = useState<PassphraseFieldErrors>({
    passphrase: null,
    confirm: null,
  });
  const [progress, setProgress] = useState<number | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const passRef = useRef<HTMLInputElement>(null);

  const checkPassphrase = (
    names: { givenName: string; familyName: string },
    focus: boolean,
  ): boolean => {
    const errs = passphraseFieldErrors(pass.passphrase, pass.confirm, names);
    setPassErrors(errs);
    setFailure(null);
    if (focus && errs.passphrase !== null) passRef.current?.focus();
    return errs.passphrase === null && errs.confirm === null;
  };

  const makeKey = async (identity: IdentityInput): Promise<boolean> => {
    setFailure(null);
    setProgress(0);
    try {
      const passphraseKey = await makePassphraseKeyOffThread(pass.passphrase, setProgress);
      setPass({ passphrase: '', confirm: '' });
      dispatch({ type: 'details_done', identity, passphraseKey });
      return true;
    } catch {
      setFailure(PASSPHRASE_KEY_FAILED); // everything typed is kept
      return false;
    } finally {
      setProgress(null);
    }
  };

  return (
    <>
      {recover ? (
        <Alert tone="info" title="Lost your passkey?">
          <p>
            Enter the details you registered with for {year}. At the next step the simulated
            registrar re-checks them against your registration at {names.county} and gives you a
            recovery code; every passkey you had stops working, and you create a new one.
          </p>
          <p>{RECOVER_DETAILS_NOTE}</p>
        </Alert>
      ) : (
        <p className="lead">
          Registering for {year} at {names.county}. All identities in this simulation are made up.
        </p>
      )}
      {state.problem === 'no_registration' && (
        <Alert tone="warning" title="No matching registration">
          <p>{noRegistrationText(state.year, names.county)}</p>
        </Alert>
      )}
      <CountySelect
        value={state.county}
        onChange={(county) => dispatch({ type: 'county_changed', county })}
        label="Your county"
      />
      <ApplicationForm
        key={`${state.mode}/${state.county}`}
        countyId={state.county}
        headingRef={headingRef}
        title={recover ? 'Your details (passkey recovery)' : 'Your details'}
        submitLabel="Continue to the DMV check-in"
        samples={offersSampleIdentities(state.mode)}
        busyLabel="Preparing your passphrase key…"
        extraFields={
          <PassphraseFields
            mode={state.mode}
            passphrase={pass.passphrase}
            confirm={pass.confirm}
            onChange={(next) => {
              setPassErrors((e) => ({
                passphrase: next.passphrase === pass.passphrase ? e.passphrase : null,
                confirm: next.confirm === pass.confirm ? e.confirm : null,
              }));
              setPass(next);
            }}
            errors={passErrors}
            progress={progress}
            failure={failure}
            disabled={progress !== null}
            passphraseRef={passRef}
          />
        }
        beforeSubmit={checkPassphrase}
        onDetails={makeKey}
      />
      <div className="actions">
        <button
          type="button"
          className="button-secondary"
          onClick={() => dispatch({ type: 'back' })}
        >
          Back
        </button>
      </div>
    </>
  );
}

// ---- DMV check-in (simulated) ----

function CheckInStep({
  state,
  dispatch,
  headingRef,
  names,
  registrationYear,
}: BodyProps & { state: StateOf<'check_in'> }) {
  const { api, store, target } = useApp();
  const sim = useMemo(() => createSimClient({ target }), [target]);
  const recover = state.mode === 'recover';
  const running = useRef(false);

  const checkIn = async (): Promise<void> => {
    if (running.current) return;
    running.current = true;
    dispatch({ type: 'check_in_started' });
    try {
      if (recover && !sim.available) {
        dispatch({ type: 'recovery_failed', error: new SimUnavailableError() });
        return;
      }
      let created;
      try {
        created = await api.apply(
          state.county,
          state.identity,
          registrationYear,
          state.passphraseKey ?? undefined,
        );
      } catch (error) {
        dispatch({ type: 'apply_failed', error });
        return;
      }
      if (recover) {
        // The recovery application's handle stays in this function only: never stored.
        try {
          const answer = await sim.recoveryCheckIn({
            countyId: created.countyId,
            applicationId: created.applicationId,
            statusToken: created.statusToken,
          });
          dispatch({ type: 'recovery_answer', answer });
        } catch (error) {
          dispatch({ type: 'recovery_failed', error });
        }
        return;
      }
      const app = {
        countyId: created.countyId,
        applicationId: created.applicationId,
        statusToken: created.statusToken,
      };
      saveApplication(store, app);
      saveRegisterFlow(store, { applicationId: app.applicationId, enrolled: false });
      dispatch({ type: 'created', created, nowMs: Date.now() });
      try {
        const answer = await sim.checkIn(app);
        dispatch({ type: 'check_in_answer', answer });
      } catch (error) {
        dispatch({ type: 'check_in_failed', error });
      }
    } finally {
      running.current = false;
    }
  };

  // A county that has not reached the new year yet answers 503: try again on the schedule.
  const retryDelay = state.retryDelayMs;
  const checkInRef = useRef(checkIn);
  checkInRef.current = checkIn;
  useEffect(() => {
    if (retryDelay === null) return;
    const t = window.setTimeout(() => void checkInRef.current(), retryDelay);
    return () => window.clearTimeout(t);
  }, [retryDelay, state.retries]);

  return (
    <section className="panel" aria-labelledby="wizard-step">
      <h2 id="wizard-step" ref={headingRef} tabIndex={-1}>
        DMV check-in (simulated)
      </h2>
      <p>
        In a real election you would now show your ID at the {names.county} office (or the DMV), and
        a registrar would compare it with what you entered. In this simulation, pressing Check in is
        that visit.
      </p>
      {recover ? (
        <p>
          Check in sends your details to {names.county} as a new application. The simulated
          registrar then checks that they match a registration of {names.county} for{' '}
          {state.year ?? 'this year'}, and runs the county's passkey recovery: every passkey of that
          account is revoked (recorded on the county's public board) and you get a recovery code.
          The application you send here is closed as a duplicate.
        </p>
      ) : (
        <p>
          Check in sends your application to {names.county} (your personal details go only to the
          county and, for the DMV check, to {names.state}) and tells the simulated registrar you
          showed your ID, so it approves the application at once. Then the state DMV and the federal
          duplicate checks run.
        </p>
      )}
      {state.passphraseKey !== null && <p className="hint">{PASSPHRASE_CHECK_IN_NOTE}</p>}
      <div aria-live="polite">
        {state.problem !== null && (
          <Alert tone={state.retryDelayMs !== null ? 'info' : 'error'}>
            <p>{state.problem}</p>
            {state.noSimulator && (
              <p>
                <Link to={voterEnrollPath(state.county)}>Enter a code from a registrar</Link>
              </p>
            )}
          </Alert>
        )}
      </div>
      <div className="actions">
        <AsyncButton
          onClick={checkIn}
          busyLabel={recover ? 'Re-checking your identity…' : 'Checking in…'}
          disabled={state.busy || state.retryDelayMs !== null}
        >
          Check in
        </AsyncButton>
        <button
          type="button"
          className="button-secondary"
          onClick={() => dispatch({ type: 'back' })}
        >
          Back
        </button>
      </div>
    </section>
  );
}

// ---- Registration: the live checks, the code and the passkey ----

function ChecksStep({
  state,
  dispatch,
  headingRef,
  names,
}: BodyProps & { state: StateOf<'checks'> }) {
  const flowDispatch = (event: FlowEvent) => dispatch({ type: 'flow', event });
  const onSignIn = () => dispatch({ type: 'go_sign_in' });
  const note = CHECK_IN_TEXT[state.checkIn];
  const flow = state.flow;
  let body;
  switch (flow.step) {
    case 'checking':
      body = (
        <CheckingStep
          state={flow}
          names={names}
          headingRef={headingRef}
          dispatch={flowDispatch}
          onSignIn={onSignIn}
        />
      );
      break;
    case 'code':
      body = (
        <CodeStep
          state={flow}
          names={names}
          headingRef={headingRef}
          dispatch={flowDispatch}
          onSignIn={onSignIn}
        />
      );
      break;
    case 'passkey':
      body = (
        <PasskeyStep
          state={flow}
          headingRef={headingRef}
          dispatch={flowDispatch}
          onSignIn={onSignIn}
        />
      );
      break;
    case 'enrolled':
      body = (
        <section className="panel" aria-labelledby="flow-step">
          <h2 id="flow-step" ref={headingRef} tabIndex={-1}>
            You're registered
          </h2>
          <Alert tone="success">
            <p>
              Your passkey for {names.county} is ready.
              {flow.boardSeq !== null &&
                ` It is recorded on ${names.county}'s public board as entry #${flow.boardSeq}; the entry holds no personal details.`}
            </p>
          </Alert>
          <div className="actions">
            <button type="button" onClick={onSignIn}>
              Sign in and vote
            </button>
            <button
              type="button"
              className="button-secondary"
              onClick={() => dispatch({ type: 'restart' })}
            >
              Register someone else
            </button>
          </div>
        </section>
      );
      break;
    default:
      body = <p role="status">Checking your application…</p>;
  }
  return (
    <>
      {note !== null && (
        <Alert
          tone={state.checkIn === 'failed' || state.checkIn === 'no_simulator' ? 'warning' : 'info'}
        >
          <p>{note}</p>
        </Alert>
      )}
      {body}
    </>
  );
}

// ---- Lost your passkey: the recovery code ----

function RecoveryStep({
  state,
  dispatch,
  headingRef,
}: BodyProps & { state: StateOf<'recovery_passkey'> }) {
  if (state.code === null) {
    return (
      <section className="panel" aria-labelledby="wizard-step">
        <h2 id="wizard-step" ref={headingRef} tabIndex={-1}>
          Passkeys revoked, registration on hold
        </h2>
        <p>{RECOVERY_TEXT.revoked_held}</p>
        <div className="actions">
          <button type="button" onClick={() => dispatch({ type: 'back' })}>
            Back to sign in
          </button>
        </div>
      </section>
    );
  }
  return (
    <>
      <CodePasskeyForm
        key={state.code.code}
        countyId={state.county}
        code={state.code}
        headingRef={headingRef}
        title="Create a new passkey"
        codeLabel={state.outcome === 'recovered' ? 'Recovery code' : 'Enrollment code'}
        intro={RECOVERY_TEXT[state.outcome]}
        problem={state.problem}
        onEnrolled={(boardSeq) => dispatch({ type: 'recovery_enrolled', boardSeq })}
        onFailed={(error) => dispatch({ type: 'recovery_enroll_failed', error })}
        onAskAgain={null}
        onSignIn={() => dispatch({ type: 'go_sign_in' })}
        passphraseHint={PASSPHRASE_RECOVERY_CODE_HINT}
      />
      <p>
        Code not working?{' '}
        <button
          type="button"
          className="link-button"
          onClick={() => dispatch({ type: 'lost_passkey' })}
        >
          Start the recovery again
        </button>
        .
      </p>
    </>
  );
}

// ---- Sign in ----

const SIGN_IN_NOTICES: Record<
  NonNullable<StateOf<'sign_in'>['notice']>,
  { tone: 'info' | 'success'; title: string; text: string }
> = {
  already_registered: {
    tone: 'info',
    title: ALREADY_REGISTERED_TEXT.title,
    text: ALREADY_REGISTERED_TEXT.paragraphs[0] ?? '',
  },
  renewed: {
    tone: 'success',
    title: 'Your registration is renewed',
    text: 'Sign in with the passkey you already have.',
  },
  enrolled: {
    tone: 'success',
    title: 'Your passkey is ready',
    text: 'Sign in with it to see the open elections.',
  },
  recovered: {
    tone: 'success',
    title: 'Your new passkey is ready',
    text: 'Every passkey you had before was revoked. Sign in with the new one.',
  },
  session_ended: {
    tone: 'info',
    title: 'Your session ended',
    text: 'Please sign in again.',
  },
};

function SignInStep({
  state,
  dispatch,
  headingRef,
  names,
}: BodyProps & { state: StateOf<'sign_in'> }) {
  const { session, checking, ended, signIn } = useSession(state.county, 'voter');
  const [error, setError] = useState<string | null>(null);
  const [registrarNotice, setRegistrarNotice] = useState(false);
  const county = state.county;

  // A session this tab already holds for the county (checked with the server) skips ahead.
  useEffect(() => {
    if (session !== null) dispatch({ type: 'signed_in', county });
  }, [session, county, dispatch]);

  const doSignIn = async () => {
    setError(null);
    setRegistrarNotice(false);
    try {
      const result = await signIn();
      if (result.session.role === 'registrar') setRegistrarNotice(true);
    } catch (err) {
      setError(describeError(err));
    }
  };

  const notice = state.notice === null ? null : SIGN_IN_NOTICES[state.notice];
  return (
    <>
      {notice !== null && (
        <Alert tone={notice.tone} title={notice.title}>
          <p>{notice.text}</p>
          {state.notice === 'already_registered' && (
            <p className="hint">{ALREADY_REGISTERED_TEXT.paragraphs[1]}</p>
          )}
        </Alert>
      )}
      <section className="panel" aria-labelledby="wizard-step">
        <h2 id="wizard-step" ref={headingRef} tabIndex={-1}>
          Sign in
        </h2>
        <CountySelect
          value={county}
          onChange={(c) => {
            setError(null);
            setRegistrarNotice(false);
            dispatch({ type: 'county_changed', county: c });
          }}
          label="Your county"
        />
        {!passkeysSupported() ? (
          <Alert tone="warning" title="Passkeys are not available">
            <p>This browser does not support passkeys.</p>
          </Alert>
        ) : checking ? (
          <p role="status">Checking your session…</p>
        ) : (
          <>
            <p>
              Sign in to {names.county} with your passkey. You don't need a username: your device
              shows the passkeys it has for this site. The county checks the passkey's signature
              against the public key it stored when you created it.
            </p>
            {ended && state.notice !== 'session_ended' && (
              <Alert tone="info">
                <p>Your session ended. Please sign in again.</p>
              </Alert>
            )}
            {registrarNotice && (
              <Alert tone="info" title="This is a registrar passkey">
                <p>
                  You signed in as a registrar of {names.county}.{' '}
                  <Link to={registrarPath(county)}>Open the County registrar page</Link>.
                </p>
              </Alert>
            )}
            <div aria-live="polite">
              <ErrorAlert message={error} />
            </div>
            <div className="actions">
              <AsyncButton onClick={doSignIn} busyLabel="Waiting for your device…">
                Sign in with a passkey
              </AsyncButton>
            </div>
          </>
        )}
        <div className="actions">
          <button
            type="button"
            className="button-secondary"
            onClick={() => dispatch({ type: 'lost_passkey' })}
          >
            Lost your passkey?
          </button>
          <button
            type="button"
            className="button-secondary"
            onClick={() => dispatch({ type: 'register' })}
          >
            Not registered for {state.year ?? 'this year'} yet? Register
          </button>
        </div>
        <p className="hint">
          Have a code from a registrar?{' '}
          <Link to={voterEnrollPath(county)}>Create your passkey with it</Link>.
        </p>
      </section>
    </>
  );
}

// ---- Choose election ----

function ElectionsStep({
  state,
  dispatch,
  headingRef,
  names,
}: BodyProps & { state: StateOf<'elections'> }) {
  const { api, cfg } = useApp();
  const county = state.county;
  const { session, checking, signOut, expire } = useSession(county, 'voter');
  const [settled, setSettled] = useState(false);
  useEffect(() => setSettled(true), []);
  const [open, setOpen] = useState<OpenElectionsResult | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const token = session?.token ?? null;

  // No (more) session once useSession has looked: back to sign-in.
  useEffect(() => {
    if (settled && !checking && session === null) dispatch({ type: 'signed_out' });
  }, [settled, checking, session, dispatch]);

  // This voter's registrations, one per year (GET /voter/registrations).
  useEffect(() => {
    if (token === null || state.registrations !== null) return;
    let cancelled = false;
    api.voterRegistrations(county, token).then(
      (view) => {
        if (!cancelled) dispatch({ type: 'registrations', view });
      },
      (error: unknown) => {
        if (cancelled) return;
        if (isSessionEnded(error)) {
          expire();
          dispatch({ type: 'signed_out' });
        } else dispatch({ type: 'registrations_failed', error });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, county, token, state.registrations, dispatch, expire]);

  // The open elections, verified in this browser every 15 s while the page is visible.
  usePolling(
    async (isCurrent) => {
      try {
        const next = await loadOpenElections(api, cfg, county);
        if (isCurrent()) {
          setOpen(next);
          setOpenError(null);
        }
        return { ok: true, running: false };
      } catch (err) {
        if (isCurrent()) setOpenError(describeError(err));
        return { ok: false, running: false };
      }
    },
    fixedDelay(OPEN_ELECTIONS_POLL_MS),
    county,
  );

  // A link to one election (?election=, e.g. "Vote yourself"): chosen at once when eligible.
  const pick = pickTargetElection(state.target, open?.open ?? [], state.registrations);
  useEffect(() => {
    if (pick !== null) dispatch({ type: 'election_chosen', electionId: pick });
  }, [pick, dispatch]);

  const n = open?.unverified.length ?? 0;
  return (
    <>
      <section className="panel" aria-labelledby="wizard-step">
        <h2 id="wizard-step" ref={headingRef} tabIndex={-1}>
          Choose an election
        </h2>
        <p>
          Signed in to {names.county}
          {session !== null && (
            <>
              {' '}
              as <span className="mono">{session.view.label}</span> (until{' '}
              {formatTime(session.view.expiresAt)})
            </>
          )}
          .
        </p>
        <p className="hint">
          Each election below was checked in your browser: federal's signatures on its manifest and
          on every lifecycle record, against the federal key built into this site. Checked again
          every 15 seconds while this page is open. You can vote in an election of a year you are
          registered for.
        </p>
        <div aria-live="polite">
          <ErrorAlert message={openError} />
          <ErrorAlert message={state.problem} />
        </div>
        {open === null ? (
          openError === null && <p role="status">Looking for open elections…</p>
        ) : open.open.length === 0 ? (
          <p>
            No election is open right now. Create one on the{' '}
            <Link to={PAGE_PATHS.elections}>Simulated elections</Link> page (New election opens it
            in about a minute).
          </p>
        ) : (
          <ul className="plain-list election-list">
            {open.open.map((e) => {
              const eligibility =
                state.registrations === null ? null : eligibilityFor(state.registrations, e.year);
              const noteId = `vote-note-${e.electionId}`;
              return (
                <li key={e.electionId} className="election-card">
                  <h3>{e.title}</h3>
                  <p>
                    <span className="mono">{e.electionId}</span> · {e.year} election
                  </p>
                  {e.headline !== null && (
                    <p>
                      {e.headline.title}: {e.headline.options}
                    </p>
                  )}
                  <p>
                    Voting window: {formatTime(e.opensAt)} to {formatTime(e.closesAt)}
                  </p>
                  <p>
                    <span className="badge badge-ok">Verified in your browser</span>{' '}
                    <span className="hint">
                      Federal's signatures on the manifest and on all {e.recordCount} lifecycle
                      records were checked against the federal key built into this site.
                    </span>
                  </p>
                  <p>{countyLine(e)}</p>
                  {eligibility === null ? (
                    <p role="status">Checking your registration for {e.year}…</p>
                  ) : eligibility.eligible ? (
                    <>
                      <p>
                        <span className="badge badge-ok">Registered for {e.year}</span>
                      </p>
                      <div className="actions">
                        <button
                          type="button"
                          aria-describedby={noteId}
                          onClick={() =>
                            dispatch({ type: 'election_chosen', electionId: e.electionId })
                          }
                        >
                          {VOTE_BUTTON_LABEL}
                        </button>
                        <Link to={electionStatusPath(e.electionId)}>Election status</Link>
                      </div>
                      <p id={noteId} className="hint">
                        {VOTE_NOTE}
                      </p>
                    </>
                  ) : (
                    <>
                      <p>{ineligibleText(eligibility)}</p>
                      {!eligibility.registrationClosed && (
                        <div className="actions">
                          <button
                            type="button"
                            onClick={() => dispatch({ type: 'register', year: e.year })}
                          >
                            Register for {e.year}
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {n > 0 && open !== null && (
          <>
            <p>
              {n === 1
                ? '1 election that federal lists as open could not be verified in your browser, so it is not shown:'
                : `${n} elections that federal lists as open could not be verified in your browser, so they are not shown:`}
            </p>
            <ul>
              {open.unverified.map((u) => (
                <li key={u.electionId}>
                  <span className="mono">{u.electionId}</span>: {u.reason}{' '}
                  <Link to={electionStatusPath(u.electionId)}>Election status</Link>
                </li>
              ))}
            </ul>
          </>
        )}
        <div className="actions">
          <Link to={checkVotePath(county)}>Check my vote</Link>
          <AsyncButton
            className="button-secondary"
            busyLabel="Signing out…"
            onClick={async () => {
              await signOut();
              dispatch({ type: 'restart' });
            }}
          >
            Sign out
          </AsyncButton>
        </div>
      </section>
      {token !== null && (
        <RegistrationsAndPasskeys
          countyId={county}
          token={token}
          registrations={state.registrations}
          onSessionEnded={() => {
            expire();
            dispatch({ type: 'signed_out' });
          }}
        />
      )}
    </>
  );
}

/** The voter's registrations (one per year) and passkeys, collapsed. */
function RegistrationsAndPasskeys({
  countyId,
  token,
  registrations,
  onSessionEnded,
}: {
  countyId: string;
  token: string;
  registrations: VoterRegistrationsView | null;
  onSessionEnded: () => void;
}) {
  const { api } = useApp();
  const [passkeys, setPasskeys] = useState<PasskeyView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const handle = (err: unknown) => {
    if (isSessionEnded(err)) onSessionEnded();
    else setError(describeError(err));
  };
  const load = async () => {
    try {
      setPasskeys((await api.listPasskeys(countyId, token)).passkeys);
    } catch (err) {
      handle(err);
    }
  };
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    void loadRef.current();
  }, [countyId, token]);

  const addPasskey = async () => {
    setError(null);
    setNotice(null);
    try {
      const { challengeId, options } = await api.passkeyRegisterOptions(countyId, { token });
      const response = await createPasskey(options);
      const result = await api.passkeyRegisterVerify(countyId, challengeId, response, token);
      setNotice(
        `Passkey added. It is recorded on the county's public board as entry #${result.boardSeq}.`,
      );
      await load();
    } catch (err) {
      handle(err);
    }
  };

  return (
    <details className="panel">
      <summary>Your registrations and passkeys</summary>
      <section aria-labelledby="reg-title">
        <h3 id="reg-title">Your registrations</h3>
        {registrations === null ? (
          <p role="status">Loading…</p>
        ) : registrations.registrations.length === 0 ? (
          <p>No registration found for this account.</p>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <caption className="visually-hidden">Your registrations, newest year first</caption>
              <thead>
                <tr>
                  <th scope="col">Year</th>
                  <th scope="col">Status</th>
                  <th scope="col">Statewide voter id</th>
                </tr>
              </thead>
              <tbody>
                {registrations.registrations.map((r) => (
                  <tr key={r.applicationId}>
                    <th scope="row">{r.registrationYear}</th>
                    <td>
                      {STATUS_LABELS[r.status]}
                      {r.reason !== null && <span className="hint"> · {reasonText(r.reason)}</span>}
                    </td>
                    <td className="mono">{r.statewideId ?? 'not assigned'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {registrations !== null && (
          <p className="hint">
            Your county's current year is {registrations.currentYear}. The statewide voter id is new
            every year.
          </p>
        )}
      </section>
      <section aria-labelledby="keys-title">
        <h3 id="keys-title">Your passkeys</h3>
        {passkeys === null ? null : passkeys.length === 0 ? (
          <p>No active passkeys.</p>
        ) : (
          <ul className="plain-list">
            {passkeys.map((k) => (
              <li key={k.credentialId} className="passkey">
                <span className="mono" title={k.credentialId}>
                  …{k.credentialId.slice(-10)}
                </span>
                <span className="hint">
                  created {formatTime(k.createdAt)}
                  {k.lastUsedAt !== null && <> · last used {formatTime(k.lastUsedAt)}</>}
                  {k.backedUp && <> · synced</>}
                </span>
              </li>
            ))}
          </ul>
        )}
        <div aria-live="polite">
          {notice !== null && (
            <Alert tone="success">
              <p>{notice}</p>
            </Alert>
          )}
          <ErrorAlert message={error} />
        </div>
        <div className="actions">
          <AsyncButton
            className="button-secondary"
            onClick={addPasskey}
            busyLabel="Waiting for your device…"
          >
            Add another passkey
          </AsyncButton>
        </div>
      </section>
    </details>
  );
}
