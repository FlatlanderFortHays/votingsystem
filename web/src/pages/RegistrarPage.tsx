import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import {
  RegistrarRejectReasonSchema,
  type EnrollmentCodeIssue,
  type RegistrarActionResponse,
  type RegistrarApplication,
  type RegistrarQueue,
  type RegistrarRejectReason,
} from '@vs/shared';
import { useApp } from '../app-context.js';
import {
  Alert,
  AsyncButton,
  CountySelect,
  ErrorAlert,
  NotDeployedNotice,
  PageTitle,
  formatTime,
  useCounty,
  useNow,
  useTierDeployed,
} from '../components.js';
import { Link } from '../router.js';
import {
  describeError,
  isSessionEnded,
  reasonText,
  STATUS_EXPLANATIONS,
  STATUS_LABELS,
} from '../lib/messages.js';
import { PAGE_PATHS, signInPath, staffEnrollPath } from '../lib/routes.js';
import { codeTimeLeft } from '../lib/codes.js';
import { REGISTRAR_LONG_CODE_NOTE } from '../lib/passphrase.js';
import { countyName } from '../lib/tiers.js';
import { passkeysSupported } from '../lib/webauthn.js';
import { useSession, type ActiveSession } from '../use-session.js';

const REJECT_LABELS: Record<RegistrarRejectReason, string> = {
  identity_not_verified: 'Identity not verified',
  not_eligible: 'Not eligible',
  duplicate_application: 'Duplicate application',
  other: 'Other',
};

