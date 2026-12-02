// Vote -> Register to vote (site restructure A4): one guided flow. The form -> live progress of the
// real checks (county registrar, state registry and DMV, federal duplicate check) -> the enrollment
// code in this tab (POST /sim/my-code, verified with the status token) -> the passkey -> "You're
// registered". The state machine is web/src/lib/register-flow.ts; this page performs its requests
// and storage side effects. A reload or a return in the same tab resumes (vs.applications plus the
// non-secret vs.registerFlow marker); the enrollment code lives only in memory and is never stored.
// An application the state rejects as already_registered opens sign-in with a fixed flag.
import {
  useEffect,
  useId,
  useMemo,
  useReducer,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
} from 'react';
import { parseEnrollmentCode, type ApplicationCreated } from '@vs/shared';
import { useApp } from '../app-context.js';
import { ApplicationForm } from '../components/ApplicationForm.js';
import { ProgressSteps } from '../components/ProgressSteps.js';
import {
  Alert,
  CopyButton,
  CountySelect,
  ErrorAlert,
  NotDeployedNotice,
  PageTitle,
  formatRemaining,
  useCounty,
  useFocusOnChange,
  useNow,
  useTierDeployed,
} from '../components.js';
import { Link, navigate } from '../router.js';
import { formatEnrollmentCodeInput, joinStatusCode, splitStatusCode } from '../lib/codes.js';
import { enrollWithCode, ENROLLMENT_CODE_FORMAT_MESSAGE } from '../lib/enroll.js';
import {
  ALREADY_REGISTERED_TEXT,
  CODE_GAVE_UP_TEXT,
  currentStepText,
  flowReducer,
  initialFlowState,
  LOST_TEXT,
  markerEffect,
  nextCodeDelayMs,
  nextStatusDelayMs,
  noMatchText,
  outcomeText,
  progressSteps,
  slowKind,
  slowText,
  STATUS_CODE_NOTE,
  type FlowApp,
  type FlowEvent,
  type FlowNames,
  type FlowState,
} from '../lib/register-flow.js';
import { ALREADY_REGISTERED_NOTICE, PAGE_PATHS, signInPath } from '../lib/routes.js';
import { createSimClient } from '../lib/sim.js';
import {
  clearRegisterFlow,
  resumeApplication,
  saveApplication,
  saveRegisterFlow,
} from '../lib/storage.js';
import { countyName, stateNameOfCounty } from '../lib/tiers.js';
import { createPasskey, passkeysSupported } from '../lib/webauthn.js';
import { usePolling } from '../use-polling.js';

type StateOf<S extends FlowState['step']> = Extract<FlowState, { step: S }>;

/** Used when a poller's next delay cannot be computed (it is unmounted right after). */
const FALLBACK_DELAY_MS = 60_000;

