// One simulated election's page, at /elections/view?election=<id>: the election wizard (Phase 5a;
// one step at a time since 2026-12-04, DESIGN 15, 20). Eight steps (Create, Setup, Register
// voters, Vote, Cheat (optional), Close voting, Count, Results) in a step bar; the step shown is
// `?step=` (an absent, unknown or unreachable one becomes the default, never an auto-jump while a
// step is on screen). Each mark comes from lib/election-wizard.ts, from what this browser verified
// against the federal key pinned in the site's build (records, trustee proofs, the signed
// manifest, each state's and county's own record, the count data), plus the simulator's status
// only for the registered count and the cheats. Every poll stays at page level, so every mark stays
// live whichever step is shown. The header stays above the bar and Behind the scenes (the staff
// pages) below every step. Names and team names are untrusted text, rendered as text only.
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  ElectionIdSchema,
  listTiers,
  type ElectionDetail,
  type ElectionState,
  type SimElectionViewV6,
  type SimJobViewV6,
  type SimRegisterRequest,
} from '@vs/shared';
import { useApp } from '../app-context.js';
import {
  Alert,
  ConfirmDialog,
  NotDeployedNotice,
  PageTitle,
  useTierDeployed,
} from '../components.js';
import { CheatingChecks } from '../components/CheatingChecks.js';
import { CheatPanel, CheatsDone } from '../components/CheatPanel.js';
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
  type FederalVerification,
  type ManifestFacts,
  type TierRow,
} from '../lib/election.js';
import {
  defaultSettled,
  defaultStep,
  ELECTION_STEP_NAMES,
  electionWizardSteps,
  readyNote,
  registeredForYear,
  resolveStep,
  stepDocumentTitle,
  stepHeading,
  stepNav,
  type ElectionStepId,
  type ElectionWizardInput,
  type StepNav,
} from '../lib/election-wizard.js';
import {
  electionHeading,
  followerTally,
  registeredVotersLine,
  setupSteps,
  verifiedState,
  type SetupStep,
} from '../lib/elections.js';
import { noDataColouring, turnoutColouring, turnoutCounts, withFlags } from '../lib/map.js';
import { describeError } from '../lib/messages.js';
import { fixedDelay } from '../lib/polling.js';
import {
  electionPagePath,
  electionStatusPath,
  MANAGE_SECTIONS,
  PAGE_PATHS,
  voteWizardPath,
} from '../lib/routes.js';
import {
  actionsEnabled,
  closeConfirmText,
  jobRunning,
  parseScale,
  SIM_ACTIONS,
  SimUnavailableError,
  type SimAction,
} from '../lib/sim.js';
import { Link, navigate, useLocation } from '../router.js';
import { useCountData, type CountData } from '../use-count-data.js';
import { useElectionChecks, type ElectionChecks } from '../use-election-checks.js';
import { usePolling } from '../use-polling.js';
import { useSimStatus, type SimStatusState } from '../use-sim-status.js';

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
  // Keyed by the election only: a step change never remounts the page (its polls and state stay).
  return <ElectionWizard key={param} electionId={param} stepParam={search.get('step')} />;
}

/** What every step's body reads (all of it from the page-level hooks). */
interface StepCtx {
  electionId: string;
  sim: SimStatusState;
  state: ElectionState | null;
  verification: FederalVerification | null;
  facts: ManifestFacts | null;
  year: number | null;
  setup: SetupStep[];
  jobHere: SimJobViewV6 | null;
  checks: ElectionChecks;
  countData: CountData;
  sections: ReturnType<typeof electionSections>;
  simEntry: SimElectionViewV6 | null;
  teams: readonly { optionId: string; label: string }[];
  labels: ReadonlyMap<string, string>;
  countStarted: boolean;
  /** The simulator's Register / Vote / Close starts (page level: a result outlives its step). */
  action: SimActionState;
}