export function RegistrarPage() {
  const { cfg } = useApp();
  const [countyId, setCountyId] = useCounty();
  const deployed = useTierDeployed(countyId);
  const { session, checking, ended, signIn, signOut, expire } = useSession(countyId, 'registrar');
  const [error, setError] = useState<string | null>(null);
  const [voterNotice, setVoterNotice] = useState(false);

  useEffect(() => {
    setError(null);
    setVoterNotice(false);
  }, [countyId]);

  const doSignIn = async () => {
    setError(null);
    setVoterNotice(false);
    try {
      const result = await signIn();
      if (result.session.role !== 'registrar') setVoterNotice(true);
    } catch (err) {
      setError(describeError(err));
    }
  };

  return (
    <>
      <PageTitle>County registrar</PageTitle>
      <CountySelect value={countyId} onChange={setCountyId} disabled={session !== null} />
      {!deployed ? (
        <NotDeployedNotice />
      ) : session !== null ? (
        <>
          <p className="hint">
            In this demo a simulated registrar approves applications from the website automatically
            within seconds, so new applications rarely wait here; its decisions show among the
            recent ones.
          </p>
          <RegistrarConsole
            countyId={countyId}
            session={session}
            onSignOut={signOut}
            onSessionEnded={expire}
          />
        </>
      ) : checking ? (
        <p role="status">Checking your session…</p>
      ) : !passkeysSupported() ? (
        <Alert tone="warning" title="Passkeys are not available">
          <p>This browser does not support passkeys.</p>
        </Alert>
      ) : (
        <section className="panel">
          <p>
            Sign in with your registrar passkey for {countyName(cfg, countyId)}. The first registrar
            of a county gets a one-time code from <code>npm run admin:bootstrap</code>, or from
            Become a registrar under <Link to={PAGE_PATHS['manage-dev']}>Staff roles</Link>, and
            creates a passkey on the <Link to={staffEnrollPath(countyId)}>staff enroll page</Link>.
          </p>
          {ended && (
            <Alert tone="info">
              <p>Your session ended. Please sign in again.</p>
            </Alert>
          )}
          {voterNotice && (
            <Alert tone="warning" title="Not a registrar passkey">
              <p>
                That passkey belongs to a voter account, which cannot use the registrar tools.{' '}
                <Link to={signInPath(countyId)}>Go to voter sign-in</Link>.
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
        </section>
      )}
    </>
  );
}

type ActionKind = 'approve' | 'reject' | 'code' | 'recovery';
interface ActionResult {
  kind: ActionKind;
  response: RegistrarActionResponse;
}

function RegistrarConsole({
  countyId,
  session,
  onSignOut,
  onSessionEnded,
}: {
  countyId: string;
  session: ActiveSession;
  onSignOut: () => Promise<void>;
  onSessionEnded: () => void;
}) {
  const { api } = useApp();
  const [queue, setQueue] = useState<RegistrarQueue | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ActionResult | null>(null);
  const [recoveryFor, setRecoveryFor] = useState<RegistrarApplication | null>(null);
  const resultRef = useRef<HTMLDivElement>(null);

  const handle = useCallback(
    (err: unknown) => {
      if (isSessionEnded(err)) onSessionEnded();
      else setError(describeError(err));
    },
    [onSessionEnded],
  );

  const refresh = useCallback(async () => {
    try {
      setQueue(await api.registrarQueue(countyId, session.token));
    } catch (err) {
      handle(err);
    }
  }, [api, countyId, session.token, handle]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const act = async (kind: ActionKind, run: () => Promise<RegistrarActionResponse>) => {
    setError(null);
    try {
      const response = await run();
      setResult({ kind, response });
      window.requestAnimationFrame(() => resultRef.current?.focus());
    } catch (err) {
      handle(err);
    }
    await refresh();
  };

  const token = session.token;
  const approve = (a: RegistrarApplication) =>
    act('approve', () => api.approve(countyId, token, a.applicationId));
  const reject = (a: RegistrarApplication, reason: RegistrarRejectReason) =>
    act('reject', () => api.reject(countyId, token, a.applicationId, reason));
  const issueCode = (a: RegistrarApplication) =>
    act('code', () => api.issueEnrollmentCode(countyId, token, a.applicationId));
  const recover = (a: RegistrarApplication) =>
    act('recovery', () => api.recovery(countyId, token, a.applicationId));

  return (
    <>
      <div className="toolbar">
        <p>
          Signed in as registrar <span className="mono">{session.view.label}</span>
        </p>
        <div className="actions">
          <AsyncButton className="button-secondary" onClick={refresh} busyLabel="Refreshing…">
            Refresh
          </AsyncButton>
          <AsyncButton className="button-secondary" onClick={onSignOut} busyLabel="Signing out…">
            Sign out
          </AsyncButton>
        </div>
      </div>

      <div aria-live="polite">
        <ErrorAlert message={error} />
      </div>
      {result !== null && (
        <div ref={resultRef} tabIndex={-1} className="result-focus">
          <ActionResultPanel result={result} onDismiss={() => setResult(null)} />
        </div>
      )}

      <section aria-labelledby="queue-title">
        <h2 id="queue-title">Waiting for a decision</h2>
        {queue === null ? (
          error === null && <p role="status">Loading…</p>
        ) : queue.submitted.length === 0 ? (
          <p>No applications are waiting.</p>
        ) : (
          <ul className="plain-list">
            {queue.submitted.map((a) => (
              <li key={a.applicationId}>
                <SubmittedCard application={a} onApprove={approve} onReject={reject} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="recent-title">
        <h2 id="recent-title">Recent</h2>
        {queue === null ? null : queue.recent.length === 0 ? (
          <p>No decided applications yet.</p>
        ) : (
          <ul className="plain-list">
            {queue.recent.map((a) => (
              <li key={a.applicationId}>
                <RecentRow
                  application={a}
                  onIssueCode={issueCode}
                  onRecovery={(app) => setRecoveryFor(app)}
                />
              </li>
            ))}
          </ul>
        )}
      </section>

      <RecoveryDialog
        application={recoveryFor}
        onCancel={() => setRecoveryFor(null)}
        onConfirm={async (a) => {
          setRecoveryFor(null);
          await recover(a);
        }}
      />
    </>
  );
}

function IdentityDetails({ application }: { application: RegistrarApplication }) {
  const i = application.identity;
  return (
    <dl className="details identity">
      <dt>Name</dt>
      <dd>
        {i.givenName} {i.familyName}
      </dd>
      <dt>Date of birth</dt>
      <dd>{i.dateOfBirth}</dd>
      <dt>Address</dt>
      <dd>
        {i.addressLine1}, {i.city} {i.postalCode}
      </dd>
      <dt>Driver licence</dt>
      <dd className="mono">{i.licenceNumber}</dd>
      <dt>SSN (last 4)</dt>
      <dd className="mono">{i.ssn4}</dd>
    </dl>
  );
}

function SubmittedCard({
  application,
  onApprove,
  onReject,
}: {
  application: RegistrarApplication;
  onApprove: (a: RegistrarApplication) => Promise<void>;
  onReject: (a: RegistrarApplication, reason: RegistrarRejectReason) => Promise<void>;
}) {
  const id = useId();
  const [reason, setReason] = useState<RegistrarRejectReason>('identity_not_verified');
  return (
    <article className="card application" aria-labelledby={`${id}-name`}>
      <h3 id={`${id}-name`}>
        {application.identity.givenName} {application.identity.familyName}
      </h3>
      <p className="hint">
        Submitted {formatTime(application.submittedAt)} · application{' '}
        <span className="mono">{application.applicationId.slice(0, 8)}…</span>
      </p>
      <p className="hint">Check these details against the applicant's ID in person.</p>
      <IdentityDetails application={application} />
      <div className="actions">
        <AsyncButton onClick={() => onApprove(application)} busyLabel="Approving…">
          Approve
        </AsyncButton>
        <div className="inline-fields">
          <label className="visually-hidden" htmlFor={`${id}-reason`}>
            Reject reason
          </label>
          <select
            id={`${id}-reason`}
            value={reason}
            onChange={(e) => setReason(RegistrarRejectReasonSchema.parse(e.target.value))}
          >
            {RegistrarRejectReasonSchema.options.map((r) => (
              <option key={r} value={r}>
                {REJECT_LABELS[r]}
              </option>
            ))}
          </select>
          <AsyncButton
            className="button-danger"
            onClick={() => onReject(application, reason)}
            busyLabel="Rejecting…"
          >
            Reject
          </AsyncButton>
        </div>
      </div>
    </article>
  );
}

function RecentRow({
  application: a,
  onIssueCode,
  onRecovery,
}: {
  application: RegistrarApplication;
  onIssueCode: (a: RegistrarApplication) => Promise<void>;
  onRecovery: (a: RegistrarApplication) => void;
}) {
  const now = useNow(15_000);
  const reason = reasonText(a.reason);
  const codeActive =
    a.enrollment.activeCodeExpiresAt !== null && Date.parse(a.enrollment.activeCodeExpiresAt) > now;
  const canIssue = a.status === 'registered' && a.enrollment.activePasskeys === 0;
  // A voter held for review keeps passkeys enrolled while registered; they can still be revoked.
  const enrolledStatus = a.status === 'registered' || a.status === 'pending_review';
  const canRecover = enrolledStatus && a.enrollment.activePasskeys > 0;
  return (
    <article className="card recent">
      <div className="recent-head">
        <h3>
          {a.identity.givenName} {a.identity.familyName}
        </h3>
        <span className={`badge badge-${a.status}`}>{STATUS_LABELS[a.status]}</span>
      </div>
      <dl className="details">
        {reason !== null && (
          <>
            <dt>Reason</dt>
            <dd>{reason}</dd>
          </>
        )}
        <dt>Statewide id</dt>
        <dd className="mono">{a.statewideId ?? '—'}</dd>
        <dt>Updated</dt>
        <dd>{formatTime(a.updatedAt)}</dd>
        {enrolledStatus && (
          <>
            <dt>Passkeys</dt>
            <dd>
              {a.enrollment.activePasskeys}
              {codeActive && a.enrollment.activeCodeExpiresAt !== null && (
                <> · enrollment code valid until {formatTime(a.enrollment.activeCodeExpiresAt)}</>
              )}
            </dd>
          </>
        )}
      </dl>
      {(canIssue || canRecover) && (
        <div className="actions">
          {canIssue && (
            <AsyncButton
              className="button-secondary"
              onClick={() => onIssueCode(a)}
              busyLabel="Issuing…"
            >
              {codeActive ? 'Issue a new enrollment code' : 'Issue enrollment code'}
            </AsyncButton>
          )}
          {canRecover && (
            <button type="button" className="button-secondary" onClick={() => onRecovery(a)}>
              Passkey recovery
            </button>
          )}
        </div>
      )}
    </article>
  );
}

function ActionResultPanel({ result, onDismiss }: { result: ActionResult; onDismiss: () => void }) {
  const { application: a, enrollmentCode, stateContacted } = result.response;
  const name = `${a.identity.givenName} ${a.identity.familyName}`;
  const reason = reasonText(a.reason);

  let body: ReactNode;
  if (enrollmentCode !== null) {
    body = <CodeDisplay issue={enrollmentCode} name={name} />;
  } else if (result.kind === 'recovery') {
    body = (
      <Alert tone="info" title={`${name}: passkeys revoked`}>
        <p>All of this voter's passkeys have been revoked and their sessions signed out.</p>
        <p>
          No recovery code was issued: the registration is “{STATUS_LABELS[a.status]}”, and codes
          are issued only to registered voters.
        </p>
      </Alert>
    );
  } else if (result.kind === 'approve' && a.status === 'approved' && !stateContacted) {
    body = (
      <Alert tone="warning" title={`${name}: approved, waiting for the state`}>
        <p>
          The DMV record matched, but the state could not be reached to complete the registration;
          it will be retried automatically. Refresh later and issue an enrollment code once it shows
          Registered.
        </p>
      </Alert>
    );
  } else {
    const tone = a.status === 'registered' ? 'success' : a.status === 'rejected' ? 'error' : 'info';
    body = (
      <Alert
        tone={tone === 'error' ? 'warning' : tone}
        title={`${name}: ${STATUS_LABELS[a.status]}`}
      >
        <p>{STATUS_EXPLANATIONS[a.status]}</p>
        {reason !== null && <p>Reason: {reason}</p>}
        {a.status === 'registered' && (
          <p>Use “Issue enrollment code” in the Recent list to give the voter a code.</p>
        )}
      </Alert>
    );
  }
  return (
    <section className="panel result" aria-label="Result of the last action">
      {body}
      <div className="actions">
        <button type="button" className="button-secondary" onClick={onDismiss}>
          {enrollmentCode !== null ? 'I gave the code to the voter: hide it' : 'Dismiss'}
        </button>
      </div>
    </section>
  );
}

function CodeDisplay({ issue, name }: { issue: EnrollmentCodeIssue; name: string }) {
  const now = useNow(1000);
  const remaining = Date.parse(issue.expiresAt) - now;
  const minutes = Math.max(1, Math.ceil(remaining / 60_000));
  // A 16-character code: the registration has a passphrase (a mailed letter, 14 days).
  const long = issue.code.replace(/-/g, '').length === 16;
  const title =
    issue.purpose === 'recovery'
      ? `Recovery code for ${name}`
      : issue.purpose === 'registrar_bootstrap'
        ? `Registrar code for ${name}`
        : `Enrollment code for ${name}`;
  return (
    <Alert tone="success" title={title}>
      {issue.purpose === 'recovery' && (
        <p>All of this voter's old passkeys have been revoked and their sessions signed out.</p>
      )}
      <p className="big-code" aria-label={`Code ${issue.code.split('').join(' ')}`}>
        {issue.code}
      </p>
      {long ? (
        <>
          <p>{REGISTRAR_LONG_CODE_NOTE}</p>
          <p>It works once and is shown only once.</p>
        </>
      ) : (
        <p>
          Give this code to the voter; it works once and expires in{' '}
          {remaining > 0
            ? `${minutes} minute${minutes === 1 ? '' : 's'}`
            : 'no time: it has expired'}
          . It is shown only once.
        </p>
      )}
      <p className="countdown" aria-live="off">
        Time left: <strong>{codeTimeLeft(remaining)}</strong> (until {formatTime(issue.expiresAt)})
      </p>
    </Alert>
  );
}

function RecoveryDialog({
  application,
  onCancel,
  onConfirm,
}: {
  application: RegistrarApplication | null;
  onCancel: () => void;
  onConfirm: (a: RegistrarApplication) => Promise<void>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  const [checked, setChecked] = useState(false);

  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    if (application !== null && !dialog.open) {
      setChecked(false);
      dialog.showModal();
    } else if (application === null && dialog.open) {
      dialog.close();
    }
  }, [application]);

  return (
    <dialog
      ref={ref}
      aria-labelledby={`${id}-title`}
      onCancel={(e) => {
        e.preventDefault();
        onCancel();
      }}
    >
      {application !== null && (
        <form
          method="dialog"
          onSubmit={(e) => {
            e.preventDefault();
            if (checked) void onConfirm(application);
          }}
        >
          <h2 id={`${id}-title`}>Passkey recovery</h2>
          <p>
            Recovery revokes <strong>all</strong> of {application.identity.givenName}{' '}
            {application.identity.familyName}'s passkeys, signs out their sessions and, for a
            registered voter, issues a one-time recovery code. Do this only after checking the
            voter's ID in person again.
          </p>
          <div className="checkbox">
            <input
              id={`${id}-check`}
              type="checkbox"
              checked={checked}
              onChange={(e) => setChecked(e.target.checked)}
            />
            <label htmlFor={`${id}-check`}>I re-checked this voter's ID in person</label>
          </div>
          <div className="actions">
            <button type="submit" className="button-danger" disabled={!checked}>
              {application.status === 'registered'
                ? 'Revoke passkeys and issue a recovery code'
                : 'Revoke passkeys'}
            </button>
            <button type="button" className="button-secondary" onClick={onCancel}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </dialog>
  );
}
