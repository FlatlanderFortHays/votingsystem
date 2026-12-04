// New election (Phase 5a, DESIGN 20): the election wizard's form, pre-filled with Randomize's draw
// (Team C runs about one time in three) and editable: the election's name, each team's name and
// its share of the national vote (whole numbers, each at least 1, adding up to 100). Re-roll draws
// again. The checks are the server's own (shared with the simulator), shown next to each field as
// you type. Create sends the form to the simulator (POST /sim/elections), which creates the
// election at federal with these names, runs the key ceremony with the four trustees, checks the
// signed manifest and opens it; this page then opens the election's own page. The percentages stay
// in the simulator: no tier ever sees them. Names are untrusted text and rendered as text. Since
// 2026-12-04 the page is the wizard's step 1 (Create): the same step bar as an election's page,
// with Create in progress and nothing linked yet.
import { useEffect, useId, useState } from 'react';
import { calendarYear } from '@vs/shared';
import { useApp } from '../app-context.js';
import { Alert, NotDeployedNotice, PageTitle } from '../components.js';
import { ProgressSteps } from '../components/ProgressSteps.js';
import { PausedNote, SimJobView, SimStatusNotice } from '../components/SimJob.js';
import { demoYearText } from '../lib/demo-year.js';
import { newElectionBar, stepDocumentTitle, stepHeading } from '../lib/election-wizard.js';
import {
  drawForm,
  formIssues,
  formTotal,
  issuesByField,
  setRow,
  setTitle,
  validRequest,
  type ElectionFormState,
} from '../lib/elections.js';
import { describeError } from '../lib/messages.js';
import { electionPagePath, PAGE_PATHS } from '../lib/routes.js';
import { actionsEnabled } from '../lib/sim.js';
import { Link, navigate } from '../router.js';
import { useDemoYear } from '../use-demo-year.js';
import { useSimStatus } from '../use-sim-status.js';