function ElectionWizard({
  electionId,
  stepParam,
}: {
  electionId: string;
  stepParam: string | null;
}) {
  const { api, cfg } = useApp();
  const deployed = useTierDeployed(cfg.federal.id);
  const sim = useSimStatus();
  const [detail, setDetail] = useState<ElectionDetail | null>(null);
  const [rows, setRows] = useState<TierRow[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Federal polls that succeeded, and failed in a row (defaultSettled reads both).
  const [okPolls, setOkPolls] = useState(0);
  const [failedPolls, setFailedPolls] = useState(0);
  const action = useSimAction(sim, electionId);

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
          setOkPolls((n) => n + 1);
          setFailedPolls(0);
        }
        return { ok: true, running: false };
      } catch (err) {
        if (isCurrent()) {
          setLoadError(describeError(err));
          setFailedPolls((n) => n + 1);
        }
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
  const setup = setupSteps(cfg, { detail, verification, followers });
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
  const countStarted = verifiedRecord(verification, 5) !== null;
  const sections = electionSections({
    state,
    simAvailable: sim.status !== null,
    cheatAvailable: sim.status?.cheat.available ?? false,
    jobRunning: jobRunning(sim.status),
    cheatsDone: simEntry?.cheats.length ?? 0,
    countStarted,
  });
  const labels =
    verification?.manifest?.ok === true
      ? manifestLabels(verification.manifest.manifest)
      : new Map<string, string>();

  // Setup seen done on this page: Register voters stays reachable when a follower misses a poll.
  const setupDoneNow = setup.length > 0 && setup.every((s) => s.mark === 'done');
  const [setupSeenDone, setSetupSeenDone] = useState(false);
  useEffect(() => {
    if (setupDoneNow) setSetupSeenDone(true);
  }, [setupDoneNow]);

  // The wizard's steps, each from what this browser verified.
  const input: ElectionWizardInput = {
    state,
    setup,
    year: heading.year,
    registered: registeredForYear(cfg, sim.status, heading.year),
    cheats: simEntry === null ? null : simEntry.cheats.length,
    countStarted,
    setupSeenDone: setupSeenDone || setupDoneNow,
  };
  const steps = electionWizardSteps(input);

  // Which step is shown: the URL's, else (once settled) the default, written with replace.
  const settled = defaultSettled({
    deployed,
    verified: verification !== null,
    failedPolls,
    okPolls,
    state,
    registerReachable: steps.find((s) => s.id === 'register')?.reachable === true,
    simAvailable: sim.client.available,
    simKnown: sim.status !== null,
    simFailed: sim.failed,
  });
  const lastShown = useRef<ElectionStepId | null>(null);
  const resolution = resolveStep({
    param: stepParam,
    settled,
    steps,
    fallback: defaultStep(input, steps),
    shownBefore: lastShown.current,
  });
  const shown = resolution.shown;
  useEffect(() => {
    if (resolution.replace !== null) {
      navigate(electionPagePath(electionId, resolution.replace), { replace: true });
    }
  }, [resolution.replace, electionId]);

  // Focus the step's heading when the shown step changes from one step to another; never when
  // the first step appears (PageTitle already focused the h1 on mount).
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const before = lastShown.current;
    lastShown.current = shown;
    if (before !== null && shown !== null && before !== shown) headingRef.current?.focus();
  }, [shown]);

  // Only a user's click moves the wizard (pushed, so the browser's Back works).
  const go = (id: ElectionStepId) => navigate(electionPagePath(electionId, id));

  const ctx: StepCtx = {
    electionId,
    sim,
    state,
    verification,
    facts,
    year: heading.year,
    setup,
    jobHere,
    checks,
    countData,
    sections,
    simEntry,
    teams,
    labels,
    countStarted,
    action,
  };

  return (
    <>
      <PageTitle
        documentTitle={shown === null ? undefined : stepDocumentTitle(shown, heading.title)}
      >
        {heading.title}
      </PageTitle>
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

      <div className="wizard-bar">
        <ProgressSteps
          steps={steps}
          ariaLabel="Election steps"
          compact
          nav={{
            shownId: shown,
            linkFor: (id) =>
              steps.find((s) => s.id === id)?.reachable === true
                ? electionPagePath(electionId, id as ElectionStepId)
                : null,
          }}
        />
      </div>

      {shown === null ? (
        <p role="status">Reading this election's signed records…</p>
      ) : (
        <>
          <StepBody shown={shown} ctx={ctx} headingRef={headingRef} />
          <ErrorAlert error={action.error} />
          <StepFooter
            shown={shown}
            nav={stepNav(shown, steps, input.cheats)}
            note={readyNote(shown, input, steps)}
            onGo={go}
          />
        </>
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

const STEP_LEADS: Readonly<Record<Exclude<ElectionStepId, 'register' | 'create'>, string>> = {
  setup:
    'Federal creates the election, the trustees each create a key and prove they hold it, federal ' +
    'signs the manifest and opens voting, and every state and county follows. Each check is ' +
    'ticked off only from what this browser verified against the federal key built into this site.',
  vote:
    'Simulated voters, and you, cast encrypted ballots to the county, the state and federal at ' +
    'once. The map shows turnout only: how many chose each team stays sealed until the count.',
  cheat:
    'Optional. Play a dishonest insider: change stored ballots before the count, then watch the ' +
    'cheating checks flag it and the count leave it out. Skip this step for an honest election.',
  close:
    'Closing voting is final: every database stops accepting ballots, and each county deletes ' +
    'which alias belongs to which voter.',
  count:
    'Federal starts the count, the trustees decrypt only the agreed totals, and every database ' +
    'checks every proof and publishes signed results. Each step is ticked off only from what this ' +
    'browser verified.',
  results:
    'Computed in your browser from the results whose signatures it verified, with the cheating ' +
    'checks next to them.',
};

function leadText(shown: ElectionStepId, year: number | null): string | null {
  if (shown === 'create') return null;
  if (shown === 'register') {
    return (
      'Voters register for a year, not for one election: everyone registered for ' +
      `${year ?? "the election's year"} can vote in it. Simulated voters register at their county ` +
      "as you would: a DMV check-in, the registrar's approval, the state DMV and federal duplicate " +
      'checks, and a passkey.'
    );
  }
  return STEP_LEADS[shown];
}

/** The step's heading (focused on a step change) and its lead, then the step's content. */
function StepBody({
  shown,
  ctx,
  headingRef,
}: {
  shown: ElectionStepId;
  ctx: StepCtx;
  headingRef: RefObject<HTMLHeadingElement | null>;
}) {
  const lead = leadText(shown, ctx.year);
  return (
    <>
      <h2 id="wizard-step" ref={headingRef} tabIndex={-1}>
        {stepHeading(shown)}
      </h2>
      {lead !== null && <p className="lead">{lead}</p>}
      {shown === 'create' && (
        <p>
          This election has been created. <Link to={PAGE_PATHS['elections-new']}>New election</Link>{' '}
          starts another one.
        </p>
      )}
      {shown === 'setup' && <SetupStepView ctx={ctx} />}
      {shown === 'register' && <RegisterStep ctx={ctx} />}
      {shown === 'vote' && <VoteStep ctx={ctx} />}
      {shown === 'cheat' && <CheatStep ctx={ctx} />}
      {shown === 'close' && <CloseStep ctx={ctx} />}
      {shown === 'count' && <CountStep ctx={ctx} />}
      {shown === 'results' && <ResultsStep ctx={ctx} />}
      {/* The job that disables Cheat or Count (another election's, or this one's vote) is shown
          next to it; Setup, Register, Vote and Close show it in their own panel. */}
      {(shown === 'cheat' || shown === 'count' || shown === 'results') && ctx.jobHere !== null && (
        <div className="panel">
          <SimJobView job={ctx.jobHere} />
        </div>
      )}
    </>
  );
}

const actionInfo = (a: SimAction) => SIM_ACTIONS.find((x) => x.action === a);

interface SimActionState {
  busy: SimAction | null;
  error: string | null;
  setError: (error: string | null) => void;
  run: (action: SimAction, register?: SimRegisterRequest) => Promise<void>;
  enabled: boolean;
}

/**
 * Starts one of the simulator's jobs for this election. One instance at page level, so a start
 * that fails after the user moved to another step still shows its error (named by its action).
 */
function useSimAction(sim: SimStatusState, electionId: string): SimActionState {
  const [busy, setBusy] = useState<SimAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (action: SimAction, register: SimRegisterRequest = {}) => {
    setError(null);
    setBusy(action);
    try {
      await sim.client.start(action, { electionId, register });
      sim.pollNow();
    } catch (err) {
      setError(`${actionInfo(action)?.label ?? action} did not start: ${describeError(err)}`);
    } finally {
      setBusy(null);
    }
  };
  return { busy, error, setError, run, enabled: actionsEnabled(sim.status) && busy === null };
}

function ErrorAlert({ error }: { error: string | null }) {
  return (
    <div aria-live="polite">
      {error !== null && (
        <Alert tone="error">
          <p>{error}</p>
        </Alert>
      )}
    </div>
  );
}

function CheatingChecksFor({ ctx }: { ctx: StepCtx }) {
  if (!ctx.sections.checks.show) return null;
  return (
    <CheatingChecks
      flags={ctx.checks.flags}
      alerts={ctx.checks.alerts}
      unreachable={ctx.checks.unreachable}
      paused={ctx.checks.paused}
      year={ctx.year}
    />
  );
}

function SetupStepView({ ctx }: { ctx: StepCtx }) {
  return (
    <div className="panel">
      <ProgressSteps steps={ctx.setup} ariaLabel="Setup steps" />
      {ctx.facts !== null && <p className="hint">{manifestCheckText(ctx.facts)}</p>}
      {ctx.jobHere !== null && <SimJobView job={ctx.jobHere} />}
    </div>
  );
}

function RegisterStep({ ctx }: { ctx: StepCtx }) {
  const { cfg } = useApp();
  const { sim, year, jobHere, action } = ctx;
  const [scale, setScale] = useState('');
  const status = sim.status;
  const current = status?.year.current ?? null;
  const line =
    status === null || current === null ? null : registeredVotersLine(cfg, current, status.voters);

  const register = () => {
    const parsed = parseScale(scale);
    if (!parsed.ok) {
      action.setError(parsed.message);
      return;
    }
    void action.run('register', parsed.request);
  };

  if (!sim.client.available) {
    return <SimStatusNotice failed failure={new SimUnavailableError()} />;
  }
  return (
    <div className="panel">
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
              disabled={!action.enabled}
              aria-busy={action.busy === 'register'}
              aria-describedby="sim-register-note"
              onClick={register}
            >
              {action.busy === 'register' ? 'Starting…' : 'Simulate registration'}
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
            {actionInfo('register')?.description}
          </p>
        </>
      )}
      {jobHere !== null && <SimJobView job={jobHere} />}
    </div>
  );
}

function VoteStep({ ctx }: { ctx: StepCtx }) {
  const { sim, electionId, state, jobHere, checks, action } = ctx;
  const closed = state === 'CLOSED' || state === 'TALLYING' || state === 'CERTIFIED';
  return (
    <>
      <div className="panel">
        {!sim.client.available ? (
          <SimStatusNotice failed failure={new SimUnavailableError()} />
        ) : (
          <>
            <PausedNote paused={sim.paused} />
            {sim.status === null && <SimStatusNotice failed={sim.failed} failure={sim.failure} />}
          </>
        )}
        {state === 'OPEN' ? (
          <>
            <h3>Voting is open</h3>
            <div className="sim-action-row">
              {sim.client.available && (
                <button
                  type="button"
                  disabled={!action.enabled}
                  aria-busy={action.busy === 'vote'}
                  aria-describedby="sim-vote-note"
                  onClick={() => void action.run('vote')}
                >
                  {action.busy === 'vote' ? 'Starting…' : 'Simulate voting'}
                </button>
              )}
              <Link className="button" to={voteWizardPath({ election: electionId })}>
                Vote yourself
              </Link>
            </div>
            <p className="hint" id="sim-vote-note">
              {sim.client.available && `${actionInfo('vote')?.description ?? ''} `}Vote yourself
              opens the voting wizard for this election: register for its year, sign in and cast
              your own encrypted ballot.
            </p>
          </>
        ) : closed ? (
          <p>Voting has closed.</p>
        ) : (
          <p className="hint">Simulate voting and Vote yourself start once voting is open.</p>
        )}
        {jobHere !== null && <SimJobView job={jobHere} />}
      </div>
      {state !== null && state !== 'DRAFT' && state !== 'KEY_CEREMONY' && (
        <TurnoutMap checks={checks} />
      )}
      <CheatingChecksFor ctx={ctx} />
    </>
  );
}

function CheatStep({ ctx }: { ctx: StepCtx }) {
  const { sim, electionId, teams, sections, simEntry, countStarted } = ctx;
  const cheat = sections.cheat;
  return (
    <>
      {cheat.show ? (
        sim.client.available ? (
          <CheatPanel
            sim={sim}
            electionId={electionId}
            teams={teams}
            section={cheat}
            cheats={simEntry?.cheats ?? []}
          />
        ) : (
          <SimStatusNotice failed failure={new SimUnavailableError()} />
        )
      ) : (
        <div className="panel">
          <p>
            {countStarted
              ? 'The count has started, so the stored ballots can no longer be changed here.'
              : 'Simulated cheating is possible while voting is open or closed, before the count.'}
          </p>
          {simEntry === null ? (
            // Not known (no simulator status, or it no longer lists this election): say so,
            // never "no cheating".
            <p className="hint">
              The simulator's list of the cheats done in this election is not available here. The
              cheating checks below come from the databases themselves.
            </p>
          ) : (
            <CheatsDone
              cheats={simEntry.cheats}
              teams={teams}
              emptyText="No cheating was simulated in this election."
            />
          )}
        </div>
      )}
      <CheatingChecksFor ctx={ctx} />
    </>
  );
}

function CloseStep({ ctx }: { ctx: StepCtx }) {
  const { sim, electionId, state, jobHere, action } = ctx;
  const [confirming, setConfirming] = useState(false);

  if (state === 'CLOSED' || state === 'TALLYING' || state === 'CERTIFIED') {
    return (
      <div className="panel">
        <p>
          <span className="badge badge-ok">Voting has closed</span> Federal's signed record 4
          (Closed) is verified in this browser.
        </p>
        {jobHere !== null && <SimJobView job={jobHere} />}
      </div>
    );
  }
  if (state !== 'OPEN') {
    return <p className="hint">Close voting is possible once voting is open.</p>;
  }
  if (!sim.client.available) {
    return (
      <div className="panel">
        <SimStatusNotice failed failure={new SimUnavailableError()} />
        <p className="hint">
          The election admin can also close voting on the Election admin page (Behind the scenes,
          below).
        </p>
      </div>
    );
  }
  return (
    <div className="panel">
      <PausedNote paused={sim.paused} />
      {sim.status === null && <SimStatusNotice failed={sim.failed} failure={sim.failure} />}
      <div className="sim-action-row">
        <button
          type="button"
          className="button-danger"
          disabled={!action.enabled}
          aria-busy={action.busy === 'close'}
          aria-describedby="sim-close-note"
          onClick={() => setConfirming(true)}
        >
          {action.busy === 'close' ? 'Starting…' : 'Close voting'}
        </button>
      </div>
      <p className="hint" id="sim-close-note">
        {actionInfo('close')?.description}
      </p>
      <ConfirmDialog
        open={confirming}
        title="Close voting?"
        confirmLabel="Close voting"
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          setConfirming(false);
          void action.run('close');
        }}
      >
        <p>{closeConfirmText(electionId)}</p>
        <p className="hint">This cannot be undone.</p>
      </ConfirmDialog>
      {jobHere !== null && <SimJobView job={jobHere} />}
    </div>
  );
}

