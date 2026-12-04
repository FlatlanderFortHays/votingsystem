// Public election status (Phase 3): federal's lifecycle and manifest, verified in this browser
// against the federal key pinned in the site's build, and every tier's own view side by side
// (Phase 4a: all 19 tiers, grouped Federal, then each state followed by its counties, plus a county
// map coloured by each county tier's status). Phase 5b: from TALLYING on, each tier's "Results"
// (its GET /results, every signature checked here against that tier's pinned key, under the count
// basis verified here).
import { useCallback, useMemo, useRef, useState } from 'react';
import { listTiers, type ElectionDetail, type ElectionList } from '@vs/shared';
import { useApp } from '../app-context.js';
import {
  Alert,
  AsyncButton,
  ElectionSelect,
  ErrorAlert,
  HashText,
  NotDeployedNotice,
  PageTitle,
  VerificationSummary,
  formatTime,
  useTierDeployed,
} from '../components.js';
import { useQueryParam } from '../router.js';
import { MapView } from '../components/MapView.js';
import {
  countyStatuses,
  federalStateView,
  recordRows,
  shortHash,
  STATE_LABELS,
  TIER_ROW_LABELS,
  TIER_ROW_ORDER,
  tierRow,
  tierRowGroups,
  verifiedManifestHash,
  verifyFederalDetail,
  type FederalVerification,
  type TierRow,
} from '../lib/election.js';
import {
  tierResultsCell,
  verifiedRecord,
  verifyCount,
  verifyTierResults,
  type TierResultsCheck,
} from '../lib/count.js';
import { statusColouring } from '../lib/map.js';
import { describeError } from '../lib/messages.js';
import { fixedDelay } from '../lib/polling.js';
import { NOT_DEPLOYED_MESSAGE } from '../lib/tiers.js';
import { usePolling } from '../use-polling.js';

const POLL_MS = 5000;

const KIND_LABELS = { federal: 'Federal', state: 'State', county: 'County' } as const;

export function ElectionPage() {
  const { cfg } = useApp();
  const deployed = useTierDeployed(cfg.federal.id);
  return (
    <>
      <PageTitle>Election status</PageTitle>
      <p className="lead">
        Every tier keeps its own copy of the election's lifecycle, each step signed by the federal
        tier. This page asks all {listTiers(cfg).length} tiers for their view and checks federal's
        signatures itself, in your browser, against the federal key built into this site.
      </p>
      {deployed ? <ElectionStatus /> : <NotDeployedNotice />}
    </>
  );
}

