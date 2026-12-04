// The simulator's job progress and connection notices, shared by the election wizard's pages
// (Phase 5a). Counts, years and ids only: a job's step text never holds names, codes or tokens.
import type { SimJobViewV6 } from '@vs/shared';
import { useApp } from '../app-context.js';
import { Alert } from '../components.js';
import { jobProgressText, jobResultText, SIM_JOB_LABELS, statusFailureNotice } from '../lib/sim.js';

export function SimJobView({ job }: { job: SimJobViewV6 }) {
  const progress = jobProgressText(job);
  const { cfg } = useApp();
  const result = jobResultText(job, cfg);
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
        {/* A finished job's step is "done": the badge already says so (no "Done done"). */}
        {job.step !== '' && job.state !== 'succeeded' && <span className="hint">{job.step}</span>}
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

/** "Connecting…", or why there is no status (not answering / another version / no simulator). */
export function SimStatusNotice({ failed, failure }: { failed: boolean; failure: unknown }) {
  if (!failed) return <p role="status">Connecting to the simulator…</p>;
  const notice = statusFailureNotice(failure);
  return (
    <Alert tone="warning" title={notice.title}>
      <p>{notice.text}</p>
    </Alert>
  );
}

/** The 429 pause note: the shown status may be out of date. */
export function PausedNote({ paused }: { paused: number | null }) {
  if (paused === null) return null;
  return (
    <p className="hint" role="status">
      Refresh paused: too many requests from your address (other tabs, or others on the same
      network). Retrying in about {paused} seconds; what you see may be out of date.
    </p>
  );
}
