// The "Totals" section (DESIGN 12, 15; Phase 5b spec 9.3), from results verified in this browser
// only: the national popular vote and its winner (or a tie), the counties left out and why, each
// state's winner, each county's county / state / federal results side by side, the map coloured by
// the winning team (with the cheating flags on top), and the simulator's own tally compared with
// the count. Team names are untrusted text, rendered as text only.
import {
  compareWithSimulated,
  listCounties,
  listTiers,
  type JurisdictionsConfig,
  type SimCountSummary,
} from '@vs/shared';
import { useApp } from '../app-context.js';
import type { TierResultsCheck } from '../lib/count.js';
import type { CountyFlags } from '../lib/flags.js';
import { withFlags } from '../lib/map.js';
import {
  comparisonText,
  headlineOf,
  headlineText,
  popularVote,
  SIDE_MARK_TEXT,
  sideBySide,
  stateWinners,
  winnerColouring,
  winnerLabel,
  type CountyTotalsRow,
} from '../lib/totals.js';
import { MapView } from './MapView.js';

const ROLE_HEADERS = { county: 'County', state: 'State', federal: 'Federal' } as const;

export function TotalsPanel({
  rows,
  teams,
  flags,
  tiers,
  simSummary,
  certified,
}: {
  rows: readonly CountyTotalsRow[];
  teams: readonly { optionId: string; label: string }[];
  flags: readonly CountyFlags[] | null;
  tiers: readonly TierResultsCheck[];
  simSummary: SimCountSummary | null;
  /** Federal's record 6 verified in this browser. */
  certified: boolean;
}) {
  const { cfg } = useApp();
  const counted = rows.filter((r) => r.resolution.status === 'counted');
  const allWithheld = rows.length > 0 && rows.every((r) => r.resolution.status === 'withheld');
  const complete = tiers.filter((t) => t.status === 'complete').length;
  const total = listTiers(cfg).length;
  return (
    <section className="panel" aria-labelledby="totals-title">
      <h2 id="totals-title">Totals</h2>
      {allWithheld && teams.length > 0 ? (
        <p role="status">
          <strong>
            {headlineText(rows, popularVote(rows, headlineOf(cfg, teams)), teams, certified).text}
          </strong>
        </p>
      ) : counted.length === 0 || teams.length === 0 ? (
        <p role="status">
          Totals appear once the databases' results are verified ({complete} of {total} so far).
        </p>
      ) : (
        <TotalsBody
          cfg={cfg}
          rows={rows}
          teams={teams}
          flags={flags}
          simSummary={simSummary}
          complete={complete}
          total={total}
          certified={certified}
        />
      )}
    </section>
  );
}

function TotalsBody({
  cfg,
  rows,
  teams,
  flags,
  simSummary,
  complete,
  total,
  certified,
}: {
  cfg: JurisdictionsConfig;
  rows: readonly CountyTotalsRow[];
  teams: readonly { optionId: string; label: string }[];
  flags: readonly CountyFlags[] | null;
  simSummary: SimCountSummary | null;
  complete: number;
  total: number;
  certified: boolean;
}) {
  const headline = headlineOf(cfg, teams);
  const vote = popularVote(rows, headline);
  const states = stateWinners(cfg, rows, headline);
  const head = headlineText(rows, vote, teams, certified);
  const names = new Map(listCounties(cfg).map((c) => [c.id, c.name]));
  const label = (optionId: string) => teams.find((t) => t.optionId === optionId)?.label ?? optionId;
  const comparison =
    simSummary === null
      ? null
      : compareWithSimulated({
          headline,
          counted: rows
            .filter((r) => r.resolution.status === 'counted' && r.resolution.contests !== null)
            .map((r) => ({ countyId: r.countyId, contests: r.resolution.contests ?? [] })),
          simulated: simSummary.simulated,
        });
  return (
    <>
      <p className="hint">
        Computed in your browser from the per-county results whose signatures it verified (
        {complete} of {total} databases complete). The national popular vote decides.
      </p>
      <h3>Popular vote</h3>
      <ul className="plain-list totals-votes">
        {vote.perOption.map((p) => (
          <li key={p.optionId}>
            {label(p.optionId)}: <strong>{p.votes.toLocaleString('en-US')}</strong>
          </li>
        ))}
      </ul>
      <p>
        <strong>{head.text}</strong> <span className="hint">({head.hint})</span>
        {!head.final && (
          <span className="hint block">
            Not final: the winner is named once every county is counted and federal has certified
            the result.
          </span>
        )}
      </p>
      {vote.excluded.length > 0 && (
        <>
          <h4>Counties not in the totals</h4>
          <ul className="plain-list count-list">
            {vote.excluded.map((e) => (
              <li key={e.countyId}>
                {names.get(e.countyId) ?? e.countyId}: {e.why}
              </li>
            ))}
          </ul>
        </>
      )}

      <h3>State winners</h3>
      <div className="table-wrap">
        <table className="data-table stack-table">
          <caption className="visually-hidden">Each state's winner</caption>
          <thead>
            <tr>
              <th scope="col">State</th>
              {teams.map((t) => (
                <th scope="col" key={t.optionId}>
                  {t.label}
                </th>
              ))}
              <th scope="col">Winner</th>
            </tr>
          </thead>
          <tbody>
            {states.map((s) => (
              <tr key={s.stateId}>
                <th scope="row">
                  {cfg.states.find((x) => x.id === s.stateId)?.name ?? s.stateId}
                  <span className="hint block">
                    {s.counted} of {s.counties} counties counted
                  </span>
                </th>
                {s.perOption.map((p) => (
                  <td key={p.optionId} className="totals-votes" data-label={label(p.optionId)}>
                    {p.votes.toLocaleString('en-US')}
                  </td>
                ))}
                <td data-label="Winner">{winnerLabel(s.winner, teams)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h3>County results side by side</h3>
      <p className="hint">
        Each county's result as its own database, its state's and federal's published it. The
        databases that agree with the count basis must say the same; the odd one may say "disputed".
      </p>
      <div className="table-wrap">
        <table className="data-table stack-table">
          <caption className="visually-hidden">
            County, state and federal results of each county
          </caption>
          <thead>
            <tr>
              <th scope="col">County</th>
              {(['county', 'state', 'federal'] as const).map((r) => (
                <th scope="col" key={r}>
                  {ROLE_HEADERS[r]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.countyId}>
                <th scope="row">{names.get(row.countyId) ?? row.countyId}</th>
                {sideBySide(row, teams, headline.contestId).map((cell) => (
                  <td key={cell.role} data-label={ROLE_HEADERS[cell.role]}>
                    {cell.text}
                    <span className={`block side-mark-${cell.mark}`}>
                      {SIDE_MARK_TEXT[cell.mark]}
                    </span>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h3>Map</h3>
      <MapView
        colouring={withFlags(winnerColouring(cfg, rows, teams), flags ?? [], cfg)}
        caption="Winner per county"
      />

      <h3>Compared with the simulator</h3>
      <p>
        {comparison === null
          ? "The simulator's own tally appears after its Count job."
          : comparisonText(comparison)}
      </p>
    </>
  );
}