function ElectionStatus() {
  const { cfg, api } = useApp();
  const [param, setParam] = useQueryParam('election');
  const [list, setList] = useState<ElectionList | null>(null);
  const [detail, setDetail] = useState<ElectionDetail | null>(null);
  const [rows, setRows] = useState<TierRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checkedAt, setCheckedAt] = useState<Date | null>(null);
  const [results, setResults] = useState<ReadonlyMap<string, TierResultsCheck> | null>(null);
  const shareCache = useRef(new Map<string, boolean>());
  // Only the newest refresh may write state (a slow answer for another election is dropped).
  const generation = useRef(0);

  const selected = param ?? list?.elections[0]?.electionId ?? null;

  const refresh = useCallback(async () => {
    const mine = ++generation.current;
    const current = () => mine === generation.current;
    try {
      const nextList = await api.listElections();
      if (!current()) return;
      setList(nextList);
      const electionId = param ?? nextList.elections[0]?.electionId ?? null;
      if (electionId === null) {
        setDetail(null);
        setRows(null);
        setError(null);
        return;
      }
      const nextDetail = await api.electionDetail(electionId);
      const verification = verifyFederalDetail(cfg, nextDetail);
      const federal = { detail: nextDetail, verification };
      const nextRows = await Promise.all(
        listTiers(cfg).map((t) =>
          api.tierElectionStatus(t.id, electionId).then(
            (status) => tierRow(cfg, t.id, federal, { ok: true, status }),
            (error: unknown) => tierRow(cfg, t.id, federal, { ok: false, error }),
          ),
        ),
      );
      // Phase 5b: from TALLYING on, every tier's results under the basis verified here.
      let nextResults: Map<string, TierResultsCheck> | null = null;
      if (verifiedRecord(verification, 5) !== null) {
        nextResults = new Map();
        try {
          const view = await api.countView(electionId);
          const count = verifyCount(cfg, verification, view, shareCache.current);
          if (count.basis !== null && count.basis.ok) {
            const basisHash = count.basis.basisHash;
            const checks = await Promise.all(
              listTiers(cfg).map((t) =>
                api.tierResults(t.id, electionId).then(
                  (answer) => verifyTierResults(cfg, t.id, basisHash, answer, electionId),
                  () => verifyTierResults(cfg, t.id, basisHash, null, electionId),
                ),
              ),
            );
            nextResults = new Map(checks.map((c) => [c.tierId, c]));
          }
        } catch {
          // federal's count view did not answer: every Results cell says "–"
        }
      }
      if (!current()) return;
      setDetail(nextDetail);
      setRows(nextRows);
      setResults(nextResults);
      setError(null);
      setCheckedAt(new Date());
    } catch (err) {
      if (current()) setError(describeError(err));
    }
  }, [api, cfg, param]);

  // Every 5 s while the page is visible (hosting spec 5.5); the next poll is scheduled only after
  // the previous one ended, so polls never overlap. A new election choice restarts it.
  usePolling(
    async () => {
      await refresh();
      return { ok: true, running: false };
    },
    fixedDelay(POLL_MS),
    refresh,
  );

  const verification = useMemo(
    () => (detail === null ? null : verifyFederalDetail(cfg, detail)),
    [cfg, detail],
  );

  return (
    <>
      <div className="toolbar">
        {list !== null && list.elections.length > 0 && selected !== null ? (
          <ElectionSelect elections={list.elections} value={selected} onChange={setParam} />
        ) : (
          <span />
        )}
        <div className="actions">
          <AsyncButton className="button-secondary" onClick={refresh} busyLabel="Refreshing…">
            Refresh
          </AsyncButton>
        </div>
      </div>
      <div aria-live="polite">
        <ErrorAlert message={error} />
      </div>
      {list === null ? (
        error === null && <p role="status">Loading…</p>
      ) : selected === null ? (
        <Alert tone="info" title="No election yet">
          <p>The federal election office has not created an election yet.</p>
        </Alert>
      ) : detail === null || verification === null || detail.electionId !== selected ? (
        error === null && <p role="status">Loading…</p>
      ) : (
        <>
          <section className="panel" aria-labelledby="election-title">
            <h2 id="election-title">
              {verification.manifest?.ok === true
                ? verification.manifest.manifest.title
                : detail.title}
            </h2>
            <dl className="details">
              <dt>Election id</dt>
              <dd className="mono">{detail.electionId}</dd>
              <dt>State (verified here)</dt>
              <dd>
                <VerifiedState detail={detail} verification={verification} />
              </dd>
              {verification.manifest?.ok === true && (
                <>
                  <dt>Voting window</dt>
                  <dd>
                    {formatTime(verification.manifest.manifest.opensAt)} to{' '}
                    {formatTime(verification.manifest.manifest.closesAt)}
                  </dd>
                </>
              )}
            </dl>
            <VerificationSummary verification={verification} recordCount={detail.records.length} />
          </section>

          <section aria-labelledby="tiers-title">
            <h2 id="tiers-title">Every tier</h2>
            <p className="hint">
              Each tier applies federal's signed records only after verifying them itself. “Match”
              means the tier holds the same latest record and manifest that this browser verified.
              {results !== null &&
                " Results: how many of its counties each tier has published, each result's " +
                  "signature checked in this browser against that tier's key."}
              {checkedAt !== null && <> Last checked {checkedAt.toLocaleTimeString()}.</>}
            </p>
            {rows !== null && (
              <>
                <MapView
                  colouring={statusColouring(
                    countyStatuses(cfg, rows),
                    TIER_ROW_LABELS,
                    TIER_ROW_ORDER,
                  )}
                  caption="County tiers: do they hold the same election as federal?"
                />
                <TierTable rows={rows} results={results} />
              </>
            )}
          </section>

          <section aria-labelledby="records-title">
            <h2 id="records-title">Lifecycle records (federal)</h2>
            <RecordTable detail={detail} verification={verification} />
            <p className="hint">
              Manifest hash verified in this browser:{' '}
              <HashText
                hash={verifiedManifestHash(verification)}
                short={shortHash(verifiedManifestHash(verification))}
              />
            </p>
          </section>
        </>
      )}
    </>
  );
}

