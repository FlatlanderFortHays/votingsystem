// One simulated election's page (Phase 5a, DESIGN 15, 20), at /elections/view?election=<id>: the
// election wizard's steps.
//   1. its name, year and teams (from the manifest verified in this browser once there is one);
//   2. Setup, each step checked off only from what this browser verified against the federal key
//      pinned in the site's build (records, trustee proofs, the signed manifest, each state's and
//      county's own record); the simulator's job text is only a note;
//   3. simulated voters registered for the year, and Simulate registration;
//   4. while open: Simulate voting, Vote yourself (the voting wizard), this election's turnout map,
//      Close voting;
//   5. Phase 5b: the turnout map with the cheating flags, Cheating checks (from OPEN on), Simulate
//      cheating (OPEN or CLOSED, before the count), Count (from CLOSED on) and Totals (from
//      TALLYING on), each checked off only from what this browser verified;
//   6. Behind the scenes: the staff pages.
// Names and team names are untrusted text, rendered as text only.
import { useMemo, useState } from 'react';
import { ElectionIdSchema, listTiers, type ElectionDetail } from '@vs/shared';
import { useApp } from '../app-context.js';
import {
  Alert,
  ConfirmDialog,
  NotDeployedNotice,
  PageTitle,
  useTierDeployed,
} from '../components.js';
import { CheatingChecks } from '../components/CheatingChecks.js';
import { CheatPanel } from '../components/CheatPanel.js';
import { CountPanel } from '../components/CountPanel.js';
import { MapView } from '../components/MapView.js';
import { ProgressSteps } from '../components/ProgressSteps.js';
import { PausedNote, SimJobView, SimStatusNotice } from '../components/SimJob.js';
import { TotalsPanel } from '../components/TotalsPanel.js';
import { electionSections } from '../lib/checks.js';
import { manifestLabels, verifiedRecord } from '../lib/count.js';
import {
  manifestCheckText,
  STATE_LABELS,
  tierRow,
  verifiedManifestFacts,
  verifyFederalDetail,
  type TierRow,
} from '../lib/election.js';
import {
  electionHeading,
  followerTally,
  registeredVotersLine,
  setupSteps,
  verifiedState,
} from '../lib/elections.js';
import { noDataColouring, turnoutColouring, turnoutCounts, withFlags } from '../lib/map.js';
import { describeError } from '../lib/messages.js';
import { fixedDelay } from '../lib/polling.js';
import { electionStatusPath, MANAGE_SECTIONS, PAGE_PATHS, voteWizardPath } from '../lib/routes.js';
import {
  actionsEnabled,
  closeConfirmText,
  jobRunning,
  parseScale,
  SIM_ACTIONS,
  type SimAction,
} from '../lib/sim.js';
import { Link, useLocation } from '../router.js';
import { useCountData } from '../use-count-data.js';
import { useElectionChecks, type ElectionChecks } from '../use-election-checks.js';
import { usePolling } from '../use-polling.js';
import { useSimStatus } from '../use-sim-status.js';

const DETAIL_POLL_MS = 5000;

export function ElectionWizardPage() {
  const { search } = useLocation();
  const param = search.get('election');
  const valid = param !== null && ElectionIdSchema.safeParse(param).success;
  if (!valid || param === null) {
    return (
      <>
        <PageTitle>Simulated election</PageTitle>
        <Alert tone="error" title="This election link is not valid">
          <p>
            Open an election from the list:{' '}
            <Link to={PAGE_PATHS.elections}>Simulated elections</Link>.
          </p>
        </Alert>
      </>
    );
  }
  return <ElectionWizard key={param} electionId={param} />;
}

