// Vote -> the ballot (DESIGN 8.4, 8.5, 10.4-10.6, 15; Phase 4b spec 5.4), at
// /vote/ballot?county=&election=. Drives the pure reducer of lib/ballot-flow.ts with the @vs/voting-client functions, in exactly
// the order runVote uses (the simulator runs the same code): load and verify the ballot (the
// county's alias and manifest, federal's signed manifest and records against the pinned federal
// key), create the separate voting passkey on first use, pick the choice, encrypt it here, show
// the tracking code BEFORE Cast or Audit, then either audit (reveal, verify, spoil, encrypt again)
// or sign and cast the identical request to the county, state and federal at once and check each
// signed confirmation against that tier's pinned key. The choice and the ballot randomness live
// only in this component's memory: nothing here is written to any browser store, the receipt
// never holds the choice, and leaving the page aborts every request.
import { useCallback, useEffect, useId, useMemo, useReducer, useRef, useState } from 'react';
import { b64uToBytes, formatTrackingCode } from '@vs/crypto';
import { ElectionIdSchema } from '@vs/shared';
import {
  AbortedError,
  auditPrepared,
  BROWSER_RETRY,
  buildCastRequest,
  buildReceipt,
  buildSpoilRequest,
  castChallengeFor,
  castToAllTiers,
  checkVote,
  completeBallots,
  createVotingKey,
  federalElectionState,
  fetchMyBallot,
  loadBallotContext,
  postSpoiled,
  prepareBallot,
  receiptFileName,
  receiptJson,
  spoilChallengeFor,
  TierCallError,
  type BallotContext,
  type PreparedBallot,
  type TierLine,
  type TierRole,
  type VotingClientEnv,
} from '@vs/voting-client';
import { useApp } from '../app-context.js';
import {
  Alert,
  AsyncButton,
  CopyButton,
  ErrorAlert,
  NotDeployedNotice,
  PageTitle,
  formatTime,
  useFocusOnChange,
  useTierDeployed,
} from '../components.js';
import { ConfirmationLines } from '../components/ConfirmationLines.js';
import { SecurityChecklist } from '../components/SecurityChecklist.js';
import {
  allConfirmedText,
  ballotFlowReducer,
  BLOCKED_TEXT,
  canRevote,
  initialBallotFlow,
  loadFailure,
  readyKeyId,
  ROLES,
  securityChecklist,
  sendingSpoilLines,
  spoilLineText,
  stepHeading,
  waitingLines,
  withCreatedKey,
  withMyBallot,
  type BallotFlowAction,
  type BallotFlowState,
} from '../lib/ballot-flow.js';
import { checkLineBad, checkLineText } from '../lib/check-vote.js';
import { describeError } from '../lib/messages.js';
import { fixedDelay } from '../lib/polling.js';
import { checkVotePath, PAGE_PATHS, signInPath } from '../lib/routes.js';
import { countyChoices, countyName, stateNameOfCounty } from '../lib/tiers.js';
import { isPasskeyNotAllowed, tierLineLabels, votingEnv, webRpId } from '../lib/voting.js';
import { createVotingPasskey, passkeysSupported, signWithVotingKey } from '../lib/webauthn.js';
import { Link, useLocation } from '../router.js';
import { usePolling } from '../use-polling.js';
import { useSession } from '../use-session.js';

const KEY_WAIT_POLL_MS = 2000;

const NOT_ALLOWED_TEXT =
  'The voting passkey prompt was cancelled or timed out, or this device has no voting passkey ' +
  'for this election. Try again, or create a new voting passkey (it replaces the old one).';

export function BallotPage() {
  const { cfg } = useApp();
  const { search } = useLocation();
  const countyParam = search.get('county');
  const electionParam = search.get('election');
  const countyOk = countyChoices(cfg).some((c) => c.id === countyParam);
  const electionOk = ElectionIdSchema.safeParse(electionParam).success;

  if (!countyOk || !electionOk || countyParam === null || electionParam === null) {
    return (
      <>
        <PageTitle>Your ballot</PageTitle>
        <Alert tone="error" title="This ballot link is not valid">
          <p>
            Open your ballot from your list of open elections:{' '}
            <Link to={PAGE_PATHS['vote-sign-in']}>Already registered</Link>.
          </p>
        </Alert>
      </>
    );
  }
  return (
    <BallotForCounty
      key={`${countyParam}/${electionParam}`}
      countyId={countyParam}
      electionId={electionParam}
    />
  );
}

