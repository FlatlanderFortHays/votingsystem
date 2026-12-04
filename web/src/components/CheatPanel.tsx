// "Simulate cheating" (DESIGN 11.4, 20; Phase 5b spec 9.3): a county stuffs or tosses ballots, or a
// state edits stored ballots, straight in the database, as a dishonest insider would. A confirm
// dialog first; the simulator's job does the writing (POST /sim/cheat). The list shows what was
// done in this election; the cheating checks below it and the Count step show what caught it. Team
// names are untrusted text, rendered as text only.
import { useId, useState, type FormEvent } from 'react';
import { listCounties, SIM_CHEAT, type SimCheatMethod, type SimCheatView } from '@vs/shared';
import { useApp } from '../app-context.js';
import { Alert, ConfirmDialog } from '../components.js';
import {
  CHEAT_METHODS,
  cheatConfirmText,
  cheatEntryText,
  cheatFormIssues,
  cheatRequest,
  cheatTargetName,
  type CheatForm,
} from '../lib/cheat.js';
import type { SectionState } from '../lib/checks.js';
import { describeError } from '../lib/messages.js';
import type { SimStatusState } from '../use-sim-status.js';
import { SimJobView } from './SimJob.js';

export function CheatPanel({
  sim,
  electionId,
  teams,
  section,
  cheats,
}: {
  sim: SimStatusState;
  electionId: string;
  teams: readonly { optionId: string; label: string }[];
  section: Extract<SectionState, { show: true }>;
  cheats: readonly SimCheatView[];
}) {
  const { cfg } = useApp();
  const id = useId();
  const counties = listCounties(cfg);
  const [form, setForm] = useState<CheatForm>(() => ({
    method: 'stuff',
    countyId: counties[0]?.id ?? '',
    optionId: teams[0]?.optionId ?? '',
    count: '10',
  }));
  const [issues, setIssues] = useState<ReturnType<typeof cheatFormIssues>>([]);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const job = sim.status?.job ?? null;
  const jobHere =
    job !== null && job.kind === 'cheat' && job.electionId === electionId ? job : null;
  const target = cheatTargetName(cfg, form);
  // A team chosen before the verified names arrived stays valid; pick the first one otherwise.
  const optionId =
    form.optionId !== '' && teams.some((t) => t.optionId === form.optionId)
      ? form.optionId
      : (teams[0]?.optionId ?? '');
  const current: CheatForm = { ...form, optionId };

  const issue = (field: 'countyId' | 'optionId' | 'count') =>
    issues.find((i) => i.field === field)?.message ?? null;

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    const found = cheatFormIssues(current, teams, cfg);
    setIssues(found);
    setError(null);
    if (found.length === 0) setConfirming(true);
  };

  const run = async () => {
    const request = cheatRequest(electionId, current);
    if (request === null) return;
    setBusy(true);
    setError(null);
    try {
      await sim.client.cheat(request);
      sim.pollNow();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const set = (change: Partial<CheatForm>) => setForm((f) => ({ ...f, ...change }));
  const disabled = !section.enabled || busy;
  const describedBy = (field: 'countyId' | 'optionId' | 'count', hint?: string) =>
    [issue(field) !== null ? `${id}-${field}-err` : null, hint ?? null]
      .filter((x) => x !== null)
      .join(' ') || undefined;

  return (
    <section className="panel" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>Simulate cheating</h2>
      <p>
        Change this election's stored ballots before the count, as a dishonest insider with database
        rights (and the tier's signing key) would. The simulator writes straight into one tier's
        database; then watch the cheating checks below flag it and the Count step catch it: the
        count takes each county's result only from the two databases that still agree.
      </p>
      {section.note !== null && <p className="hint">{section.note}</p>}
      <form onSubmit={onSubmit} noValidate aria-labelledby={`${id}-title`}>
        <fieldset className="choice cheat-methods">
          <legend>How to cheat</legend>
          {CHEAT_METHODS.map((m) => (
            <div className="radio-block" key={m.method}>
              <div className="radio">
                <input
                  id={`${id}-m-${m.method}`}
                  type="radio"
                  name={`${id}-method`}
                  value={m.method}
                  checked={form.method === m.method}
                  aria-describedby={`${id}-m-${m.method}-d`}
                  onChange={() => set({ method: m.method as SimCheatMethod })}
                />
                <label htmlFor={`${id}-m-${m.method}`}>{m.label}</label>
              </div>
              <p className="hint" id={`${id}-m-${m.method}-d`}>
                {m.description} <em>Expected detection:</em> {m.expect}
              </p>
            </div>
          ))}
        </fieldset>
        <div className="cheat-fields">
          <div className="field">
            <label htmlFor={`${id}-county`}>
              {form.method === 'edit'
                ? "Whose ballots (the state's copy is changed)"
                : 'Whose ballots'}
            </label>
            <select
              id={`${id}-county`}
              value={form.countyId}
              aria-invalid={issue('countyId') !== null}
              aria-describedby={describedBy('countyId')}
              onChange={(e) => set({ countyId: e.target.value })}
            >
              {cfg.states.map((s) => (
                <optgroup key={s.id} label={s.name}>
                  {s.counties.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            {issue('countyId') !== null && (
              <p className="field-error" id={`${id}-countyId-err`}>
                {issue('countyId')}
              </p>
            )}
          </div>
          {form.method !== 'toss' && (
            <div className="field">
              <label htmlFor={`${id}-team`}>For which team</label>
              <select
                id={`${id}-team`}
                value={optionId}
                aria-invalid={issue('optionId') !== null}
                aria-describedby={describedBy('optionId')}
                onChange={(e) => set({ optionId: e.target.value })}
              >
                {teams.map((t) => (
                  <option key={t.optionId} value={t.optionId}>
                    {t.label}
                  </option>
                ))}
              </select>
              {issue('optionId') !== null && (
                <p className="field-error" id={`${id}-optionId-err`}>
                  {issue('optionId')}
                </p>
              )}
            </div>
          )}
          <div className="field cheat-count">
            <label htmlFor={`${id}-count`}>How many ballots (1–{SIM_CHEAT.maxBallots})</label>
            <input
              id={`${id}-count`}
              inputMode="numeric"
              value={form.count}
              size={4}
              aria-invalid={issue('count') !== null}
              aria-describedby={describedBy('count')}
              onChange={(e) => set({ count: e.target.value })}
            />
            {issue('count') !== null && (
              <p className="field-error" id={`${id}-count-err`}>
                {issue('count')}
              </p>
            )}
          </div>
        </div>
        <div className="actions">
          <button type="submit" className="button-danger" disabled={disabled} aria-busy={busy}>
            {busy ? 'Starting…' : 'Simulate cheating…'}
          </button>
        </div>
      </form>
      <div aria-live="polite">
        {error !== null && (
          <Alert tone="error">
            <p>{error}</p>
          </Alert>
        )}
      </div>
      {jobHere !== null && <SimJobView job={jobHere} />}
      <CheatsDone cheats={cheats} teams={teams} />
      <ConfirmDialog
        open={confirming}
        title={`Write into ${target}'s database?`}
        confirmLabel="Simulate cheating"
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          setConfirming(false);
          void run();
        }}
      >
        <p>{cheatConfirmText(target)}</p>
      </ConfirmDialog>
    </section>
  );
}

/** The cheats the simulator did in this election (its status; team names as text only). */
export function CheatsDone({
  cheats,
  teams,
  emptyText = 'None yet.',
}: {
  cheats: readonly SimCheatView[];
  teams: readonly { optionId: string; label: string }[];
  emptyText?: string;
}) {
  const { cfg } = useApp();
  const labels = new Map(teams.map((t) => [t.optionId, t.label]));
  return (
    <>
      <h3>Cheating done in this election</h3>
      {cheats.length === 0 ? (
        <p className="hint">{emptyText}</p>
      ) : (
        <ul className="plain-list count-list">
          {cheats.map((c, i) => (
            <li key={`${c.at}-${i}`}>{cheatEntryText(cfg, c, labels)}</li>
          ))}
        </ul>
      )}
    </>
  );
}
