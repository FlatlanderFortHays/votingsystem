// The test-controls panel (DESIGN 15, 20; hosting spec 5.3), under Manage Election -> Dev options
// (site restructure A7.3): drives the simulator. Locally it is the one `npm run demo` starts
// (through the Vite /sim proxy); on the public site, built with VITE_VS_API_ORIGIN, the hosted
// demo's shared public simulator at <apiOrigin>/sim. Says "Connecting" until GET /sim/status/v4
// answers (Phase 4b; GET /sim/status stays the v3 document for older sites); on a failure it says the simulator is not answering (or, for an answer that fails the
// shared schema, that it runs another version than this site) and retries every 10 s (a 429 keeps
// the last status on screen with a "refresh paused" note instead). Polls every second while a job
// runs, else every 5 s, and only while the page is visible. The job buttons come from SIM_ACTIONS
// (Phase 4b: Simulate voting, and Close voting behind a confirmation; Phase 5 adds counting and
// cheating there); the voting summary and the Simulated registrar block show counts only. "Become a registrar" and "Become election admin" show a
// one-time bootstrap code once: it lives only in this component's state (never in a URL, storage
// or a log) and is gone when the panel unmounts.
import { useId, useMemo, useRef, useState } from 'react';
import {
  listCounties,
  type SimAccessGrant,
  type SimAutoApprove,
  type SimJobView,
  type SimStatus,
} from '@vs/shared';
import { useApp } from '../app-context.js';
import {
  Alert,
  ConfirmDialog,
  CopyButton,
  CountySelect,
  NotDeployedNotice,
  formatRemaining,
  formatTime,
  useNow,
} from '../components.js';
import { describeError } from '../lib/messages.js';
import { electionStatusPath } from '../lib/routes.js';
import {
  actionsEnabled,
  afterStatusFailure,
  autoApproveText,
  closeConfirmText,
  createSimClient,
  grantNextSteps,
  jobProgressText,
  jobResultText,
  jobRunning,
  limitsDescription,
  parseScale,
  SIM_ACTIONS,
  SIM_JOB_LABELS,
  simPollDelay,
  statusFailureNotice,
  type SimAction,
  type SimClient,
} from '../lib/sim.js';
import { countyName } from '../lib/tiers.js';
import { Link } from '../router.js';
import { usePolling } from '../use-polling.js';

export function TestControls() {
  const { target } = useApp();
  const client = useMemo(() => createSimClient({ target }), [target]);
  if (!client.available) return <NotDeployedNotice />;
  return <TestControlsPanel client={client} />;
}

type GrantRequest = { role: 'registrar'; countyId: string } | { role: 'admin' };

function TestControlsPanel({ client }: { client: SimClient }) {
  const [status, setStatus] = useState<SimStatus | null>(null);
  // True after a failed poll that left nothing on screen (until the simulator answers again).
  const [failed, setFailed] = useState(false);
  // What the last failed poll said (decides "not answering" versus "another version").
  const [failure, setFailure] = useState<unknown>(null);
  // Seconds of a 429 pause while the last status stays shown (null: refreshing normally).
  const [paused, setPaused] = useState<number | null>(null);
  const shown = useRef<SimStatus | null>(null); // the status on screen, for a failed poll
  const [error, setError] = useState<string | null>(null);
  // The newest grant, shown once. Held here (not in PanelBody) so a status poll that fails for a
  // moment does not wipe it; it still disappears when the panel unmounts.
  const [grant, setGrant] = useState<SimAccessGrant | null>(null);
  const [grantBusy, setGrantBusy] = useState(false);
  const [grantError, setGrantError] = useState<string | null>(null);

  const apply = (next: SimStatus) => {
    shown.current = next;
    setStatus(next);
    setFailed(false);
  };

  // Only the newest poll may apply its answer (a button press polls while another may be in
  // flight); polls run only while the page is visible (hosting spec 5.5).
  const pollNow = usePolling(
    async (isCurrent) => {
      try {
        const s = await client.status();
        if (isCurrent()) {
          apply(s);
          setPaused(null);
        }
        return { ok: true, running: jobRunning(s) };
      } catch (err) {
        if (isCurrent()) {
          // A 429 keeps the last status; anything else hides the panel until it answers again.
          const next = afterStatusFailure(shown.current, err);
          shown.current = next.status;
          setStatus(next.status);
          setPaused(next.pausedSeconds);
          setFailed(next.status === null);
          setFailure(err);
        }
        return { ok: false, running: false };
      }
    },
    (ok, running) => simPollDelay({ ok, running }),
    client,
  );

  const start = async (action: SimAction, scaleText: string): Promise<boolean> => {
    setError(null);
    let request = {};
    if (action === 'register') {
      const parsed = parseScale(scaleText);
      if (!parsed.ok) {
        setError(parsed.message);
        return false;
      }
      request = parsed.request;
    }
    try {
      const job = await client.start(action, request);
      setStatus((s) => (s === null ? s : { ...s, job }));
      pollNow(); // and keep polling fast while it runs
      return true;
    } catch (err) {
      setError(describeError(err));
      return false;
    }
  };

  const requestGrant = async (req: GrantRequest): Promise<void> => {
    if (grantBusy) return;
    setGrantBusy(true);
    setGrantError(null);
    setGrant(null); // a new request replaces the code shown before
    try {
      const g =
        req.role === 'registrar'
          ? await client.becomeRegistrar(req.countyId)
          : await client.becomeAdmin();
      setGrant(g);
      pollNow(); // refresh the grant counts
    } catch (err) {
      setGrantError(describeError(err));
    } finally {
      setGrantBusy(false);
    }
  };

  if (status === null) {
    const notice = statusFailureNotice(failure);
    return failed ? (
      <Alert tone="warning" title={notice.title}>
        <p>{notice.text}</p>
      </Alert>
    ) : (
      <p role="status">Connecting to the simulator…</p>
    );
  }
  return (
    <PanelBody
      status={status}
      paused={paused}
      error={error}
      onStart={start}
      access={{
        grant,
        busy: grantBusy,
        error: grantError,
        onRequest: requestGrant,
        onDismiss: () => setGrant(null),
      }}
    />
  );
}

