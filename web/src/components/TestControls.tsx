// The test-controls panel (DESIGN 15, 20): drives the local simulator that `npm run demo` starts.
// Shown only in dev mode and only while GET /sim/status answers; on any failure it hides itself
// and retries every 10 s. Polls every second while a job runs, else every 5 s. The buttons come
// from SIM_ACTIONS (4b/5 add voting, closing, counting and cheating there). Enrollment codes the
// simulator issued for applicants it did not create (yours) are shown here and never logged.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { listCounties, type SimJobView, type SimStatus } from '@vs/shared';
import { useApp } from '../app-context.js';
import { CopyButton, formatRemaining, formatTime, useNow } from '../components.js';
import { describeError } from '../lib/messages.js';
import {
  actionsEnabled,
  activeManualCodes,
  createSimClient,
  jobProgressText,
  jobRunning,
  parseScale,
  shortApplicationId,
  SIM_ACTIONS,
  SIM_JOB_LABELS,
  simPollDelay,
  type SimAction,
  type SimClient,
} from '../lib/sim.js';
import { Link } from '../router.js';

export function TestControls({ onJobFinished }: { onJobFinished?: () => void }) {
  const { mode } = useApp();
  const client = useMemo(() => createSimClient({ mode }), [mode]);
  if (!client.available) return null;
  return <TestControlsPanel client={client} onJobFinished={onJobFinished} />;
}

function TestControlsPanel({
  client,
  onJobFinished,
}: {
  client: SimClient;
  onJobFinished?: (() => void) | undefined;
}) {
  const [status, setStatus] = useState<SimStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<number | null>(null);
  const lastJob = useRef<string | null>(null); // "<jobId>:<state>" of the last status seen
  const finished = useRef(onJobFinished);
  finished.current = onJobFinished;

  const apply = useCallback((next: SimStatus) => {
    const job = next.job;
    const key = job === null ? null : `${job.jobId}:${job.state}`;
    if (key !== lastJob.current) {
      const wasRunning = lastJob.current?.endsWith(':running') ?? false;
      lastJob.current = key;
      if (wasRunning && job !== null && job.state !== 'running') finished.current?.();
    }
    setStatus(next);
  }, []);

  // Only the newest poll may apply its answer and schedule the next one (a button press starts a
  // poll while another may be in flight; unmounting bumps the generation so nothing reschedules).
  const generation = useRef(0);
  const poll = useCallback(async () => {
    const mine = ++generation.current;
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    let next: { ok: boolean; running: boolean };
    try {
      const s = await client.status();
      if (mine !== generation.current) return;
      apply(s);
      next = { ok: true, running: jobRunning(s) };
    } catch {
      if (mine !== generation.current) return;
      setStatus(null); // hidden until the simulator answers again
      next = { ok: false, running: false };
    }
    timer.current = window.setTimeout(() => void poll(), simPollDelay(next));
  }, [client, apply]);

  useEffect(() => {
    void poll();
    return () => {
      generation.current++;
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = null;
    };
  }, [poll]);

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
      lastJob.current = `${job.jobId}:${job.state}`;
      void poll(); // and keep polling fast while it runs
      return true;
    } catch (err) {
      setError(describeError(err));
      return false;
    }
  };

  if (status === null) return null;
  return <PanelBody status={status} error={error} onStart={start} />;
}

function PanelBody({
  status,
  error,
  onStart,
}: {
  status: SimStatus;
  error: string | null;
  onStart: (action: SimAction, scaleText: string) => Promise<boolean>;
}) {
  const { cfg } = useApp();
  const id = useId();
  const [scale, setScale] = useState('');
  const [busy, setBusy] = useState<SimAction | null>(null);
  const enabled = actionsEnabled(status) && busy === null;
  const registrarsReady = status.setup.registrars.filter((r) => r.ready).length;
  const countyNames = new Map(listCounties(cfg).map((c) => [c.id, c.name]));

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
      <p className="hint">
        These buttons drive the local simulator started by <code>npm run demo</code>. They only
        exist on your computer: the public site has no simulator.
      </p>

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
                onClick={() => void run(a.action)}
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

      {status.election !== null && (
        <p>
          <strong>Last randomized election: </strong>
          <Link to={`/election?election=${encodeURIComponent(status.election.electionId)}`}>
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

      <ManualCodes status={status} countyNames={countyNames} />
    </section>
  );
}

function JobView({ job }: { job: SimJobView }) {
  const progress = jobProgressText(job);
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
      {job.error !== null && (
        <p className="field-error">
          {job.error.message} <span className="mono">({job.error.code})</span>
        </p>
      )}
    </div>
  );
}

function ManualCodes({
  status,
  countyNames,
}: {
  status: SimStatus;
  countyNames: ReadonlyMap<string, string>;
}) {
  const now = useNow(1000);
  const codes = activeManualCodes(status.manualCodes, now);
  if (codes.length === 0) return null;
  return (
    <>
      <h3>Enrollment codes for your applications</h3>
      <p className="hint">
        Use a code on the <Link to="/enroll">Create passkey</Link> page within its time limit.
      </p>
      <ul className="plain-list">
        {codes.map((c) => (
          <li key={c.applicationId} className="sim-code">
            <span>
              {countyNames.get(c.countyId) ?? c.countyId} · application{' '}
              <span className="mono" title={c.applicationId}>
                {shortApplicationId(c.applicationId)}
              </span>
            </span>
            <code className="mono sim-code-value">{c.code}</code>
            <CopyButton text={c.code} />
            <span className="hint countdown">
              expires in {formatRemaining(Date.parse(c.expiresAt) - now)}
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}