export function VoteRegisterPage() {
  const { cfg, store } = useApp();
  const [countyId, setCountyId] = useCounty();
  const [state, dispatch] = useReducer(flowReducer, null, () =>
    initialFlowState(resumeApplication(store), Date.now()),
  );
  const flowCounty = state.step === 'form' ? countyId : state.app.countyId;
  const deployed = useTierDeployed(flowCounty);
  const headingRef = useFocusOnChange<HTMLHeadingElement>(state.step);
  const names: FlowNames = {
    county: countyName(cfg, flowCounty),
    state: stateNameOfCounty(cfg, flowCounty),
  };

  // Storage side effects and the already-registered hand-off, on entering a step.
  const prevStep = useRef<FlowState['step']>(state.step);
  useEffect(() => {
    const prev = prevStep.current;
    prevStep.current = state.step;
    const effect = markerEffect(prev, state); // null for a new poll answer within the same step
    if (effect === 'navigate_sign_in' && state.step === 'already_registered') {
      clearRegisterFlow(store);
      navigate(signInPath(state.app.countyId, ALREADY_REGISTERED_NOTICE));
    } else if (effect === 'clear') {
      clearRegisterFlow(store);
    } else if (effect === 'save_enrolled' && state.step === 'enrolled') {
      saveRegisterFlow(store, { applicationId: state.app.applicationId, enrolled: true });
    }
  }, [state, store]);

  const follow = (app: FlowApp) => {
    saveApplication(store, app);
    saveRegisterFlow(store, { applicationId: app.applicationId, enrolled: false });
  };
  const onSubmitted = (created: ApplicationCreated) => {
    follow({
      countyId: created.countyId,
      applicationId: created.applicationId,
      statusToken: created.statusToken,
    });
    dispatch({ type: 'submitted', created, nowMs: Date.now() });
  };
  const onContinued = (app: FlowApp) => {
    follow(app);
    dispatch({ type: 'continued', app, nowMs: Date.now() });
  };
  const restart = () => {
    clearRegisterFlow(store);
    dispatch({ type: 'restart' });
  };

  let body;
  switch (state.step) {
    case 'form':
      body = (
        <FormStep
          state={state}
          headingRef={headingRef}
          countyId={countyId}
          setCountyId={setCountyId}
          deployed={deployed}
          onSubmitted={onSubmitted}
          onContinued={onContinued}
        />
      );
      break;
    case 'checking':
      body = (
        <CheckingStep state={state} names={names} headingRef={headingRef} dispatch={dispatch} />
      );
      break;
    case 'code':
      body = <CodeStep state={state} names={names} headingRef={headingRef} dispatch={dispatch} />;
      break;
    case 'passkey':
      body = (
        <PasskeyStep
          key={state.code.code}
          state={state}
          headingRef={headingRef}
          dispatch={dispatch}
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
              {state.boardSeq !== null &&
                ` It is recorded on ${names.county}'s public board as entry #${state.boardSeq}; the entry holds no personal details.`}
            </p>
          </Alert>
          <div className="actions">
            <Link className="button" to={signInPath(state.app.countyId)}>
              Sign in and vote
            </Link>
            <button type="button" className="button-secondary" onClick={restart}>
              Register someone else
            </button>
          </div>
        </section>
      );
      break;
    case 'rejected':
    case 'held': {
      const text = outcomeText(state.view, names);
      body = (
        <section className="panel" aria-labelledby="flow-step">
          <h2 id="flow-step" ref={headingRef} tabIndex={-1}>
            {text?.title ?? 'The application stopped'}
          </h2>
          {text?.paragraphs.map((p) => (
            <p key={p}>{p}</p>
          ))}
          <ProgressSteps steps={progressSteps(state.view, names)} />
          <div className="actions">
            <button type="button" onClick={restart}>
              Start a new application
            </button>
            {state.step === 'held' && <Link to={PAGE_PATHS['manage-dev']}>Open Dev options</Link>}
          </div>
        </section>
      );
      break;
    }
    case 'already_registered':
      body = (
        <section className="panel" aria-labelledby="flow-step">
          <h2 id="flow-step" ref={headingRef} tabIndex={-1}>
            {ALREADY_REGISTERED_TEXT.title}
          </h2>
          <p>
            <Link to={signInPath(state.app.countyId, ALREADY_REGISTERED_NOTICE)}>
              Go to sign-in
            </Link>
          </p>
        </section>
      );
      break;
  }

  return (
    <>
      <PageTitle>Register to vote</PageTitle>
      {state.step === 'form' && (
        <p className="lead">
          Apply at your county, watch every check as it happens, then create your passkey right
          here. All identities in this simulation are made up.
        </p>
      )}
      {state.step !== 'form' && !deployed ? <NotDeployedNotice /> : body}
    </>
  );
}

// ---- form ----

function FormStep({
  state,
  headingRef,
  countyId,
  setCountyId,
  deployed,
  onSubmitted,
  onContinued,
}: {
  state: StateOf<'form'>;
  headingRef: RefObject<HTMLHeadingElement | null>;
  countyId: string;
  setCountyId: (countyId: string) => void;
  deployed: boolean;
  onSubmitted: (created: ApplicationCreated) => void;
  onContinued: (app: FlowApp) => void;
}) {
  const { target } = useApp();
  const publicDemo = target.mode === 'production' && target.apiOrigin !== null;
  return (
    <>
      {publicDemo && (
        <Alert tone="warning" title="Public demo">
          <p>
            Anyone can become a registrar here and read applications. Use a sample identity; never
            enter real personal details.
          </p>
        </Alert>
      )}
      {state.notice === 'lost' && (
        <Alert tone="info" title={LOST_TEXT.title}>
          {LOST_TEXT.paragraphs.map((p) => (
            <p key={p}>{p}</p>
          ))}
        </Alert>
      )}
      <CountySelect value={countyId} onChange={setCountyId} label="Your county" />
      {deployed ? (
        <>
          <ApplicationForm
            key={countyId}
            countyId={countyId}
            onSubmitted={onSubmitted}
            headingRef={headingRef}
          />
          <ContinueApplication
            key={state.notice === 'no_match' ? 'retry' : 'new'}
            countyId={countyId}
            retry={state.notice === 'no_match' ? state.retry : null}
            onContinued={onContinued}
          />
        </>
      ) : (
        <NotDeployedNotice />
      )}
    </>
  );
}