function ElectionWizard({ electionId }: { electionId: string }) {
  const { api, cfg } = useApp();
  const deployed = useTierDeployed(cfg.federal.id);
  const sim = useSimStatus();
  const [detail, setDetail] = useState<ElectionDetail | null>(null);
  const [rows, setRows] = useState<TierRow[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Federal's detail and every state's and county's own view, verified in this browser.
  usePolling(
    async (isCurrent) => {
      if (!deployed) return { ok: false, running: false };
      try {
        const next = await api.electionDetail(electionId);
        const verification = verifyFederalDetail(cfg, next);
        const federal = { detail: next, verification };
        const tiers = listTiers(cfg).filter((t) => t.kind !== 'federal');
        const nextRows = await Promise.all(
          tiers.map((t) =>
            api.tierElectionStatus(t.id, electionId).then(
              (status) => tierRow(cfg, t.id, federal, { ok: true, status }),
              (error: unknown) => tierRow(cfg, t.id, federal, { ok: false, error }),
            ),
          ),
        );
        if (isCurrent()) {
          setDetail(next);
          setRows(nextRows);
          setLoadError(null);
        }
        return { ok: true, running: false };
      } catch (err) {
        if (isCurrent()) setLoadError(describeError(err));
        return { ok: false, running: false };
      }
    },
    fixedDelay(DETAIL_POLL_MS),
    electionId,
  );

  const verification = useMemo(
    () => (detail === null ? null : verifyFederalDetail(cfg, detail)),
    [cfg, detail],
  );
  const facts = useMemo(
    () => (verification === null ? null : verifiedManifestFacts(verification)),
    [verification],
  );
  const simEntry = sim.status?.elections.find((e) => e.electionId === electionId) ?? null;
  const heading = electionHeading(facts, simEntry);
  const followers =
    rows === null || verification === null ? null : followerTally(rows, verification);
  const steps = setupSteps(cfg, { detail, verification, followers });
  const state = verifiedState(verification);
  const job = sim.status?.job ?? null;
  // Count and Simulate cheating show their own jobs in their sections.
  const jobHere =
    job !== null &&
    (job.electionId === electionId || job.state === 'running') &&
    !(job.electionId === electionId && (job.kind === 'count' || job.kind === 'cheat'))
      ? job
      : null;
  const teams = facts?.teams ?? simEntry?.teams ?? [];
  const checks = useElectionChecks(electionId, { state, year: heading.year });
  const countData = useCountData(electionId, {
    state,
    verification,
    teams: facts?.teams ?? [],
  });
  const sections = electionSections({
    state,
    simAvailable: sim.status !== null,
    cheatAvailable: sim.status?.cheat.available ?? false,
    jobRunning: jobRunning(sim.status),
    cheatsDone: simEntry?.cheats.length ?? 0,
    countStarted: verifiedRecord(verification, 5) !== null,
  });
  const labels =
    verification?.manifest?.ok === true
      ? manifestLabels(verification.manifest.manifest)
      : new Map<string, string>();

  return (
    <>
      <PageTitle>{heading.title}</PageTitle>
      <p>
        <Link to={PAGE_PATHS.elections}>Back to Simulated elections</Link>
      </p>
      <dl className="details election-facts">
        <dt>Election</dt>
        <dd className="mono">{electionId}</dd>
        <dt>Year</dt>
        <dd>{heading.year ?? '…'}</dd>
        <dt>Teams</dt>
        <dd>{heading.teams === '' ? '…' : heading.teams}</dd>
        <dt>State</dt>
        <dd>
          {state === null ? (
            'not verified yet'
          ) : (
            <span className={`badge badge-state-${state}`}>{STATE_LABELS[state]}</span>
          )}{' '}
          <span className="hint">(federal's signed records, checked in this browser)</span>
        </dd>
      </dl>
      {heading.source === 'simulator' && (
        <p className="hint">
          The name and teams above are the simulator's until federal's signed manifest is verified
          here.
        </p>
      )}
      {!deployed && <NotDeployedNotice />}
      <div aria-live="polite">
        {loadError !== null && (
          <Alert tone="warning">
            <p>Could not read federal's view of this election: {loadError}</p>
          </Alert>
        )}
      </div>

      <section className="panel" aria-labelledby="setup-title">
        <h2 id="setup-title">Setup</h2>
        <ProgressSteps steps={steps} ariaLabel="Setup steps" />
        {facts !== null && <p className="hint">{manifestCheckText(facts)}</p>}
        {jobHere !== null && <SimJobView job={jobHere} />}
      </section>

      <SimSection
        sim={sim}
        electionId={electionId}
        year={heading.year}
        open={state === 'OPEN'}
        closed={state !== null && state !== 'DRAFT' && state !== 'KEY_CEREMONY' && state !== 'OPEN'}
      />

      {state !== null && state !== 'DRAFT' && state !== 'KEY_CEREMONY' && (
        <TurnoutMap checks={checks} />
      )}

      {sections.checks.show && (
        <CheatingChecks
          flags={checks.flags}
          alerts={checks.alerts}
          unreachable={checks.unreachable}
          paused={checks.paused}
          year={heading.year}
        />
      )}

      {sections.cheat.show && sim.client.available && (
        <CheatPanel
          sim={sim}
          electionId={electionId}
          teams={teams}
          section={sections.cheat}
          cheats={simEntry?.cheats ?? []}
        />
      )}

      {sections.count.show && (
        <CountPanel
          sim={sim}
          electionId={electionId}
          state={state}
          verification={verification}
          data={countData}
          section={sections.count}
          labels={labels}
          simCounted={simEntry?.count != null}
        />
      )}

      {sections.totals.show && (
        <TotalsPanel
          rows={countData.rows}
          teams={facts?.teams ?? []}
          flags={checks.flags}
          tiers={countData.tiers}
          simSummary={simEntry?.count ?? null}
          certified={state === 'CERTIFIED'}
        />
      )}

      <section className="panel" aria-labelledby="behind-title">
        <h2 id="behind-title">Behind the scenes</h2>
        <p>
          The staff pages of the demo. Every role signs in with its own passkey, and every action is
          recorded under that account.
        </p>
        <ul className="plain-list">
          {MANAGE_SECTIONS.map((s) => (
            <li key={s.page}>
              <Link to={s.page === 'manage-election' ? electionStatusPath(electionId) : s.to}>
                {s.page === 'manage-dev' ? 'Become a registrar or election admin' : s.label}
              </Link>
              <span className="hint"> · {s.summary}</span>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

/** Simulated registration, and while open Simulate voting, Vote yourself and Close voting. */
function SimSection({
  sim,
  electionId,
  year,
  open,
  closed,
}: {
  sim: ReturnType<typeof useSimStatus>;
  electionId: string;
  year: number | null;
  open: boolean;
  closed: boolean;
}) {
  const { cfg } = useApp();
  const [scale, setScale] = useState('');
  const [busy, setBusy] = useState<SimAction | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const status = sim.status;
  const enabled = actionsEnabled(status) && busy === null;

  const run = async (action: SimAction) => {
    setError(null);
    let register = {};
    if (action === 'register') {
      const parsed = parseScale(scale);
      if (!parsed.ok) {
        setError(parsed.message);
        return;
      }
      register = parsed.request;
    }
    setBusy(action);
    try {
      await sim.client.start(action, { electionId, register });
      sim.pollNow();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(null);
    }
  };

  const info = (a: SimAction) => SIM_ACTIONS.find((x) => x.action === a);
  const current = status?.year.current ?? null;
  const line =
    status === null || current === null ? null : registeredVotersLine(cfg, current, status.voters);

  if (!sim.client.available) return null;
  return (
    <section className="panel" aria-labelledby="voters-title">
      <h2 id="voters-title">Voters</h2>
      <PausedNote paused={sim.paused} />
      {status === null ? (
        <SimStatusNotice failed={sim.failed} failure={sim.failure} />
      ) : (
        <>
          <p>
            <strong>{line?.text}</strong>
          </p>
          {year !== null && current !== null && year !== current && (
            <p className="hint">
              This is a {year} election; the demo is now in {current}, so these voters are
              registered for {current}.
            </p>
          )}
          <div className="sim-action-row">
            <button
              type="button"
              disabled={!enabled}
              aria-busy={busy === 'register'}
              aria-describedby="sim-register-note"
              onClick={() => void run('register')}
            >
              {busy === 'register' ? 'Starting…' : 'Simulate registration'}
            </button>
            <span className="sim-scale">
              <label htmlFor="sim-scale">Scale</label>
              <input
                id="sim-scale"
                inputMode="decimal"
                placeholder="1"
                value={scale}
                size={4}
                onChange={(e) => setScale(e.target.value)}
              />
            </span>
          </div>
          <p className="hint" id="sim-register-note">
            {info('register')?.description}
          </p>

          {open ? (
            <>
              <h3>Voting is open</h3>
              <div className="sim-action-row">
                <button
                  type="button"
                  disabled={!enabled}
                  aria-busy={busy === 'vote'}
                  aria-describedby="sim-vote-note"
                  onClick={() => void run('vote')}
                >
                  {busy === 'vote' ? 'Starting…' : 'Simulate voting'}
                </button>
                <Link className="button" to={voteWizardPath({ election: electionId })}>
                  Vote yourself
                </Link>
              </div>
              <p className="hint" id="sim-vote-note">
                {info('vote')?.description} Vote yourself opens the voting wizard for this election:
                register for its year, sign in and cast your own encrypted ballot.
              </p>
              <div className="sim-action-row">
                <button
                  type="button"
                  className="button-danger"
                  disabled={!enabled}
                  aria-busy={busy === 'close'}
                  aria-describedby="sim-close-note"
                  onClick={() => setConfirming(true)}
                >
                  {busy === 'close' ? 'Starting…' : 'Close voting'}
                </button>
              </div>
              <p className="hint" id="sim-close-note">
                {info('close')?.description}
              </p>
              <ConfirmDialog
                open={confirming}
                title="Close voting?"
                confirmLabel="Close voting"
                onCancel={() => setConfirming(false)}
                onConfirm={() => {
                  setConfirming(false);
                  void run('close');
                }}
              >
                <p>{closeConfirmText(electionId)}</p>
                <p className="hint">This cannot be undone.</p>
              </ConfirmDialog>
            </>
          ) : closed ? (
            <p>Voting has closed.</p>
          ) : (
            <p className="hint">Simulate voting and Vote yourself start once voting is open.</p>
          )}
          <div aria-live="polite">
            {error !== null && (
              <Alert tone="error">
                <p>{error}</p>
              </Alert>
            )}
          </div>
        </>
      )}
    </section>
  );
}

/**
 * This election's turnout per county, from every tier's GET /counts?election= (counts only), with
 * the cheating flags' red outlines (use-election-checks polls both).
 */
function TurnoutMap({ checks }: { checks: ElectionChecks }) {
  const { cfg } = useApp();
  const colouring =
    checks.counts.size === 0
      ? noDataColouring('Turnout')
      : withFlags(turnoutColouring(turnoutCounts(cfg, checks.counts)), checks.flags ?? [], cfg);
  return (
    <section aria-labelledby="map-title" className="panel">
      <h2 id="map-title">Turnout</h2>
      <p className="hint">
        Each county is coloured by its turnout in this election: ballots cast (as the county counts
        them) divided by voters registered for the election's year (as the state's registry counts
        them). How many chose each team stays sealed until the votes are counted. A red dashed
        outline marks a county flagged for cheating (see Cheating checks).
        {checks.unreachable > 0 && ` ${checks.unreachable} servers did not answer.`}
      </p>
      <PausedNote paused={checks.paused} />
      <MapView colouring={colouring} caption="Turnout per county" />
    </section>
  );
}