/**
 * The state of the last lifecycle record this browser verified. Federal's own `state` field is
 * unsigned: it is shown only as a claim, and only when it differs from the verified state.
 */
function VerifiedState({
  detail,
  verification,
}: {
  detail: ElectionDetail;
  verification: FederalVerification;
}) {
  const view = federalStateView(detail, verification);
  return (
    <>
      {view.verified === null ? 'Not verified' : STATE_LABELS[view.verified]}
      {!view.agrees && (
        <span className="hint block">
          Federal claims {STATE_LABELS[view.claimed]}, which its signed records do not show (not
          verified).
        </span>
      )}
    </>
  );
}

function TierTable({
  rows,
  results,
}: {
  rows: TierRow[];
  results: ReadonlyMap<string, TierResultsCheck> | null;
}) {
  const { cfg } = useApp();
  const span = results === null ? 6 : 7;
  return (
    <div className="table-wrap">
      <table className="data-table">
        <thead>
          <tr>
            <th scope="col">Tier</th>
            <th scope="col">State</th>
            <th scope="col">Manifest hash</th>
            <th scope="col">Record</th>
            <th scope="col">Board entry</th>
            <th scope="col">Status</th>
            {results !== null && <th scope="col">Results</th>}
          </tr>
        </thead>
        {tierRowGroups(cfg, rows).map((g) => (
          <tbody key={g.id}>
            <tr className="group-row">
              <th scope="colgroup" colSpan={span}>
                {g.label}
              </th>
            </tr>
            {g.rows.map((r) => (
              <tr key={r.tierId}>
                <th scope="row">
                  {r.name}
                  <span className="hint block">{KIND_LABELS[r.kind]}</span>
                </th>
                <td>{r.state === null ? '–' : STATE_LABELS[r.state]}</td>
                <td>
                  <HashText hash={r.manifestHash} short={shortHash(r.manifestHash)} />
                </td>
                <td>{r.recordSeq === null ? '–' : `#${r.recordSeq}`}</td>
                <td>{r.boardSeq === null ? '–' : `#${r.boardSeq}`}</td>
                <td>
                  <span className={`badge badge-tier-${r.status}`}>
                    {TIER_ROW_LABELS[r.status]}
                  </span>
                  {r.status === 'not_deployed' && (
                    <span className="hint block">{NOT_DEPLOYED_MESSAGE}</span>
                  )}
                  {r.problem !== null && <span className="hint block">{r.problem}</span>}
                </td>
                {results !== null && (
                  <td>
                    {results.size === 0 ? '–' : tierResultsCell(results.get(r.tierId) ?? null)}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        ))}
      </table>
    </div>
  );
}

export function RecordTable({
  detail,
  verification,
}: {
  detail: ElectionDetail;
  verification: FederalVerification;
}) {
  const rows = recordRows(detail, verification);
  return (
    <div className="table-wrap">
      <table className="data-table">
        <thead>
          <tr>
            <th scope="col">#</th>
            <th scope="col">Step</th>
            <th scope="col">Signed at</th>
            <th scope="col">Verified here</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ key, record, verified }) => (
            <tr key={key}>
              <td>{record.seq}</td>
              <td>
                {record.from === null ? 'Created' : STATE_LABELS[record.from]} →{' '}
                {STATE_LABELS[record.to]}
              </td>
              <td>{formatTime(record.at)}</td>
              <td>{verified ? 'Yes' : 'No'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