/**
 * Paste a status code from another tab or browser to follow that application here. After a code
 * the county did not recognise (`retry`, review F7) it opens again with that code and county
 * filled in and says what to check; nothing is stored for it.
 */
function ContinueApplication({
  countyId,
  retry,
  onContinued,
}: {
  countyId: string;
  retry: FlowApp | null;
  onContinued: (app: FlowApp) => void;
}) {
  const { cfg } = useApp();
  const id = useId();
  const [county, setCounty] = useState(retry?.countyId ?? countyId);
  const [code, setCode] = useState(() =>
    retry === null ? '' : joinStatusCode(retry.applicationId, retry.statusToken),
  );
  const [error, setError] = useState<string | null>(null);
  const firstCounty = useRef(true);
  useEffect(() => {
    // Follow the page's county, except on mount after a retry (keep the county that was tried).
    if (firstCounty.current) {
      firstCounty.current = false;
      if (retry !== null) return;
    }
    setCounty(countyId);
  }, [countyId, retry]);
  const noMatch = retry === null ? null : noMatchText(countyName(cfg, retry.countyId));
  return (
    <details className="panel continue-application" open={retry !== null ? true : undefined}>
      <summary>Continue an application</summary>
      {noMatch !== null && (
        <Alert tone="warning" title={noMatch.title}>
          {noMatch.paragraphs.map((p) => (
            <p key={p}>{p}</p>
          ))}
        </Alert>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const handle = splitStatusCode(code);
          if (handle === null) {
            setError('That is not a valid status code. Paste the whole code, including the dot.');
            return;
          }
          setError(null);
          setCode('');
          onContinued({ countyId: county, ...handle });
        }}
      >
        <CountySelect value={county} onChange={setCounty} label="County you applied in" />
        <div className="field">
          <label htmlFor={`${id}-code`}>Status code</label>
          <input
            id={`${id}-code`}
            className="mono"
            value={code}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setCode(e.target.value)}
          />
        </div>
        <div aria-live="polite">
          <ErrorAlert message={error} />
        </div>
        <div className="actions">
          <button type="submit">Continue</button>
        </div>
      </form>
    </details>
  );
}

// ---- checking ----

interface StepProps<S extends FlowState['step']> {
  state: StateOf<S>;
  names: FlowNames;
  headingRef: RefObject<HTMLHeadingElement | null>;
  dispatch: Dispatch<FlowEvent>;
}

function CheckingStep({ state, names, headingRef, dispatch }: StepProps<'checking'>) {
  const now = useNow(1000);
  const steps = state.view === null ? null : progressSteps(state.view, names);
  const slow = slowKind(state, now);
  const code = joinStatusCode(state.app.applicationId, state.app.statusToken);
  return (
    <section className="panel" aria-labelledby="flow-step">
      <StatusPoller state={state} dispatch={dispatch} />
      <h2 id="flow-step" ref={headingRef} tabIndex={-1}>
        Checking your application
      </h2>
      {steps === null ? (
        <p role="status">Checking your application…</p>
      ) : (
        <>
          <ProgressSteps steps={steps} />
          <p role="status" aria-live="polite">
            {currentStepText(steps)}
          </p>
        </>
      )}
      {slow !== null && (
        <Alert tone="info">
          <p>{slowText(slow, names)}</p>
          {slow === 'registrar' && (
            <p>
              <Link to={PAGE_PATHS['manage-dev']}>Open Dev options</Link>
            </p>
          )}
        </Alert>
      )}
      {state.problem !== null && (
        <Alert tone="warning">
          <p>{state.problem}</p>
        </Alert>
      )}
      <details>
        <summary>Continue in another tab or browser</summary>
        <p>{STATUS_CODE_NOTE}</p>
        <p>
          <code className="code-block">{code}</code>
        </p>
        <CopyButton text={code} label="Copy status code" />
      </details>
    </section>
  );
}