function BallotForCounty({ countyId, electionId }: { countyId: string; electionId: string }) {
  const deployed = useTierDeployed(countyId);
  if (!deployed) {
    return (
      <>
        <PageTitle>Your ballot</PageTitle>
        <NotDeployedNotice />
      </>
    );
  }
  if (!passkeysSupported()) {
    return (
      <>
        <PageTitle>Your ballot</PageTitle>
        <Alert tone="warning" title="Passkeys are not available">
          <p>This browser does not support passkeys, which voting needs.</p>
        </Alert>
      </>
    );
  }
  return <Ballot countyId={countyId} electionId={electionId} />;
}

function Ballot({ countyId, electionId }: { countyId: string; electionId: string }) {
  const { cfg, target } = useApp();
  const env = useMemo(() => votingEnv(cfg, target), [cfg, target]);
  const rpId = webRpId(cfg, target);
  const { session, checking, expire } = useSession(countyId, 'voter');
  // True after the first effects ran, i.e. once useSession has looked for a signed-in session.
  const [settled, setSettled] = useState(false);
  useEffect(() => setSettled(true), []);
  const [state, dispatch] = useReducer(ballotFlowReducer, undefined, initialBallotFlow);
  const abort = useRef<AbortController>(new AbortController());
  useEffect(() => {
    const controller = new AbortController();
    abort.current = controller;
    return () => controller.abort(); // leaving the page stops every request and retry
  }, []);
  const token = session?.token ?? null;
  const names = { county: countyName(cfg, countyId), state: stateNameOfCounty(cfg, countyId) };
  const labels = tierLineLabels(cfg, countyId);
  const headingRef = useFocusOnChange<HTMLHeadingElement>(state.step);

  /**
   * No (more) session: "sign in", unless federal's verified records say voting has closed (the
   * county ended every voter session when it applied CLOSED): then say that instead, since a new
   * sign-in cannot help.
   */
  const signedOut = useCallback((): void => {
    const blocked = (reason: 'closed' | 'signed_out') =>
      dispatch({ type: 'load_failed', reason, detail: null, retryable: false });
    federalElectionState(env, electionId, abort.current.signal).then(
      (s) =>
        blocked(s === 'CLOSED' || s === 'TALLYING' || s === 'CERTIFIED' ? 'closed' : 'signed_out'),
      (err: unknown) => {
        if (!(err instanceof AbortedError)) blocked('signed_out');
      },
    );
  }, [env, electionId]);

  /** A 401 anywhere: forget the session and say so. */
  const failed = useCallback(
    (err: unknown): boolean => {
      if (err instanceof AbortedError) return true;
      if (err instanceof TierCallError && err.status === 401) {
        expire();
        signedOut();
        return true;
      }
      return false;
    },
    [expire, signedOut],
  );

  // No signed-in voter session for this county (once useSession has looked): sign in first.
  useEffect(() => {
    if (state.step === 'loading' && token === null && settled && !checking) signedOut();
  }, [state.step, token, settled, checking, signedOut]);

  // Load (and re-load after "Try again") the ballot context.
  useEffect(() => {
    if (state.step !== 'loading' || token === null) return;
    let cancelled = false;
    const signal = abort.current.signal;
    loadBallotContext(env, { countyId, electionId, token, signal }).then(
      (ctx) => {
        if (!cancelled) dispatch({ type: 'loaded', ctx });
      },
      (err: unknown) => {
        if (cancelled || err instanceof AbortedError) return;
        const f = loadFailure(err);
        if (f.reason === 'signed_out') {
          expire();
          signedOut();
          return;
        }
        dispatch({ type: 'load_failed', ...f });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [state.step, token, env, countyId, electionId, expire, signedOut]);

  const checks = securityChecklist(state, names);
  const ctx = 'ctx' in state ? state.ctx : null;

  return (
    <>
      <PageTitle>Your ballot</PageTitle>
      {ctx !== null && <BallotHeader ctx={ctx} countyName={names.county} />}
      <section className="panel ballot-step" aria-labelledby="ballot-step-title">
        <h2 id="ballot-step-title" ref={headingRef} tabIndex={-1}>
          {stepHeading(state)}
        </h2>
        <StepBody
          state={state}
          dispatch={dispatch}
          countyId={countyId}
          electionId={electionId}
          token={token}
          rpId={rpId}
          env={env}
          labels={labels}
          signal={() => abort.current.signal}
          failed={failed}
          checking={checking || !settled}
        />
      </section>
      <SecurityChecklist checks={checks} />
      <p className="hint">
        Your choice and the encryption's random numbers exist only in this page's memory. They are
        never stored in this browser or sent anywhere unencrypted; closing the page forgets them.
      </p>
    </>
  );
}

function BallotHeader({ ctx, countyName: county }: { ctx: BallotContext; countyName: string }) {
  return (
    <dl className="details ballot-header">
      <dt>Election</dt>
      <dd>
        {ctx.title} <span className="mono hint">({ctx.electionId})</span>
      </dd>
      <dt>County</dt>
      <dd>{county}</dd>
      <dt>Voting window</dt>
      <dd>
        {formatTime(ctx.opensAt)} to {formatTime(ctx.closesAt)}
      </dd>
    </dl>
  );
}

interface StepProps {
  state: BallotFlowState;
  dispatch: (a: BallotFlowAction) => void;
  countyId: string;
  electionId: string;
  token: string | null;
  rpId: string;
  env: VotingClientEnv;
  labels: Record<TierRole, string>;
  signal: () => AbortSignal;
  failed: (err: unknown) => boolean;
  checking: boolean;
}

function StepBody(p: StepProps) {
  const { state } = p;
  switch (state.step) {
    case 'loading':
      return (
        <p role="status">
          {p.checking || p.token === null
            ? 'Checking your session…'
            : "Loading your ballot and checking federal's signed manifest…"}
        </p>
      );
    case 'blocked':
      return (
        <Blocked
          state={state}
          countyId={p.countyId}
          onRetry={() => p.dispatch({ type: 'retry_load' })}
        />
      );
    case 'key':
      return <KeyStep {...p} state={state} />;
    case 'key_wait':
      return <KeyWaitStep {...p} state={state} />;
    case 'sync':
      return <SyncStep {...p} state={state} />;
    case 'previous':
      return <PreviousStep {...p} state={state} />;
    case 'choose':
      return <ChooseStep {...p} state={state} />;
    case 'review':
      return <ReviewStep {...p} state={state} />;
    case 'audited':
      return <AuditedStep {...p} state={state} />;
    case 'casting':
    case 'finished':
      return <CastStep {...p} state={state} />;
  }
}

type StateOf<K extends BallotFlowState['step']> = Extract<BallotFlowState, { step: K }>;

function Blocked({
  state,
  countyId,
  onRetry,
}: {
  state: StateOf<'blocked'>;
  countyId: string;
  onRetry: () => void;
}) {
  return (
    <>
      <Alert tone={state.reason === 'signed_out' ? 'info' : 'warning'}>
        <p>{BLOCKED_TEXT[state.reason]}</p>
        {state.detail !== null && <p className="hint">{state.detail}</p>}
      </Alert>
      <div className="actions">
        {state.retryable && (
          <button type="button" onClick={onRetry}>
            Try again
          </button>
        )}
        <Link to={signInPath(countyId)}>
          {state.reason === 'signed_out' ? 'Sign in' : 'Back to your elections'}
        </Link>
      </div>
    </>
  );
}

function KeyStep(p: StepProps & { state: StateOf<'key'> }) {
  const { state, dispatch } = p;
  const create = async (): Promise<void> => {
    if (p.token === null) return;
    const signal = p.signal();
    const who = { countyId: p.countyId, electionId: p.electionId, token: p.token, signal };
    dispatch({ type: 'key_started' });
    try {
      const created = await createVotingKey(p.env, { ...who, create: createVotingPasskey });
      let next: BallotContext = state.ctx;
      try {
        next = withMyBallot(state.ctx, await fetchMyBallot(p.env, who));
      } catch (err) {
        if (err instanceof AbortedError) return;
        // The county accepted the key; the list is refreshed later.
      }
      dispatch({
        type: 'key_created',
        credentialId: created.credentialId,
        ready: created.ready,
        ctx: withCreatedKey(next, created),
      });
    } catch (err) {
      if (p.failed(err)) return;
      dispatch({ type: 'key_failed', message: describeError(err) });
    }
  };
  return (
    <>
      <p>
        {state.mode === 'create'
          ? 'Before your first ballot in this election, create a voting passkey.'
          : 'A new voting passkey replaces your old one for this election: the old one stops working.'}{' '}
        It is separate from the passkey you sign in with: your county stores its public key only
        under your anonymous alias, in the election's roster, and never next to your name. The
        roster change is signed onto your county's public board and sent to the state and federal
        databases before the passkey counts.
      </p>
      <p className="hint">
        Your device names it "Vote key · {state.ctx.title}". You can create at most{' '}
        {state.ctx.votingKeysLeft} more for this election.
      </p>
      <div aria-live="polite">
        <ErrorAlert message={state.error} />
      </div>
      <div className="actions">
        <AsyncButton onClick={create} busyLabel="Waiting for your device…" disabled={state.busy}>
          {state.mode === 'create' ? 'Create my voting passkey' : 'Create a new voting passkey'}
        </AsyncButton>
      </div>
    </>
  );
}

function KeyWaitStep(p: StepProps & { state: StateOf<'key_wait'> }) {
  const { state, dispatch } = p;
  const [problem, setProblem] = useState<string | null>(null);
  usePolling(async (isCurrent) => {
    if (p.token === null) return { ok: false, running: false };
    try {
      const my = await fetchMyBallot(p.env, {
        countyId: p.countyId,
        electionId: p.electionId,
        token: p.token,
        signal: p.signal(),
      });
      if (!isCurrent()) return { ok: true, running: true };
      setProblem(null);
      if (my.votingKeys.some((k) => k.credentialId === state.credentialId && k.ready)) {
        dispatch({ type: 'key_ready', ctx: withMyBallot(state.ctx, my) });
      }
      return { ok: true, running: true };
    } catch (err) {
      if (!p.failed(err) && isCurrent()) setProblem(describeError(err));
      return { ok: false, running: true };
    }
  }, fixedDelay(KEY_WAIT_POLL_MS));
  return (
    <>
      <p role="status">
        Your county stored your voting passkey and signed it onto its public board. Waiting for the
        state and federal databases to store it too (your county retries this automatically; checked
        every 2 seconds while this page is visible)…
      </p>
      <div aria-live="polite">
        <ErrorAlert message={problem} />
      </div>
    </>
  );
}

function SyncStep(p: StepProps & { state: StateOf<'sync'> }) {
  const { state, dispatch } = p;
  const failedRun = state.error !== null;
  const lagging = state.lagging.map((r) => p.labels[r]).join(' and ');
  // Runs when the step opens and again after "Try again" (sync_retry clears the error).
  useEffect(() => {
    if (failedRun) return;
    let cancelled = false;
    // Its own controller (also stopped when the page is left), so a re-run never overlaps it.
    const local = new AbortController();
    const outer = p.signal();
    const stop = (): void => local.abort();
    outer.addEventListener('abort', stop, { once: true });
    completeBallots(p.env, {
      electionId: state.ctx.electionId,
      countyId: state.ctx.countyId,
      alias: state.ctx.alias,
      tiers: state.ctx.tiers,
      newest: state.ctx.tierNewest,
      schedule: BROWSER_RETRY,
      signal: local.signal,
      onCast: (seq, lines) =>
        dispatch({ type: 'sync_progress', seq, lines: lines as Record<TierRole, TierLine> }),
    }).then(
      () => {
        if (!cancelled) dispatch({ type: 'synced' });
      },
      (err: unknown) => {
        if (cancelled || err instanceof AbortedError) return;
        dispatch({ type: 'sync_failed', message: describeError(err) });
      },
    );
    return () => {
      cancelled = true;
      local.abort();
      outer.removeEventListener('abort', stop);
    };
  }, [failedRun]);
  return (
    <>
      <p>
        Your ballot #{state.seq} is stored at some databases but not yet at {lagging}. Before you
        can do anything else, this page finishes it: it fetches that exact signed ballot from a
        database that holds it and sends it, unchanged, to all three. A new ballot with the same
        number would look like two different votes from you.
      </p>
      <p className="hint">
        Nothing is decrypted or changed: each database checks your voting passkey's signature on the
        ballot again, exactly as when you cast it.
      </p>
      {state.resending !== null && (
        <ConfirmationLines
          lines={state.resending.lines}
          labels={p.labels}
          choiceLabel={`ballot #${state.resending.seq}`}
        />
      )}
      <div aria-live="polite">
        <ErrorAlert message={state.error} />
      </div>
      {failedRun && (
        <div className="actions">
          <button type="button" onClick={() => dispatch({ type: 'sync_retry' })}>
            Try again
          </button>
          <Link to={checkVotePath(p.countyId)}>Check my vote</Link>
        </div>
      )}
    </>
  );
}

function trackingCodeOf(tc: string): string {
  try {
    return formatTrackingCode(b64uToBytes(tc, 32));
  } catch {
    return tc;
  }
}

function PreviousStep(p: StepProps & { state: StateOf<'previous'> }) {
  const { state, dispatch } = p;
  const [error, setError] = useState<string | null>(null);
  const runCheck = async (): Promise<void> => {
    setError(null);
    dispatch({ type: 'previous_checking' });
    try {
      const check = await checkVote(p.env, {
        countyId: p.countyId,
        tc: state.last.tc,
        signal: p.signal(),
      });
      dispatch({ type: 'previous_checked', check });
    } catch (err) {
      if (err instanceof AbortedError) return;
      setError(describeError(err));
    }
  };
  // Check my vote runs once when this step opens (the button runs it again).
  const runRef = useRef(runCheck);
  runRef.current = runCheck;
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void runRef.current();
  }, []);

  const revote = async (): Promise<void> => {
    if (p.token === null) return;
    setError(null);
    try {
      const my = await fetchMyBallot(p.env, {
        countyId: p.countyId,
        electionId: p.electionId,
        token: p.token,
        signal: p.signal(),
      });
      dispatch({ type: 'start_revote', ctx: withMyBallot(state.ctx, my) });
    } catch (err) {
      if (!p.failed(err)) setError(describeError(err));
    }
  };

  return (
    <>
      <p>
        Your county holds a ballot of yours for this election (ballot #{state.last.seq}). Its
        tracking code:
      </p>
      <p>
        <code className="tracking-code">{trackingCodeOf(state.last.tc)}</code>
      </p>
      <p className="hint">
        Your choice is not shown: it was never stored anywhere but the encrypted ballot.
      </p>
      <h3>Check my vote</h3>
      {state.check === null ? (
        <p role="status">Asking the county, state and federal what they hold…</p>
      ) : (
        <ul className="plain-list confirmation-lines" aria-live="polite">
          {ROLES.map((r) => {
            const line = state.check![r];
            return (
              <li
                key={r}
                className={`confirmation-line${checkLineBad(line) ? ' confirmation-bad' : ''}`}
              >
                {checkLineText(line, p.labels[r])}
              </li>
            );
          })}
        </ul>
      )}
      <div aria-live="polite">
        <ErrorAlert message={error} />
      </div>
      {!canRevote(state) && state.check !== null && (
        <p className="hint">
          You can change your vote once all three databases list this ballot as your current one.
        </p>
      )}
      <div className="actions">
        <AsyncButton onClick={revote} busyLabel="Loading…" disabled={!canRevote(state)}>
          Change my vote
        </AsyncButton>
        <AsyncButton
          className="button-secondary"
          onClick={runCheck}
          busyLabel="Checking…"
          disabled={state.checking}
        >
          Check again
        </AsyncButton>
        <Link to={checkVotePath(p.countyId)}>Check my vote page</Link>
      </div>
    </>
  );
}

function ChooseStep(p: StepProps & { state: StateOf<'choose'> }) {
  const { state, dispatch } = p;
  const id = useId();
  const encrypt = async (): Promise<void> => {
    // Let "Encrypting…" render before the proofs take the main thread for a moment.
    await new Promise((r) => setTimeout(r, 0));
    try {
      const prepared = prepareBallot(state.ctx, { seq: state.seq, choices: state.choices });
      dispatch({ type: 'encrypted', prepared });
    } catch (err) {
      dispatch({ type: 'encrypt_failed', message: describeError(err) });
    }
  };
  const complete = state.ctx.contests.every((c) => state.choices[c.contestId] !== undefined);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
      }}
    >
      {state.seq > 1 && (
        <p>
          This is ballot #{state.seq}. Casting it replaces your earlier ballot: only your newest
          ballot counts.
        </p>
      )}
      {state.ctx.contests.map((c) => (
        <fieldset key={c.contestId} className="choice">
          <legend>{c.title}</legend>
          {c.options.map((o) => {
            const inputId = `${id}-${c.contestId}-${o.optionId}`;
            return (
              <div key={o.optionId} className="radio">
                <input
                  type="radio"
                  id={inputId}
                  name={`${id}-${c.contestId}`}
                  value={o.optionId}
                  checked={state.choices[c.contestId] === o.optionId}
                  onChange={() =>
                    dispatch({ type: 'choose', contestId: c.contestId, optionId: o.optionId })
                  }
                />
                <label htmlFor={inputId}>{o.label}</label>
              </div>
            );
          })}
        </fieldset>
      ))}
      <p className="hint">
        Next, this page encrypts your choice with the election key (ElGamal on ristretto255) and
        adds proofs that each option is 0 or 1 and that exactly one is chosen, then shows your
        tracking code. Nothing is sent yet.
      </p>
      <div aria-live="polite">
        <ErrorAlert message={state.error} />
      </div>
      <div className="actions">
        <AsyncButton onClick={encrypt} busyLabel="Encrypting…" disabled={!complete}>
          Encrypt my ballot
        </AsyncButton>
      </div>
    </form>
  );
}

