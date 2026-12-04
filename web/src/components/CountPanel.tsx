// The "Count" section of an election's page (DESIGN 12, 20; Phase 5b spec 9.3). At CLOSED: Count
// (POST /sim/count), with an optional lying trustee whose false decryption share federal must
// refuse. From TALLYING: the steps, each checked off only from what this browser verified (record
// 5, federal's signed count basis, every trustee's share proofs, every tier's signed results,
// record 6), the basis county by county, the trustees' shares with any refused upload, and every
// tier's results.
import { useId, useState } from 'react';
import { findTier, listTiers, listTrustees, type ElectionState } from '@vs/shared';
import { useApp } from '../app-context.js';
import { Alert } from '../components.js';
import {
  basisCountyText,
  countSteps,
  refusalText,
  tierResultsCell,
  type TierResultsCheck,
} from '../lib/count.js';
import type { SectionState } from '../lib/checks.js';
import type { FederalVerification } from '../lib/election.js';
import { describeError } from '../lib/messages.js';
import type { CountData } from '../use-count-data.js';
import type { SimStatusState } from '../use-sim-status.js';
import { ProgressSteps } from './ProgressSteps.js';
import { SimJobView } from './SimJob.js';

const TRUSTEE_STATUS: Record<
  'verified' | 'waiting' | 'invalid' | 'not_needed',
  { text: string; badge: string }
> = {
  verified: { text: 'Proofs verified here', badge: 'badge-ok' },
  waiting: { text: 'Waiting', badge: 'badge-waiting' },
  invalid: { text: 'Proof refused here', badge: 'badge-tier-mismatch' },
  not_needed: { text: 'Not needed', badge: 'badge-ok' },
};

export function CountPanel({
  sim,
  electionId,
  state,
  verification,
  data,
  section,
  labels,
  simCounted,
}: {
  sim: SimStatusState;
  electionId: string;
  state: ElectionState | null;
  verification: FederalVerification | null;
  data: CountData;
  section: Extract<SectionState, { show: true }>;
  /** Contest titles and team names of the verified manifest (untrusted text). */
  labels: ReadonlyMap<string, string>;
  /** The simulator already compared this election's count with its own tally. */
  simCounted: boolean;
}) {
  const { cfg } = useApp();
  const id = useId();
  const [liar, setLiar] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const job = sim.status?.job ?? null;
  const jobHere =
    job !== null && job.kind === 'count' && job.electionId === electionId ? job : null;
  const started = state === 'TALLYING' || state === 'CERTIFIED';
  const canPress =
    sim.client.available &&
    (state === 'CLOSED' || state === 'TALLYING' || (state === 'CERTIFIED' && !simCounted));
  const basis = data.count?.basis ?? null;

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      await sim.client.count(electionId, liar === '' ? null : liar);
      sim.pollNow();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>Count</h2>
      <p>
        Count runs the whole count as the federal election admin and the four trustees would:
        federal starts the count (it takes a fresh look at every county's three databases and signs
        the count basis), each trustee decrypts the agreed totals with their own key share and a
        proof, every county, state and federal database checks every proof and publishes its signed
        results, and federal certifies once the databases that agree publish the same numbers.
        Pressing again resumes where it stopped.
      </p>
      {canPress && (
        <>
          {(state === 'CLOSED' || state === 'TALLYING') && (
            <div className="field">
              <label htmlFor={`${id}-liar`}>A trustee lies in the count</label>
              <select
                id={`${id}-liar`}
                value={liar}
                aria-describedby={`${id}-liar-hint`}
                onChange={(e) => setLiar(e.target.value)}
              >
                <option value="">None</option>
                {listTrustees(cfg).map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
              <p className="hint" id={`${id}-liar-hint`}>
                Before its honest upload, the chosen trustee uploads its decryption shares with one
                county's number shifted. Its proof cannot verify, so federal must refuse it (and
                record the attempt); the count then completes with the honest shares.
              </p>
            </div>
          )}
          <div className="actions">
            <button
              type="button"
              disabled={!section.enabled || busy}
              aria-busy={busy}
              onClick={() => void run()}
            >
              {busy ? 'Starting…' : started ? 'Count (resume)' : 'Count'}
            </button>
          </div>
        </>
      )}
      {section.note !== null && <p className="hint">{section.note}</p>}
      <div aria-live="polite">
        {error !== null && (
          <Alert tone="error">
            <p>{error}</p>
          </Alert>
        )}
      </div>
      {jobHere !== null && <SimJobView job={jobHere} />}

      {started && (
        <>
          {data.oldServer && (
            <Alert tone="warning" title="This server cannot count yet">
              <p>Federal has no count routes: the demo server needs updating to match this site.</p>
            </Alert>
          )}
          {!data.oldServer && data.error !== null && (
            <p className="hint">Could not read federal's count: {data.error}</p>
          )}
          <h3>Checked in this browser</h3>
          <ProgressSteps
            steps={countSteps({
              v: verification,
              count: data.count,
              tiers: data.tiers,
              totalTiers: listTiers(cfg).length,
            })}
            ariaLabel="Count steps"
          />

          {basis !== null && basis.ok && (
            <>
              <h3>The count basis, county by county</h3>
              <p className="hint">
                What federal saw at each county's three databases when it started the count. A
                county is counted from the databases that agree; one that matches neither is named.
              </p>
              <ul className="plain-list count-list">
                {basis.basis.counties.map((c) => (
                  <li key={c.countyId}>{basisCountyText(cfg, c)}</li>
                ))}
              </ul>
            </>
          )}

          {data.count !== null && (
            <>
              <h3>The trustees' decryption shares</h3>
              <ul className="plain-list count-list">
                {data.count.trustees.map((t) => (
                  <li key={t.trusteeId}>
                    <strong>{t.name}</strong>{' '}
                    <span className={`badge ${TRUSTEE_STATUS[t.status].badge}`}>
                      {TRUSTEE_STATUS[t.status].text}
                    </span>
                    {t.detail !== null && <span className="hint"> · {t.detail}</span>}
                  </li>
                ))}
              </ul>
              {data.count.refusals.length > 0 && (
                <Alert tone="info" title="False decryption shares refused by federal">
                  <ul className="plain-list">
                    {data.count.refusals.map((r, i) => (
                      <li key={`${r.at}-${i}`}>{refusalText(cfg, r, labels)}</li>
                    ))}
                  </ul>
                </Alert>
              )}
            </>
          )}

          {data.tiers.length > 0 && <TierResultsList tiers={data.tiers} />}
        </>
      )}
    </section>
  );
}

/** Every tier's results, grouped Federal, then each state followed by its counties. */
function TierResultsList({ tiers }: { tiers: readonly TierResultsCheck[] }) {
  const { cfg } = useApp();
  const byId = new Map(tiers.map((t) => [t.tierId, t]));
  const groups = [
    { id: cfg.federal.id, label: 'Federal', ids: [cfg.federal.id] },
    ...cfg.states.map((s) => ({
      id: s.id,
      label: s.name,
      ids: [s.id, ...s.counties.map((c) => c.id)],
    })),
  ];
  return (
    <>
      <h3>Every database's results</h3>
      <p className="hint">
        Each result is a board entry signed by its database; this browser checks every signature
        against that database's key built into the site.
      </p>
      {groups.map((g) => (
        <div key={g.id}>
          <h4>{g.label}</h4>
          <ul className="plain-list count-list">
            {g.ids.map((tierId) => (
              <li key={tierId}>
                {findTier(cfg, tierId)?.name ?? tierId}: {tierResultsCell(byId.get(tierId) ?? null)}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </>
  );
}
