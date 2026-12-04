// Simulated elections (Phase 5a, DESIGN 15, 20): the election wizard's list. The current demo year
// (federal's signed records, checked in this browser) with Start next year; New election; and the
// simulator's elections with their name, year, teams, federal's (unsigned) state and turnout.
// Phase 5b: the Winner column says "Counting" while federal counts, and once certified what
// federal's signed results say (every entry checked here against federal's pinned key). Names and
// team names are untrusted text, rendered as text.
import { useEffect, useState } from 'react';
import type { ElectionList, TierCounts } from '@vs/shared';
import { useApp } from '../app-context.js';
import { Alert, ConfirmDialog, NotDeployedNotice, PageTitle, formatTime } from '../components.js';
import { PausedNote, SimJobView, SimStatusNotice } from '../components/SimJob.js';
import { demoYearText, nextYearAvailable } from '../lib/demo-year.js';
import {
  electionListRows,
  federalWinnerText,
  LIST_REFRESH_MS,
  turnoutCandidates,
  turnoutSummary,
  winnerCandidates,
  type TurnoutSummary,
} from '../lib/elections.js';
import { describeError } from '../lib/messages.js';
import { fixedDelay } from '../lib/polling.js';
import { electionPagePath, PAGE_PATHS } from '../lib/routes.js';
import { actionsEnabled, nextYearConfirmText } from '../lib/sim.js';
import { Link } from '../router.js';
import { useDemoYear } from '../use-demo-year.js';
import { usePolling } from '../use-polling.js';
import { useSimStatus } from '../use-sim-status.js';

export function ElectionsPage() {
  const sim = useSimStatus();
  const { status } = sim;
  // Re-read the year after a Start next year job finishes.
  const yearKey =
    status?.job?.kind === 'next_year' ? `${status.job.jobId}/${status.job.state}` : 'none';
  const year = useDemoYear(yearKey);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!sim.client.available) {
    return (
      <>
        <PageTitle>Simulated elections</PageTitle>
        <NotDeployedNotice />
      </>
    );
  }

  const enabled = actionsEnabled(status) && !busy;
  const featureOn = nextYearAvailable(year) || status?.year.enabled === true;
  const current = year?.year ?? status?.year.current ?? null;
  const confirm = current === null ? null : nextYearConfirmText(current);

  const startNextYear = async () => {
    if (current === null) return;
    setBusy(true);
    setError(null);
    try {
      await sim.client.nextYear(current + 1);
      sim.pollNow();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageTitle>Simulated elections</PageTitle>
      <p className="lead">
        Every election here is run by the simulator: it acts as the federal election admin, the four
        trustees, every county registrar and many voters, using only the same public APIs as this
        website. Create one, simulate voters, vote yourself, and watch the turnout.
      </p>

      <section className="panel" aria-labelledby="year-title">
        <h2 id="year-title">Demo year: {current ?? '…'}</h2>
        <p className="hint" role="status">
          {year === null ? "Reading federal's signed year records…" : demoYearText(year)}
        </p>
        <p>
          Registration lasts one calendar year (it expires every January 1st, US Central time).
          Start next year moves the whole shared demo forward one year with a record signed by
          federal, which every state and county checks against federal's key before using it.
        </p>
        <div className="actions">
          <button
            type="button"
            className="button-secondary"
            disabled={!enabled || !featureOn || current === null}
            onClick={() => setConfirming(true)}
          >
            Start next year{current === null ? '' : ` (${current + 1})`}
          </button>
        </div>
        {!featureOn && year !== null && (
          <p className="hint">Start next year is off on this server.</p>
        )}
        <div aria-live="polite">
          {error !== null && (
            <Alert tone="error">
              <p>{error}</p>
            </Alert>
          )}
        </div>
        <ConfirmDialog
          open={confirming && confirm !== null}
          title={confirm?.title ?? ''}
          confirmLabel={confirm?.title.replace('?', '') ?? 'Start'}
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            void startNextYear();
          }}
        >
          {confirm?.paragraphs.map((t) => (
            <p key={t}>{t}</p>
          ))}
        </ConfirmDialog>
      </section>

      <section className="panel" aria-labelledby="list-title">
        <h2 id="list-title">Elections</h2>
        <div className="actions">
          <Link to={PAGE_PATHS['elections-new']} className="button">
            New election
          </Link>
        </div>
        <PausedNote paused={sim.paused} />
        {status === null ? (
          <SimStatusNotice failed={sim.failed} failure={sim.failure} />
        ) : (
          <>
            {status.job !== null && <SimJobView job={status.job} />}
            <ElectionTable elections={status.elections} />
          </>
        )}
      </section>
    </>
  );
}