function ReviewStep(p: StepProps & { state: StateOf<'review'> }) {
  const { state, dispatch } = p;
  const prepared: PreparedBallot = state.prepared;
  const options = state.ctx.contests.reduce((n, c) => n + c.options.length, 0);

  const cast = async (): Promise<void> => {
    const keyId = readyKeyId(state.ctx);
    if (keyId === null) {
      dispatch({ type: 'sign_failed', message: NOT_ALLOWED_TEXT, keyMissing: true });
      return;
    }
    dispatch({ type: 'sign_started' });
    let request;
    try {
      const assertion = await signWithVotingKey({
        challenge: castChallengeFor(prepared),
        rpId: p.rpId,
        allowCredentialIds: [keyId],
      });
      request = buildCastRequest(prepared, assertion);
    } catch (err) {
      const missing = isPasskeyNotAllowed(err);
      dispatch({
        type: 'sign_failed',
        message: missing ? NOT_ALLOWED_TEXT : describeError(err),
        keyMissing: missing,
      });
      return;
    }
    const lines = waitingLines(state.ctx.tiers);
    dispatch({ type: 'cast_started', lines });
    try {
      const outcome = await castToAllTiers(p.env, request, {
        schedule: BROWSER_RETRY,
        signal: p.signal(),
        onUpdate: (l) =>
          dispatch({ type: 'cast_progress', lines: l as Record<TierRole, TierLine> }),
      });
      let receipt = null;
      if (outcome.allConfirmed) {
        try {
          receipt = buildReceipt(
            {
              electionId: prepared.electionId,
              countyId: prepared.countyId,
              alias: prepared.alias,
              seq: prepared.seq,
              tc: prepared.tc,
              trackingCode: prepared.trackingCode,
            },
            outcome.lines,
            new Date(),
          );
        } catch {
          receipt = null;
        }
      }
      dispatch({
        type: 'cast_finished',
        lines: outcome.lines,
        reports: outcome.reports,
        receipt,
      });
    } catch {
      // Only an abort ends a cast early (leaving the page): nothing is left to show.
    }
  };

  const audit = async (): Promise<void> => {
    // The spoil is signed by the voting passkey first (only this voter can spoil this ballot),
    // then the randomness is revealed in this page and the signed spoil goes to all three.
    const keyId = readyKeyId(state.ctx);
    if (keyId === null) {
      dispatch({ type: 'sign_failed', message: NOT_ALLOWED_TEXT, keyMissing: true });
      return;
    }
    dispatch({ type: 'sign_started' });
    let spoil;
    try {
      const assertion = await signWithVotingKey({
        challenge: spoilChallengeFor(prepared),
        rpId: p.rpId,
        allowCredentialIds: [keyId],
      });
      spoil = buildSpoilRequest(prepared, assertion);
    } catch (err) {
      const missing = isPasskeyNotAllowed(err);
      dispatch({
        type: 'sign_failed',
        message: missing ? NOT_ALLOWED_TEXT : describeError(err),
        keyMissing: missing,
      });
      return;
    }
    const outcome = auditPrepared(state.ctx, prepared);
    dispatch({ type: 'audit_done', audit: outcome, spoil: sendingSpoilLines(state.ctx.tiers) });
    try {
      const final = await postSpoiled(p.env, spoil, {
        schedule: BROWSER_RETRY,
        signal: p.signal(),
        onUpdate: (spoil) => dispatch({ type: 'spoil_progress', spoil: { ...spoil } }),
      });
      dispatch({ type: 'spoil_progress', spoil: final });
    } catch {
      // Only an abort ends the spoil posts early (leaving the page).
    }
  };

  return (
    <>
      <Alert tone="success" title="Encrypted in this browser">
        <p>
          Your choice is now {options} ElGamal ciphertexts under the election key, with a proof for
          each option (it encrypts 0 or 1) and one per contest (exactly one option chosen). The
          tracking code is the SHA-256 hash of this encrypted ballot.
        </p>
      </Alert>
      <p>Your tracking code (ballot #{state.seq}):</p>
      <p className="tracking-code-row">
        <code className="tracking-code">{prepared.trackingCode}</code>{' '}
        <CopyButton text={prepared.trackingCode} label="Copy tracking code" />
      </p>
      <p>
        Write it down or copy it. Then either <strong>cast</strong> this ballot, or{' '}
        <strong>audit</strong> it: an audit reveals the encryption's random numbers so this page can
        prove the ciphertexts really hold your choice. An audited ballot is spoiled (never counted)
        and you get a fresh encryption to cast.
      </p>
      {state.keyMissing && (
        <Alert tone="warning" title="Your voting passkey was not used">
          <p>{state.error}</p>
        </Alert>
      )}
      {!state.keyMissing && (
        <div aria-live="polite">
          <ErrorAlert message={state.error} />
        </div>
      )}
      <div className="actions">
        <AsyncButton
          onClick={cast}
          busyLabel="Waiting for your voting passkey…"
          disabled={state.signing}
        >
          Cast this ballot
        </AsyncButton>
        <AsyncButton
          className="button-secondary"
          onClick={audit}
          busyLabel="Waiting for your voting passkey…"
          disabled={state.signing}
        >
          Audit (spoil) this ballot
        </AsyncButton>
        {state.keyMissing && (
          <button
            type="button"
            className="button-secondary"
            onClick={() => dispatch({ type: 'replace_key' })}
          >
            Create a new voting passkey (replaces the old one)
          </button>
        )}
      </div>
      <p className="hint">
        Cast: your voting passkey signs the election, your alias, the ballot number and this
        tracking code; the identical signed ballot goes to {p.labels.county}, {p.labels.state} and{' '}
        {p.labels.federal} at the same time. Audit: your voting passkey signs the spoil first, so
        nobody but you can spoil your ballots.
      </p>
    </>
  );
}

function AuditedStep(p: StepProps & { state: StateOf<'audited'> }) {
  const { state, dispatch } = p;
  const { audit } = state;
  const again = async (): Promise<void> => {
    await new Promise((r) => setTimeout(r, 0));
    try {
      const prepared = prepareBallot(state.ctx, { seq: state.seq, choices: state.choices });
      dispatch({ type: 'reencrypted', prepared });
    } catch (err) {
      dispatch({ type: 'change_choice' });
      dispatch({ type: 'encrypt_failed', message: describeError(err) });
    }
  };
  const said = audit.contests.map((c) => c.chosenLabel ?? '(nothing)').join('; ');
  return (
    <>
      {audit.ok ? (
        <Alert tone="success" title={`The ballot really said ${said}`}>
          <p>
            With the revealed random numbers this page re-computed every ciphertext and the tracking
            code {audit.trackingCode}: they match the ballot it showed you, and it encrypts exactly
            your choice.
          </p>
        </Alert>
      ) : (
        <Alert tone="error" title="The audit failed">
          <p>
            The encrypted ballot does not match your choice ({audit.reason}). Do not cast a ballot
            from this device; report it.
          </p>
        </Alert>
      )}
      {audit.contests.map((c) => (
        <div key={c.contestId} className="table-wrap">
          <table className="data-table">
            <caption>{c.title}: the revealed values</caption>
            <thead>
              <tr>
                <th scope="col">Option</th>
                <th scope="col">Encrypted value (1 = chosen)</th>
              </tr>
            </thead>
            <tbody>
              {c.options.map((o) => (
                <tr key={o.optionId}>
                  <th scope="row">{o.label}</th>
                  <td>{o.m}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
      <h3>Spoiled at all three databases</h3>
      <p className="hint">
        The spoil is signed by your voting passkey and carries the encrypted ballot and its tracking
        code, never the random numbers. Each database checks your signature, so only you can spoil
        your ballots, and this one can never be cast by anyone.
      </p>
      <ul className="plain-list confirmation-lines" aria-live="polite">
        {ROLES.map((r) => {
          const line = state.spoil[r];
          const bad = line.state === 'refused' || line.state === 'gave_up';
          return (
            <li key={r} className={`confirmation-line${bad ? ' confirmation-bad' : ''}`}>
              {p.labels[r]} - {spoilLineText(line)}
            </li>
          );
        })}
      </ul>
      <div className="actions">
        <AsyncButton onClick={again} busyLabel="Encrypting…">
          Encrypt again
        </AsyncButton>
        <button
          type="button"
          className="button-secondary"
          onClick={() => dispatch({ type: 'change_choice' })}
        >
          Change my choice
        </button>
      </div>
      <p className="hint">Encrypt again uses fresh random numbers, so the tracking code changes.</p>
    </>
  );
}

function CastStep(p: StepProps & { state: StateOf<'casting'> | StateOf<'finished'> }) {
  const { state, dispatch } = p;
  const [error, setError] = useState<string | null>(null);
  const allText = allConfirmedText(state);
  const finished = state.step === 'finished' ? state : null;

  const download = () => {
    if (finished?.receipt == null) return;
    const blob = new Blob([receiptJson(finished.receipt)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = receiptFileName(finished.receipt);
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  const revote = async (): Promise<void> => {
    if (p.token === null || finished === null) return;
    setError(null);
    try {
      const my = await fetchMyBallot(p.env, {
        countyId: p.countyId,
        electionId: p.electionId,
        token: p.token,
        signal: p.signal(),
      });
      const next = withMyBallot(finished.ctx, my);
      if (next.nextSeq !== finished.cast.seq + 1) {
        setError('Your county does not list this ballot as your newest one yet. Try again soon.');
        return;
      }
      dispatch({ type: 'start_revote', ctx: next });
    } catch (err) {
      if (!p.failed(err)) setError(describeError(err));
    }
  };

  return (
    <>
      <p>
        Tracking code (ballot #{state.cast.seq}):{' '}
        <code className="tracking-code">{state.cast.trackingCode}</code>
      </p>
      {state.step === 'casting' && (
        <p className="hint" role="status">
          Keep this page open: a database that does not answer is retried automatically with the
          same signed ballot.
        </p>
      )}
      <ConfirmationLines
        lines={state.lines}
        labels={p.labels}
        choiceLabel={state.cast.choiceLabel}
        reports={finished?.reports ?? []}
      />
      <div aria-live="polite">
        {allText !== null && (
          <Alert tone="success" title={allText}>
            <p>
              Each database signed a confirmation naming your tracking code, and each signature
              verified in this browser against that database's key built into this site.
            </p>
          </Alert>
        )}
        {finished !== null && allText === null && (
          <Alert tone="error" title="Not every database confirmed your ballot">
            <p>
              A wrong confirmation was reported to the databases that confirmed (they record it as
              an alert when they can prove it). Use Check my vote, and ask an election official.
            </p>
          </Alert>
        )}
        <ErrorAlert message={error} />
      </div>
      {finished !== null && (
        <>
          {finished.receipt !== null && (
            <p className="hint">
              The receipt holds the tracking code and the three signed confirmations, never your
              choice. With it, Check my vote works without signing in.
            </p>
          )}
          <div className="actions">
            {finished.receipt !== null && (
              <button type="button" onClick={download}>
                Download my receipt
              </button>
            )}
            <Link to={checkVotePath(p.countyId)}>Check my vote</Link>
            <AsyncButton
              className="button-secondary"
              onClick={revote}
              busyLabel="Loading…"
              disabled={!canRevote(state)}
            >
              Change my vote
            </AsyncButton>
          </div>
        </>
      )}
    </>
  );
}