interface AccessProps {
  grant: SimAccessGrant | null;
  busy: boolean;
  error: string | null;
  onRequest: (req: GrantRequest) => Promise<void>;
  onDismiss: () => void;
}

function PanelBody({
  status,
  paused,
  error,
  onStart,
  access,
}: {
  status: SimStatus;
  paused: number | null;
  error: string | null;
  onStart: (action: SimAction, scaleText: string) => Promise<boolean>;
  access: AccessProps;
}) {
  const { cfg } = useApp();
  const id = useId();
  const [scale, setScale] = useState('');
  const [busy, setBusy] = useState<SimAction | null>(null);
  const [confirming, setConfirming] = useState<SimAction | null>(null);
  const enabled = actionsEnabled(status) && busy === null;
  const registrarsReady = status.setup.registrars.filter((r) => r.ready).length;
  const countyNames = new Map(listCounties(cfg).map((c) => [c.id, c.name]));
  const isPublic = status.mode === 'public';

  const run = async (action: SimAction) => {
    setBusy(action);
    try {
      await onStart(action, scale);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="panel test-controls" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>Test controls</h2>
      {paused !== null && (
        <p className="hint" role="status">
          Refresh paused: too many requests from your address (other tabs, or others on the same
          network). Retrying in about {paused} seconds; what you see may be out of date.
        </p>
      )}
      {isPublic ? (
        <>
          <p className="hint">
            These buttons drive the demo's simulator on the server. They are{' '}
            <strong>shared by everyone using this demo</strong>: what you start here, every other
            visitor sees, and what they start, you see. Anyone may press them; rate limits, not a
            password, keep it usable.
          </p>
          {status.limits !== null && (
            <details className="sim-limits">
              <summary>Limits on this shared demo</summary>
              <ul>
                {limitsDescription(status.limits).map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </details>
          )}
        </>
      ) : (
        <p className="hint">
          These buttons drive the local simulator started by <code>npm run demo</code>.
        </p>
      )}

      <p>
        <strong>Simulator setup: </strong>
        {status.ready ? (
          <span className="badge badge-ok">Ready</span>
        ) : (
          <span className="badge badge-waiting">Not ready</span>
        )}{' '}
        <span className="hint">
          Admin {status.setup.admin ? 'signed in' : 'not signed in'} · registrars {registrarsReady}{' '}
          of {status.setup.registrars.length}
        </span>
      </p>

      <ul className="sim-actions">
        {SIM_ACTIONS.map((a) => (
          <li key={a.action}>
            <div className="sim-action-row">
              <button
                type="button"
                disabled={!enabled}
                aria-busy={busy === a.action}
                aria-describedby={`${id}-${a.action}`}
                onClick={() => (a.confirm ? setConfirming(a.action) : void run(a.action))}
              >
                {busy === a.action ? 'Starting…' : a.label}
              </button>
              {a.action === 'register' && (
                <span className="sim-scale">
                  <label htmlFor={`${id}-scale`}>Scale</label>
                  <input
                    id={`${id}-scale`}
                    inputMode="decimal"
                    placeholder="1"
                    value={scale}
                    size={4}
                    onChange={(e) => setScale(e.target.value)}
                  />
                </span>
              )}
            </div>
            <p className="hint" id={`${id}-${a.action}`}>
              {a.description}
            </p>
          </li>
        ))}
      </ul>
      <ConfirmDialog
        open={confirming !== null}
        title="Close voting?"
        confirmLabel="Close voting"
        onCancel={() => setConfirming(null)}
        onConfirm={() => {
          const action = confirming;
          setConfirming(null);
          if (action !== null) void run(action);
        }}
      >
        <p>{closeConfirmText(status.election?.electionId ?? null)}</p>
        <p className="hint">This cannot be undone.</p>
      </ConfirmDialog>
      {!status.ready && (
        <div className="alert alert-warning">
          <p>
            The simulator is not signed in as the election admin and every county registrar yet.
            Each button first finishes that setup, so pressing one also retries it.
          </p>
        </div>
      )}

      <div aria-live="polite">
        {error !== null && (
          <div className="alert alert-error" role="alert">
            <p>{error}</p>
          </div>
        )}
      </div>

      {status.job !== null && <JobView job={status.job} />}

      <AutoApproveView autoApprove={status.autoApprove} />

      {status.election !== null && (
        <p>
          <strong>Last randomized election: </strong>
          <Link to={electionStatusPath(status.election.electionId)}>
            <span className="mono">{status.election.electionId}</span>
          </Link>{' '}
          <span className="hint">
            ({formatTime(status.election.createdAt)};{' '}
            {status.election.includeOptional.length === 0
              ? 'no optional options'
              : `with ${status.election.includeOptional.map((r) => r.optionId).join(', ')}`}
            )
          </span>
        </p>
      )}

      {status.voting !== null && <VotingSummary voting={status.voting} />}

      {status.codesWaiting > 0 && (
        <p className="hint">
          {status.codesWaiting === 1
            ? '1 enrollment code is waiting'
            : `${status.codesWaiting} enrollment codes are waiting`}
          ; each applicant sees their own code in the Register to vote flow of the browser tab that
          applied.
        </p>
      )}

      {status.voters.length > 0 && (
        <details className="sim-voters">
          <summary>Simulated voters per county</summary>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">County</th>
                  <th scope="col">Default target</th>
                  <th scope="col">Simulated</th>
                  <th scope="col">With a passkey</th>
                </tr>
              </thead>
              <tbody>
                {status.voters.map((v) => (
                  <tr key={v.countyId}>
                    <th scope="row">{countyNames.get(v.countyId) ?? v.countyId}</th>
                    <td>{v.defaultTarget}</td>
                    <td>{v.simulated}</td>
                    <td>{v.enrolled}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}

      {status.access.available && <AccessControls status={status} access={access} />}
    </section>
  );
}

/** Become a registrar (pick a county) or the election admin: a one-time code, shown once. */
function AccessControls({ status, access }: { status: SimStatus; access: AccessProps }) {
  const { cfg } = useApp();
  const id = useId();
  const firstCounty = listCounties(cfg)[0]?.id ?? '';
  const [countyId, setCountyId] = useState(firstCounty);
  const { registrarGrants, adminGrants, remaining } = status.access;
  const none = remaining === 0;

  return (
    <section className="sim-access" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`}>Try the staff roles</h3>
      <p className="hint">
        Each button creates a new staff account and gives you its one-time code, so you can create
        your own passkey for it and use the registrar or admin pages yourself. Every action such an
        account takes is recorded under its account id.
      </p>
      <div className="sim-action-row">
        <CountySelect
          value={countyId}
          onChange={setCountyId}
          label="County"
          disabled={access.busy}
        />
        <button
          type="button"
          disabled={access.busy || none || countyId === ''}
          aria-busy={access.busy}
          onClick={() => void access.onRequest({ role: 'registrar', countyId })}
        >
          Become a registrar
        </button>
      </div>
      <div className="sim-action-row">
        <button
          type="button"
          disabled={access.busy || none}
          aria-busy={access.busy}
          onClick={() => void access.onRequest({ role: 'admin' })}
        >
          Become election admin
        </button>
      </div>
      <p className="hint">
        Handed out so far: {registrarGrants} registrar{registrarGrants === 1 ? '' : 's'},{' '}
        {adminGrants} admin{adminGrants === 1 ? '' : 's'}; {remaining} more until the demo is reset.
      </p>
      <div aria-live="polite">
        {access.error !== null && (
          <div className="alert alert-error" role="alert">
            <p>{access.error}</p>
          </div>
        )}
        {access.grant !== null && <GrantView grant={access.grant} onDismiss={access.onDismiss} />}
      </div>
    </section>
  );
}

function GrantView({ grant, onDismiss }: { grant: SimAccessGrant; onDismiss: () => void }) {
  const { cfg } = useApp();
  const now = useNow(1000);
  const left = Date.parse(grant.expiresAt) - now;
  const steps = grantNextSteps(grant);
  const who =
    grant.role === 'registrar'
      ? `a registrar of ${countyName(cfg, grant.tierId)}`
      : 'the federal election admin';
  return (
    <div className="alert alert-success" role="status">
      <p className="alert-title">You are now {who}</p>
      <p>
        Your one-time code (shown only here, only now):{' '}
        <code className="mono sim-code-value">{grant.code}</code> <CopyButton text={grant.code} />{' '}
        <span className="hint countdown">
          {left > 0 ? `expires in ${formatRemaining(left)}` : 'expired'}
        </span>
      </p>
      <p className="hint">
        Account id <span className="mono">{grant.principalId}</span>: everything this account does
        is recorded under it.
      </p>
      <p>
        <strong>Copy the code first:</strong> it is shown only here and cannot be fetched again.
      </p>
      <ol>
        <li>
          {/* A new tab (review F5): this panel, and the code, stay open here. */}
          <a {...steps.enrollLink}>Create a passkey</a> with this code
          {grant.role === 'registrar'
            ? ` (county: ${countyName(cfg, grant.tierId)})`
            : ' (federal)'}{' '}
          (opens in a new tab).
        </li>
        <li>
          Then open the{' '}
          <Link to={steps.consolePath}>
            {grant.role === 'registrar' ? 'County registrar page' : 'Election admin page'}
          </Link>{' '}
          and sign in with that passkey.
        </li>
      </ol>
      {grant.role === 'admin' && (
        <p className="hint">
          Running a key ceremony yourself on the Election admin page needs trustee key files (made
          with the trustee tool of a local checkout). Randomize election runs a whole ceremony,
          trustee keys included, for you.
        </p>
      )}
      <p>
        <button type="button" className="button-secondary" onClick={onDismiss}>
          Hide the code
        </button>
      </p>
    </div>
  );
}

/** The automatic simulated registrar: what it does and its last check (counts only). */
function AutoApproveView({ autoApprove }: { autoApprove: SimAutoApprove }) {
  const now = useNow(1000);
  const text = autoApproveText(autoApprove, now);
  return (
    <div className="sim-auto-approve">
      <h3>Simulated registrar</h3>
      <p>{text.summary}</p>
      {text.detail !== null && <p className="hint">{text.detail}</p>}
      {text.problem !== null && <p className="hint">{text.problem}</p>}
    </div>
  );
}

/** Simulate voting's progress for the newest simulator election: counts per county only. */
function VotingSummary({ voting }: { voting: NonNullable<SimStatus['voting']> }) {
  const { cfg } = useApp();
  const names = new Map(listCounties(cfg).map((c) => [c.id, c.name]));
  const voted = voting.counties.reduce((n, c) => n + c.voted, 0);
  const target = voting.counties.reduce((n, c) => n + c.target, 0);
  return (
    <details className="sim-voters">
      <summary>
        Simulated voting in <span className="mono">{voting.electionId}</span>: {voted} of {target}{' '}
        selected voters have voted
      </summary>
      <div className="table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th scope="col">County</th>
              <th scope="col">Selected (turnout)</th>
              <th scope="col">Voted (confirmed at all 3)</th>
            </tr>
          </thead>
          <tbody>
            {voting.counties.map((c) => (
              <tr key={c.countyId}>
                <th scope="row">{names.get(c.countyId) ?? c.countyId}</th>
                <td>{c.target}</td>
                <td>{c.voted}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function JobView({ job }: { job: SimJobView }) {
  const progress = jobProgressText(job);
  const result = jobResultText(job);
  const stateLabel =
    job.state === 'running' ? 'Running' : job.state === 'succeeded' ? 'Done' : 'Failed';
  return (
    <div className="sim-job" role="status">
      <p>
        <strong>{SIM_JOB_LABELS[job.kind]}</strong>{' '}
        <span
          className={`badge ${
            job.state === 'running'
              ? 'badge-waiting'
              : job.state === 'succeeded'
                ? 'badge-ok'
                : 'badge-tier-mismatch'
          }`}
        >
          {stateLabel}
        </span>{' '}
        {job.step !== '' && <span className="hint">{job.step}</span>}
      </p>
      {job.total > 0 && (
        <p className="sim-progress">
          <progress
            value={job.done}
            max={job.total}
            aria-label={`${SIM_JOB_LABELS[job.kind]} progress`}
          />{' '}
          {progress}
        </p>
      )}
      {result !== null && <p className="hint">{result}</p>}
      {job.error !== null && (
        <p className="field-error">
          {job.error.message} <span className="mono">({job.error.code})</span>
        </p>
      )}
    </div>
  );
}
