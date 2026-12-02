// Home (DESIGN 15; site restructure A2): the two choices, Vote and Manage Election, then the county
// map for the newest election, coloured by registered voters (the state's registry count, DESIGN
// 11.4). The test controls live under Manage Election -> Dev options. On a build without the tier
// servers the map shows "no data" and no tier request is made.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ElectionSummary, TierCounts } from '@vs/shared';
import { useApp } from '../app-context.js';
import { NotDeployedNotice, PageTitle, useTierDeployed } from '../components.js';
import { MapView } from '../components/MapView.js';
import { STATE_LABELS } from '../lib/election.js';
import {
  noDataColouring,
  registeredColouring,
  registeredCounts,
  type MapColouring,
} from '../lib/map.js';
import { fixedDelay } from '../lib/polling.js';
import { electionStatusPath, PAGE_PATHS } from '../lib/routes.js';
import { Link } from '../router.js';
import { usePolling } from '../use-polling.js';

const MAP_POLL_MS = 5000;

export function HomePage() {
  const { cfg } = useApp();
  const deployed = useTierDeployed(cfg.federal.id);
  return (
    <>
      <PageTitle>VotingSystem</PageTitle>
      <p className="lead">
        A simulated online voting system for a CSCI 625 Security and Privacy class project.{' '}
        <strong>It is not for real elections</strong>, and every identity in it is made up.
      </p>

      <ul className="choice-grid" aria-label="Choose what to do">
        <li className="choice-card">
          <h2>
            <Link to={PAGE_PATHS.vote}>Vote</Link>
          </h2>
          <p>Register to vote, then sign in with your passkey and vote in an open election.</p>
        </li>
        <li className="choice-card">
          <h2>
            <Link to={PAGE_PATHS.manage}>Manage Election</Link>
          </h2>
          <p>
            The election officials' side: run the election, act as a county registrar, watch every
            tier, and the dev options.
          </p>
        </li>
      </ul>

      {deployed ? (
        <HomeMap />
      ) : (
        <section aria-labelledby="map-title">
          <h2 id="map-title">{cfg.ballotTemplate.title}</h2>
          <MapView colouring={noDataColouring('Registered voters')} caption="Registered voters" />
          <NotDeployedNotice />
        </section>
      )}

      <section aria-labelledby="how">
        <h2 id="how">How registration works</h2>
        <p>
          You apply at your <strong>county</strong>. A county registrar checks your ID in person and
          approves the application; the county then asks the <strong>state</strong> to compare it
          with the state's DMV record and to make sure you are not already registered in that state.
          The state sends the <strong>federal</strong> tier only a keyed fingerprint of your name,
          date of birth and the last four digits of your SSN, so the federal tier can spot the same
          person registered in two states without ever seeing who you are. Your personal details
          stay at the county and the state. Once you are registered, the registrar gives you a
          one-time enrollment code, and you use it to create a passkey on your own device. In this
          demo a simulated registrar approves applications from the website within seconds, and your
          enrollment code appears in your own browser tab instead of arriving by mail.
        </p>
      </section>
    </>
  );
}

/** The map for the newest election, refreshed every 5 s while the page is visible. */
function HomeMap() {
  const { cfg, api } = useApp();
  const [election, setElection] = useState<ElectionSummary | null | undefined>(undefined);
  const [colouring, setColouring] = useState<MapColouring>(() =>
    noDataColouring('Registered voters'),
  );
  const [reachable, setReachable] = useState<number | null>(null);
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++generation.current;
    const tierIds = cfg.states.flatMap((s) => [s.id, ...s.counties.map((c) => c.id)]);
    const [list, ...counts] = await Promise.allSettled([
      api.listElections(),
      ...tierIds.map((id) => api.tierCounts(id)),
    ]);
    if (mine !== generation.current) return;
    setElection(list?.status === 'fulfilled' ? (list.value.elections[0] ?? null) : undefined);
    const answers = new Map<string, TierCounts>();
    counts.forEach((r, i) => {
      if (r.status === 'fulfilled') answers.set(tierIds[i] as string, r.value);
    });
    setReachable(answers.size);
    setColouring(
      answers.size === 0
        ? noDataColouring('Registered voters')
        : registeredColouring(registeredCounts(cfg, answers)),
    );
  }, [api, cfg]);

  // Every 5 s while the page is visible (hosting spec 5.5).
  usePolling(async () => {
    await refresh();
    return { ok: true, running: false };
  }, fixedDelay(MAP_POLL_MS));
  useEffect(
    () => () => {
      generation.current++; // an answer arriving after unmount is dropped
    },
    [],
  );

  const tierCount = cfg.states.reduce((n, s) => n + 1 + s.counties.length, 0);
  return (
    <section aria-labelledby="map-title">
      <h2 id="map-title">
        {cfg.ballotTemplate.title}
        {election !== undefined && election !== null && (
          <>
            {' '}
            <span className={`badge badge-state-${election.state}`}>
              {STATE_LABELS[election.state]}
            </span>
          </>
        )}
      </h2>
      <p className="hint">
        {election === undefined ? (
          'Asking the federal tier for the newest election…'
        ) : election === null ? (
          'No election has been created yet.'
        ) : (
          <>
            Newest election:{' '}
            <Link to={electionStatusPath(election.electionId)}>
              <span className="mono">{election.electionId}</span>
            </Link>
            .
          </>
        )}{' '}
        Each county is coloured by its registered voters as the state's registry counts them.
        {reachable !== null && reachable < tierCount && (
          <>
            {' '}
            {tierCount - reachable} of {tierCount} state and county servers did not answer.
          </>
        )}
      </p>
      <MapView colouring={colouring} caption="Registered voters per county" />
    </section>
  );
}

export function NotFoundPage() {
  return (
    <>
      <PageTitle>Page not found</PageTitle>
      <p>There is no page at this address.</p>
      <p>
        <Link to="/">Go to the home page</Link>
      </p>
    </>
  );
}