/**
 * Polls the application's status while mounted (only while the step is 'checking') and the page is
 * visible: at once, then on the schedule of nextStatusDelayMs, computed from the state AFTER the
 * answer (React applies `dispatch` later, so the state ref would be one step stale).
 */
function StatusPoller({
  state,
  dispatch,
}: {
  state: StateOf<'checking'>;
  dispatch: Dispatch<FlowEvent>;
}) {
  const { api } = useApp();
  const current = useRef<FlowState>(state);
  current.current = state;
  const nextDelay = useRef(FALLBACK_DELAY_MS);
  const { countyId, applicationId, statusToken } = state.app;
  usePolling(
    async (isCurrent) => {
      let event: FlowEvent;
      try {
        const view = await api.applicationStatus(countyId, applicationId, statusToken);
        event = { type: 'status', view, nowMs: Date.now() };
      } catch (error) {
        event = { type: 'status_failed', error, nowMs: Date.now() };
      }
      if (!isCurrent()) return { ok: false, running: false };
      const next = flowReducer(current.current, event);
      nextDelay.current =
        next.step === 'checking' ? nextStatusDelayMs(next, Date.now()) : FALLBACK_DELAY_MS;
      dispatch(event);
      return { ok: event.type === 'status', running: false };
    },
    () => nextDelay.current,
    `${countyId}/${applicationId}`,
  );
  return null;
}

// ---- the enrollment code ----

function CodeStep({ state, names, headingRef, dispatch }: StepProps<'code'>) {
  const id = useId();
  const [typed, setTyped] = useState('');
  const [typedError, setTypedError] = useState<string | null>(null);
  const submitTyped = () => {
    if (parseEnrollmentCode(typed) === null) {
      setTypedError(ENROLLMENT_CODE_FORMAT_MESSAGE);
      return;
    }
    const code = formatEnrollmentCodeInput(typed);
    setTyped('');
    setTypedError(null);
    dispatch({ type: 'code_typed', code });
  };
  return (
    <section className="panel" aria-labelledby="flow-step">
      {!state.gaveUp && <CodePoller state={state} dispatch={dispatch} />}
      <h2 id="flow-step" ref={headingRef} tabIndex={-1}>
        Your enrollment code
      </h2>
      <ProgressSteps steps={progressSteps(state.view, names)} />
      {!state.gaveUp && <p role="status">Asking for your enrollment code…</p>}
      {state.problem !== null && (
        <Alert tone="warning">
          <p>{state.problem}</p>
        </Alert>
      )}
      {state.gaveUp && (
        <>
          <Alert tone="warning" title="No enrollment code yet">
            <p>{CODE_GAVE_UP_TEXT}</p>
            <p>
              Already created your passkey? <Link to={signInPath(state.app.countyId)}>Sign in</Link>
              .
            </p>
          </Alert>
          <div className="actions">
            <button
              type="button"
              onClick={() => dispatch({ type: 'ask_again', nowMs: Date.now() })}
            >
              Ask again
            </button>
          </div>
          <form
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              submitTyped();
            }}
          >
            <div className="field">
              <label htmlFor={`${id}-code`}>Enrollment code</label>
              <input
                id={`${id}-code`}
                className="code-input"
                value={typed}
                autoComplete="one-time-code"
                autoCapitalize="characters"
                spellCheck={false}
                placeholder="XXXX-XXXX-XXXX"
                aria-invalid={typedError !== null}
                aria-describedby={typedError !== null ? `${id}-code-err` : undefined}
                onChange={(e) => setTyped(formatEnrollmentCodeInput(e.target.value))}
              />
              {typedError !== null && (
                <p className="field-error" id={`${id}-code-err`}>
                  {typedError}
                </p>
              )}
            </div>
            <div className="actions">
              <button type="submit" className="button-secondary">
                Use this code
              </button>
            </div>
          </form>
        </>
      )}
    </section>
  );
}

/**
 * Asks the simulator for this application's enrollment code while mounted (step 'code', not given
 * up) and the page is visible: at once, then on CODE_RETRY_DELAYS_MS. The status token goes only in
 * the request body; the code that comes back lives only in the flow's state.
 */