/** The simulator's elections with federal's (unsigned) state and turnout, every 30 s. */
function ElectionTable({
  elections,
}: {
  elections: NonNullable<ReturnType<typeof useSimStatus>['status']>['elections'];
}) {
  const { api, cfg } = useApp();
  const [federal, setFederal] = useState<ElectionList | null>(null);
  const [turnouts, setTurnouts] = useState<ReadonlyMap<string, TurnoutSummary>>(new Map());
  const [winners, setWinners] = useState<ReadonlyMap<string, string>>(new Map());
  const ids = elections.map((e) => e.electionId).join(',');

  usePolling(
    async (isCurrent) => {
      let list: ElectionList | null = null;
      try {
        list = await api.listElections();
      } catch {
        list = null;
      }
      const candidates = turnoutCandidates(elections, list);
      const tiers = [cfg.federal.id, ...cfg.states.map((s) => s.id)];
      const next = new Map<string, TurnoutSummary>();
      await Promise.all(
        candidates.map(async (electionId) => {
          const answers = new Map<string, TierCounts>();
          const results = await Promise.allSettled(tiers.map((t) => api.tierCounts(t, electionId)));
          results.forEach((r, i) => {
            if (r.status === 'fulfilled') answers.set(tiers[i] as string, r.value);
          });
          next.set(electionId, turnoutSummary(cfg, electionId, answers));
        }),
      );
      // Certified elections: federal's signed results, every entry verified in this browser.
      const nextWinners = new Map<string, string>();
      await Promise.all(
        winnerCandidates(elections, list).map(async (electionId) => {
          const teams = elections.find((e) => e.electionId === electionId)?.teams ?? [];
          try {
            const answer = await api.tierResults(cfg.federal.id, electionId);
            const text = federalWinnerText(cfg, answer, teams);
            if (text !== null) nextWinners.set(electionId, text);
          } catch {
            // left out: the cell says "Certified"
          }
        }),
      );
      if (isCurrent()) {
        setFederal(list);
        setTurnouts(next);
        setWinners(nextWinners);
      }
      return { ok: list !== null, running: false };
    },
    fixedDelay(LIST_REFRESH_MS),
    ids,
  );

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => setNow(Date.now()), [federal]);
  const rows = electionListRows(elections, federal, turnouts, winners);
  if (rows.length === 0) {
    return <p>No simulated election yet. Press New election to create the first one.</p>;
  }
  return (
    <>
      <div className="table-wrap">
        <table className="data-table election-table">
          <caption className="visually-hidden">The simulator's elections, newest first</caption>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Year</th>
              <th scope="col">Teams</th>
              <th scope="col">Status</th>
              <th scope="col">Turnout</th>
              <th scope="col" className="winner">
                Winner
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.electionId}>
                <th scope="row">
                  <Link to={electionPagePath(r.electionId)}>{r.title}</Link>
                  <br />
                  <span className="mono hint">{r.electionId}</span>
                </th>
                <td className="year" data-label="Year">
                  {r.year}
                </td>
                <td className="teams" data-label="Teams">
                  {r.teams}
                </td>
                <td data-label="Status">{r.status}</td>
                <td data-label="Turnout">{r.turnout}</td>
                <td className="winner" data-label="Winner">
                  {r.winner}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="hint">
        Status and turnout are what federal and the states report (unsigned, refreshed every 30
        seconds; turnout for the newest 10 elections). The winner of a certified election is what
        federal's signed results say, each signature checked in your browser; each election's page
        checks every database's results.{' '}
        {federal !== null && `Last refreshed ${formatTime(new Date(now).toISOString())}.`}
      </p>
    </>
  );
}
