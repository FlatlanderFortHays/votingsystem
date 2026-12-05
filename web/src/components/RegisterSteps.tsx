// The registration steps of the voting wizard (moved from the Register to vote page, site
// restructure A4; Phase 5a): live progress of the real checks (county registrar, state registry
// and DMV, federal duplicate check), the enrollment code in this tab (POST /sim/my-code, verified
// with the status token), the passkey, and "Continue an application" with a pasted status code.
// The state machine is lib/register-flow.ts; these components perform its requests. The
// enrollment code lives only in memory and is never stored. The enrollment passphrase: a code
// bound to one (16 characters, or the county says so) also needs the passphrase chosen when
// registering; it is checked in this browser (PassphraseEntry) and never leaves it.
import { useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { parseEnrollmentCode } from '@vs/shared';
import { useApp } from '../app-context.js';
import { Alert, CopyButton, CountySelect, ErrorAlert, useNow } from '../components.js';
import {
  isPassphraseEntryError,
  PassphraseEnrollFields,
  usePassphraseEnrollment,
} from './PassphraseEntry.js';
import { ProgressSteps } from './ProgressSteps.js';
import { Link } from '../router.js';
import {
  codeTimeLeft,
  ENROLLMENT_CODE_PLACEHOLDER,
  formatEnrollmentCodeInput,
  joinStatusCode,
  splitStatusCode,
} from '../lib/codes.js';
import { ENROLLMENT_CODE_FORMAT_MESSAGE } from '../lib/enroll.js';
import {
  CODE_GAVE_UP_TEXT,
  currentStepText,
  flowReducer,
  myCodeRequest,
  nextCodeDelayMs,
  nextStatusDelayMs,
  noMatchText,
  progressSteps,
  slowKind,
  slowText,
  STATUS_CODE_NOTE,
  toFlowView,
  type FlowApp,
  type FlowEvent,
  type FlowNames,
  type FlowProblem,
  type FlowState,
} from '../lib/register-flow.js';
import { PAGE_PATHS } from '../lib/routes.js';
import { createSimClient } from '../lib/sim.js';
import { countyName } from '../lib/tiers.js';
import { createPasskey, passkeysSupported } from '../lib/webauthn.js';
import { usePolling } from '../use-polling.js';

type StateOf<S extends FlowState['step']> = Extract<FlowState, { step: S }>;

/** Used when a poller's next delay cannot be computed (it is unmounted right after). */
const FALLBACK_DELAY_MS = 60_000;

export interface StepProps<S extends FlowState['step']> {
  state: StateOf<S>;
  names: FlowNames;
  headingRef: RefObject<HTMLHeadingElement | null>;
  dispatch: (event: FlowEvent) => void;
  /** "Already created your passkey? Sign in": the wizard's sign-in step. */
  onSignIn: () => void;
}

// ---- continue with a pasted status code ----

/**
 * Paste a status code from another tab or browser to follow that application here. After a code
 * the county did not recognise (`retry`, review F7) it opens again with that code and county
 * filled in and says what to check; nothing is stored for it.
 */
export function ContinueApplication({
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

export function CheckingStep({ state, names, headingRef, dispatch }: StepProps<'checking'>) {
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
              <Link to={PAGE_PATHS['manage-dev']}>Open Staff roles</Link>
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
 * Polls the application's registration (GET /applications/:id/registration, Phase 5a: the status
 * plus its year and whether a renewal kept the passkey) while mounted and the page is visible: at
 * once, then on the schedule of nextStatusDelayMs, computed from the state AFTER the answer.
 */
function StatusPoller({
  state,
  dispatch,
}: {
  state: StateOf<'checking'>;
  dispatch: (event: FlowEvent) => void;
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
        const view = await api.applicationRegistration(countyId, applicationId, statusToken);
        event = { type: 'status', view: toFlowView(view), nowMs: Date.now() };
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

export function CodeStep({ state, names, headingRef, dispatch, onSignIn }: StepProps<'code'>) {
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
              Already created your passkey?{' '}
              <button type="button" className="link-button" onClick={onSignIn}>
                Sign in
              </button>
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
                placeholder={ENROLLMENT_CODE_PLACEHOLDER}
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
  dispatch: (event: FlowEvent) => void;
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
        const now = current.current;
        const stale = now.step === 'code' ? now.staleCode : null;
        const answer = await sim.myCode(
          myCodeRequest({ countyId, applicationId, statusToken }, stale),
        );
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

// ---- the passkey (an enrollment code or a recovery code) ----

/**
 * Creates the voter's login passkey with a one-time code held in memory. Used for a new account's
 * enrollment code and for "Lost your passkey?"'s recovery code. `onAskAgain` is null when no new
 * code can be asked for from here.
 */
export function CodePasskeyForm({
  countyId,
  code,
  headingRef,
  title,
  intro,
  problem,
  onEnrolled,
  onFailed,
  onAskAgain,
  onSignIn,
  codeLabel = 'Enrollment code',
  passphraseHint,
}: {
  codeLabel?: string;
  /** Under the passphrase field (the recovery code: the new passphrase). */
  passphraseHint?: string;
  countyId: string;
  code: { code: string; expiresAt: string | null };
  headingRef: RefObject<HTMLHeadingElement | null>;
  title: string;
  intro: string;
  problem: FlowProblem | null;
  onEnrolled: (boardSeq: number) => void;
  onFailed: (error: unknown) => void;
  onAskAgain: (() => void) | null;
  onSignIn: () => void;
}) {
  const { api, cfg } = useApp();
  const id = useId();
  const now = useNow(1000);
  const [input, setInput] = useState(code.code);
  const [busy, setBusy] = useState(false);
  const passphrase = usePassphraseEnrollment();
  const { expiresAt } = code;
  const left = expiresAt === null ? null : Date.parse(expiresAt) - now;

  const enroll = async () => {
    try {
      const result = await passphrase.enroll(api, countyId, input, createPasskey);
      setInput(''); // single use: never kept
      onEnrolled(result.boardSeq);
    } catch (error) {
      // No passphrase typed (or the county asked for one): the field says so, nothing else.
      if (!isPassphraseEntryError(error)) onFailed(error);
    }
  };

  return (
    <section className="panel" aria-labelledby="flow-step">
      <h2 id="flow-step" ref={headingRef} tabIndex={-1}>
        {title}
      </h2>
      <p>{intro}</p>
      <p>
        Your device creates a passkey for this site, protected by your PIN, fingerprint or face. The
        code works once.
      </p>
      {left !== null && (
        <>
          <p className="my-code">
            <code className="mono sim-code-value">{code.code}</code>
            <CopyButton text={code.code} />
            <span className="hint countdown">
              {left > 0 ? `expires in ${codeTimeLeft(left)}` : 'expired'}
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
          {onAskAgain !== null && (
            <div className="actions">
              <button type="button" onClick={onAskAgain}>
                Get a new code
              </button>
            </div>
          )}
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
            <label htmlFor={`${id}-code`}>{codeLabel}</label>
            <input
              id={`${id}-code`}
              className="code-input"
              value={input}
              autoComplete="one-time-code"
              autoCapitalize="characters"
              spellCheck={false}
              placeholder={ENROLLMENT_CODE_PLACEHOLDER}
              onChange={(e) => setInput(formatEnrollmentCodeInput(e.target.value))}
            />
          </div>
          <PassphraseEnrollFields
            p={passphrase}
            typed={input}
            county={countyName(cfg, countyId)}
            disabled={busy}
            {...(passphraseHint !== undefined ? { hint: passphraseHint } : {})}
          />
          <div aria-live="polite">
            {problem?.kind === 'invalid_code' && (
              <Alert tone="error">
                <p>
                  This code no longer works: it may have been used, replaced, expired or cancelled
                  after 5 wrong passphrases.
                </p>
                {onAskAgain !== null && (
                  <div className="actions">
                    <button type="button" onClick={onAskAgain}>
                      Get a new code
                    </button>
                  </div>
                )}
                <p>
                  Already created your passkey?{' '}
                  <button type="button" className="link-button" onClick={onSignIn}>
                    Sign in
                  </button>
                  .
                </p>
              </Alert>
            )}
            {problem?.kind === 'other' && <ErrorAlert message={problem.message} />}
          </div>
          <div className="actions">
            <button type="submit" disabled={busy} aria-busy={busy}>
              {busy
                ? passphrase.checking !== null
                  ? passphrase.checking.text
                  : 'Waiting for your device…'
                : 'Create your passkey'}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

export function PasskeyStep({
  state,
  headingRef,
  dispatch,
  onSignIn,
}: Omit<StepProps<'passkey'>, 'names'>) {
  return (
    <CodePasskeyForm
      key={state.code.code}
      countyId={state.app.countyId}
      code={state.code}
      headingRef={headingRef}
      title="Create your passkey"
      intro="All checks passed: you are registered. Your county issued a one-time enrollment code."
      problem={state.problem}
      onEnrolled={(boardSeq) => dispatch({ type: 'enrolled', boardSeq })}
      onFailed={(error) => dispatch({ type: 'enroll_failed', error })}
      onAskAgain={() => dispatch({ type: 'ask_again', nowMs: Date.now() })}
      onSignIn={onSignIn}
    />
  );
}