function CountStep({ ctx }: { ctx: StepCtx }) {
  const { sections } = ctx;
  if (!sections.count.show) {
    return <p className="hint">The count is possible once voting has closed.</p>;
  }
  return (
    <CountPanel
      sim={ctx.sim}
      electionId={ctx.electionId}
      state={ctx.state}
      verification={ctx.verification}
      data={ctx.countData}
      section={sections.count}
      labels={ctx.labels}
      simCounted={ctx.simEntry?.count != null}
    />
  );
}

function ResultsStep({ ctx }: { ctx: StepCtx }) {
  return (
    <>
      {ctx.sections.totals.show ? (
        <TotalsPanel
          rows={ctx.countData.rows}
          teams={ctx.facts?.teams ?? []}
          flags={ctx.checks.flags}
          tiers={ctx.countData.tiers}
          simSummary={ctx.simEntry?.count ?? null}
          certified={ctx.state === 'CERTIFIED'}
        />
      ) : (
        <p className="hint">The totals appear once the count has started.</p>
      )}
      <CheatingChecksFor ctx={ctx} />
    </>
  );
}

/** Back / Next below the step, and the polite note when a later step became possible. */
function StepFooter({
  shown,
  nav,
  note,
  onGo,
}: {
  shown: ElectionStepId;
  nav: StepNav;
  note: { text: string; target: ElectionStepId } | null;
  onGo: (id: ElectionStepId) => void;
}) {
  const back = nav.back;
  const next = nav.next;
  return (
    <div className="wizard-nav">
      {/* Remounted per step: present at mount, so only a change while viewing is announced. */}
      <div key={shown} className="wizard-ready" aria-live="polite">
        {note !== null && (
          <p>
            {note.text}
            {note.target !== next?.id && (
              <>
                {' '}
                <button type="button" className="link-button" onClick={() => onGo(note.target)}>
                  Go to {ELECTION_STEP_NAMES[note.target]}
                </button>
              </>
            )}
          </p>
        )}
      </div>
      <div className="actions">
        {back !== null && (
          <button type="button" className="button-secondary" onClick={() => onGo(back.id)}>
            {back.label}
          </button>
        )}
        {next !== null && (
          <button
            type="button"
            disabled={!next.enabled}
            aria-describedby={next.reason !== null ? 'wizard-next-reason' : undefined}
            onClick={() => onGo(next.id)}
          >
            {next.label}
          </button>
        )}
      </div>
      {next !== null && next.reason !== null && (
        <p className="hint wizard-next-reason" id="wizard-next-reason">
          {next.reason}
        </p>
      )}
    </div>
  );
}

/**
 * This election's turnout per county, from every tier's GET /counts?election= (counts only), with
 * the cheating flags' outlines (use-election-checks polls both).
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
        them). How many chose each team stays sealed until the votes are counted. A dashed outline
        marks a county flagged for cheating (see Cheating checks).
        {checks.unreachable > 0 && ` ${checks.unreachable} servers did not answer.`}
      </p>
      <PausedNote paused={checks.paused} />
      <MapView colouring={colouring} caption="Turnout per county" />
    </section>
  );
}