export function NewElectionPage() {
  const { cfg } = useApp();
  const sim = useSimStatus();
  const year = useDemoYear();
  const [form, setForm] = useState<ElectionFormState | null>(null);
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);

  // Pre-fill once the year is known (the default name carries it).
  const yearNumber = year?.year ?? null;
  useEffect(() => {
    if (yearNumber !== null && form === null) setForm(drawForm(cfg, yearNumber, Math.random));
  }, [yearNumber, form, cfg]);

  // Once the create job knows its election, open that election's page.
  const job = sim.status?.job ?? null;
  const ours = job !== null && job.jobId === jobId ? job : null;
  useEffect(() => {
    if (ours?.electionId != null) navigate(electionPagePath(ours.electionId));
  }, [ours?.electionId]);

  if (!sim.client.available) {
    return (
      <>
        <PageTitle>New election</PageTitle>
        <NotDeployedNotice />
      </>
    );
  }

  const create = async () => {
    if (form === null) return;
    setTouched(true);
    const request = validRequest(cfg, form);
    if (request === null) {
      setError('Please correct the highlighted fields.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const started = await sim.client.createElection(request);
      setJobId(started.jobId);
      sim.pollNow();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageTitle documentTitle={stepDocumentTitle('create', 'New election')}>
        New election
      </PageTitle>
      <p>
        <Link to={PAGE_PATHS.elections}>Back to Simulated elections</Link>
      </p>
      <div className="wizard-bar">
        <ProgressSteps
          steps={newElectionBar()}
          ariaLabel="Election steps"
          compact
          nav={{ shownId: 'create', linkFor: () => null }}
        />
      </div>
      <p className="lead">
        A presidential election for the whole demo. The form starts from a random draw: change the
        name, rename the teams, choose whether Team C runs and set each team's share of the national
        vote. Each county then leans up to 15 points either way at random.
      </p>
      {year !== null && <p className="hint">{demoYearText(year)}</p>}
      <PausedNote paused={sim.paused} />
      {sim.status === null && <SimStatusNotice failed={sim.failed} failure={sim.failure} />}
      {form === null ? (
        <p role="status">Preparing the form…</p>
      ) : ours !== null ? (
        <section className="panel" aria-labelledby="create-title">
          <h2 id="create-title">Creating “{form.title.trim()}”</h2>
          <SimJobView job={ours} />
          <p className="hint">
            When federal has created the election, its page opens and shows each setup step as your
            browser verifies it.
          </p>
          {ours.state === 'failed' && (
            <div className="actions">
              <button type="button" onClick={() => setJobId(null)}>
                Back to the form
              </button>
            </div>
          )}
        </section>
      ) : (
        <ElectionForm
          form={form}
          touched={touched}
          onChange={setForm}
          onReroll={() => {
            setForm(drawForm(cfg, yearNumber ?? calendarYear(new Date()), Math.random));
            setTouched(false);
          }}
          onCreate={create}
          busy={busy}
          disabled={!actionsEnabled(sim.status)}
          error={error}
          jobRunning={sim.status?.job?.state === 'running'}
        />
      )}
    </>
  );
}

function ElectionForm({
  form,
  touched,
  onChange,
  onReroll,
  onCreate,
  busy,
  disabled,
  error,
  jobRunning,
}: {
  form: ElectionFormState;
  touched: boolean;
  onChange: (form: ElectionFormState) => void;
  onReroll: () => void;
  onCreate: () => Promise<void>;
  busy: boolean;
  disabled: boolean;
  error: string | null;
  jobRunning: boolean;
}) {
  const { cfg } = useApp();
  const id = useId();
  const issues = issuesByField(formIssues(cfg, form));
  const total = formTotal(form);
  // Live checks: shown as soon as a field changed (or after Create).
  const [dirty, setDirty] = useState<ReadonlySet<string>>(new Set());
  const show = (field: string) => touched || dirty.has(field);
  const mark = (field: string) => setDirty((d) => (d.has(field) ? d : new Set([...d, field])));
  const errorsOf = (field: string) => (show(field) ? (issues.get(field) ?? []) : []);
  const titleErrors = errorsOf('title');
  const totalErrors = [...errorsOf('total'), ...errorsOf('options')];

  return (
    <form
      className="panel election-form"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void onCreate();
      }}
      aria-labelledby={`${id}-title`}
    >
      <h2 id={`${id}-title`}>{stepHeading('create')}</h2>
      <div className="field">
        <label htmlFor={`${id}-name`}>Election name</label>
        <input
          id={`${id}-name`}
          value={form.title}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={titleErrors.length > 0}
          aria-describedby={`${id}-name-hint${titleErrors.length > 0 ? ` ${id}-name-err` : ''}`}
          onChange={(e) => {
            mark('title');
            onChange(setTitle(form, e.target.value));
          }}
        />
        <p className="hint" id={`${id}-name-hint`}>
          1 to 80 characters. It is signed into the election's manifest and shown to every voter.
        </p>
        {titleErrors.length > 0 && (
          <p className="field-error" id={`${id}-name-err`}>
            {titleErrors.join(' ')}
          </p>
        )}
      </div>

      {form.rows.map((r) => {
        const base = `${id}-${r.optionId}`;
        const labelErrors = errorsOf(`label:${r.optionId}`);
        const percentErrors = errorsOf(`percent:${r.optionId}`);
        const active = r.required || r.runs;
        return (
          <fieldset key={r.optionId} className="team-row">
            <legend>{r.templateLabel}</legend>
            {!r.required && (
              <div className="checkbox">
                <input
                  id={`${base}-runs`}
                  type="checkbox"
                  checked={r.runs}
                  onChange={(e) => {
                    mark('total');
                    onChange(setRow(form, r.optionId, { runs: e.target.checked }));
                  }}
                />
                <label htmlFor={`${base}-runs`}>Runs in this election</label>
              </div>
            )}
            <div className="inline-fields">
              <div className="field">
                <label htmlFor={`${base}-label`}>Team name</label>
                <input
                  id={`${base}-label`}
                  value={r.label}
                  disabled={!active}
                  autoComplete="off"
                  spellCheck={false}
                  aria-invalid={labelErrors.length > 0}
                  aria-describedby={labelErrors.length > 0 ? `${base}-label-err` : undefined}
                  onChange={(e) => {
                    mark(`label:${r.optionId}`);
                    onChange(setRow(form, r.optionId, { label: e.target.value }));
                  }}
                />
                {labelErrors.length > 0 && (
                  <p className="field-error" id={`${base}-label-err`}>
                    {labelErrors.join(' ')}
                  </p>
                )}
              </div>
              <div className="field field-percent">
                <label htmlFor={`${base}-percent`}>Share of the vote (%)</label>
                <input
                  id={`${base}-percent`}
                  value={r.percent}
                  disabled={!active}
                  inputMode="numeric"
                  autoComplete="off"
                  size={4}
                  aria-invalid={percentErrors.length > 0}
                  aria-describedby={percentErrors.length > 0 ? `${base}-percent-err` : undefined}
                  onChange={(e) => {
                    mark(`percent:${r.optionId}`);
                    mark('total');
                    onChange(setRow(form, r.optionId, { percent: e.target.value }));
                  }}
                />
                {percentErrors.length > 0 && (
                  <p className="field-error" id={`${base}-percent-err`}>
                    {percentErrors.join(' ')}
                  </p>
                )}
              </div>
            </div>
          </fieldset>
        );
      })}

      <p className="form-total" aria-live="polite" id={`${id}-total`}>
        <strong>{total.text}</strong>
        {total.total !== null && total.total !== 100 && ' (must be exactly 100%)'}
      </p>
      {totalErrors.length > 0 && (
        <p className="field-error" id={`${id}-total-err`}>
          {totalErrors.join(' ')}
        </p>
      )}
      <p className="hint">
        Team names: 1 to 40 characters, no two the same (ignoring case). They are signed into the
        manifest by federal; the contests and their options stay exactly as in the site's config.
        The shares go only to the simulator, which uses them to pick simulated voters' choices.
      </p>
      <div aria-live="polite">
        {error !== null && (
          <Alert tone="error">
            <p>{error}</p>
          </Alert>
        )}
      </div>
      <div className="actions">
        <button type="submit" disabled={busy || disabled} aria-busy={busy}>
          {busy ? 'Creating…' : 'Create'}
        </button>
        <button type="button" className="button-secondary" onClick={onReroll}>
          Re-roll
        </button>
      </div>
      {jobRunning && (
        <p className="hint">
          The simulator is running another job; Create is possible when it ends.
        </p>
      )}
    </form>
  );
}