function CodePoller({
  state,
  dispatch,
}: {
  state: StateOf<'code'>;
  dispatch: Dispatch<FlowEvent>;
}) {
  const { target } = useApp();
  const sim = useMemo(() => createSimClient({ target }), [target]);
  const current = useRef<FlowState>(state);
  current.current = state;
  const nextDelay = useRef(FALLBACK_DELAY_MS);
  const { countyId, applicationId, statusToken } = state.app;
  usePolling(
    async (isCurrent) => {
      let event: FlowEvent;
      try {
        const answer = await sim.myCode({ countyId, applicationId, statusToken });
        event = { type: 'code_answer', answer, nowMs: Date.now() };
      } catch (error) {
        event = { type: 'code_failed', error, nowMs: Date.now() };
      }
      if (!isCurrent()) return { ok: false, running: false };
      const next = flowReducer(current.current, event);
      nextDelay.current =
        next.step === 'code'
          ? (nextCodeDelayMs(next, Date.now()) ?? FALLBACK_DELAY_MS)
          : FALLBACK_DELAY_MS;
      dispatch(event);
      return { ok: event.type === 'code_answer', running: false };
    },
    () => nextDelay.current,
    `${countyId}/${applicationId}`,
  );
  return null;
}

// ---- the passkey ----

function PasskeyStep({ state, headingRef, dispatch }: Omit<StepProps<'passkey'>, 'names'>) {
  const { api } = useApp();
  const id = useId();
  const now = useNow(1000);
  const [input, setInput] = useState(state.code.code);
  const [busy, setBusy] = useState(false);
  const { expiresAt } = state.code;
  const left = expiresAt === null ? null : Date.parse(expiresAt) - now;
  const askAgain = () => dispatch({ type: 'ask_again', nowMs: Date.now() });

  const enroll = async () => {
    try {
      const result = await enrollWithCode(api, state.app.countyId, input, createPasskey);
      setInput(''); // single use: never kept
      dispatch({ type: 'enrolled', boardSeq: result.boardSeq });
    } catch (error) {
      dispatch({ type: 'enroll_failed', error });
    }
  };

  return (
    <section className="panel" aria-labelledby="flow-step">
      <h2 id="flow-step" ref={headingRef} tabIndex={-1}>
        Create your passkey
      </h2>
      <p>
        Your device creates a passkey for this site, protected by your PIN, fingerprint or face. The
        code works once.
      </p>
      {left !== null && (
        <>
          <p className="my-code">
            <code className="mono sim-code-value">{state.code.code}</code>
            <CopyButton text={state.code.code} />
            <span className="hint countdown">
              {left > 0 ? `expires in ${formatRemaining(left)}` : 'expired'}
            </span>
          </p>
          <p className="hint">
            In a real election this code would arrive by mail at your registered address. This
            simulation shows it here, only in this browser tab, and never stores it.
          </p>
        </>
      )}
      {left !== null && left <= 0 && (
        <Alert tone="warning">
          <p>This code has expired.</p>
          <div className="actions">
            <button type="button" onClick={askAgain}>
              Get a new code
            </button>
          </div>
        </Alert>
      )}
      {!passkeysSupported() ? (
        <Alert tone="warning" title="Passkeys are not available">
          <p>
            This browser does not support passkeys. Try a current version of Chrome, Edge, Firefox
            or Safari.
          </p>
        </Alert>
      ) : (
        <form
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (busy) return;
            setBusy(true);
            void enroll().finally(() => setBusy(false));
          }}
        >
          <div className="field">
            <label htmlFor={`${id}-code`}>Enrollment code</label>
            <input
              id={`${id}-code`}
              className="code-input"
              value={input}
              autoComplete="one-time-code"
              autoCapitalize="characters"
              spellCheck={false}
              placeholder="XXXX-XXXX-XXXX"
              onChange={(e) => setInput(formatEnrollmentCodeInput(e.target.value))}
            />
          </div>
          <div aria-live="polite">
            {state.problem?.kind === 'invalid_code' && (
              <Alert tone="error">
                <p>This code no longer works: it may have been used, replaced or expired.</p>
                <div className="actions">
                  <button type="button" onClick={askAgain}>
                    Get a new code
                  </button>
                </div>
                <p>
                  Already created your passkey?{' '}
                  <Link to={signInPath(state.app.countyId)}>Sign in</Link>.
                </p>
              </Alert>
            )}
            {state.problem?.kind === 'other' && <ErrorAlert message={state.problem.message} />}
          </div>
          <div className="actions">
            <button type="submit" disabled={busy} aria-busy={busy}>
              {busy ? 'Waiting for your device…' : 'Create your passkey'}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
