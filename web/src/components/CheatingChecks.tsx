// The "Cheating checks" section (DESIGN 11.4; Phase 5b spec 9.3): each flagged county with its
// flags, the reason in words and the reconcilers' evidence, and the counties that could not be
// checked. Everything is computed in this browser from public data (lib/flags.ts).
import { listCounties } from '@vs/shared';
import { useApp } from '../app-context.js';
import { evidenceLines, type CountyFlags } from '../lib/flags.js';
import type { CountyAlerts } from '../use-election-checks.js';
import { PausedNote } from './SimJob.js';

const NO_ALERTS: CountyAlerts = { county: null, state: null, federal: null };

export function CheatingChecks({
  flags,
  alerts,
  unreachable,
  paused,
  year,
}: {
  flags: readonly CountyFlags[] | null;
  alerts: ReadonlyMap<string, CountyAlerts>;
  unreachable: number;
  paused: number | null;
  year: number | null;
}) {
  const { cfg } = useApp();
  const names = new Map(listCounties(cfg).map((c) => [c.id, c.name]));
  const flagged = (flags ?? []).filter((f) => f.flagged);
  const unchecked = (flags ?? []).filter(
    (f) => !f.flagged && (f.flag2.unchecked !== null || f.registered === null),
  );
  // While voting is open: databases that differ right now, not (yet) a flag (a ballot in flight).
  const settling = (flags ?? []).filter(
    (f) => !f.flag2.flagged && (f.flag2.pending ?? null) !== null,
  );
  return (
    <section className="panel" aria-labelledby="checks-title">
      <h2 id="checks-title">Cheating checks</h2>
      <p className="hint">
        Computed in your browser from public data: each database's ballot and roster counts and its
        reconcile snapshot. Two checks per county: <strong>more votes than registered</strong> (any
        database holds more ballots, or its roster more voting aliases, than the state's registry
        has voters registered for {year ?? "the election's year"}) and{' '}
        <strong>the databases don't match</strong> (the county's, the state's and federal's
        snapshots differ; when two agree, the third is named as the odd one).
      </p>
      <PausedNote paused={paused} />
      {flags === null ? (
        <p role="status">Checking every county…</p>
      ) : (
        <div aria-live="polite">
          {flagged.length === 0 ? (
            <p>
              <span className="badge badge-ok">No flags</span>{' '}
              {settling.length === 0
                ? "No county is flagged: every county's three databases match and none holds more ballots or voting aliases than registered voters."
                : 'No county is flagged: none holds more ballots or voting aliases than registered voters, and no difference between databases has lasted long enough to count.'}
            </p>
          ) : (
            <>
              <p>
                <span className="badge badge-tier-mismatch">{flagged.length} flagged</span>{' '}
                {flagged.length === 1 ? 'One county is' : `${flagged.length} counties are`} flagged
                for cheating (a red dashed outline on the map).
              </p>
              <ul className="plain-list flag-list">
                {flagged.map((f) => (
                  <li key={f.countyId}>
                    <h3>{names.get(f.countyId) ?? f.countyId}</h3>
                    {f.flag1.flagged && (
                      <>
                        <p className="flag-name">Flag 1: more votes than registered</p>
                        <ul>
                          {f.flag1.reasons.map((r) => (
                            <li key={r}>{r}</li>
                          ))}
                        </ul>
                      </>
                    )}
                    {f.flag2.flagged && (
                      <>
                        <p className="flag-name">Flag 2: the databases don't match</p>
                        <p>{f.flag2.reason}</p>
                        <p className="hint">Evidence (the reconcilers' alerts):</p>
                        <ul>
                          {evidenceLines(cfg, f.countyId, alerts.get(f.countyId) ?? NO_ALERTS).map(
                            (line) => (
                              <li key={line}>{line}</li>
                            ),
                          )}
                        </ul>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
          {settling.length > 0 && (
            <>
              <h3>Differ right now</h3>
              <ul className="plain-list">
                {settling.map((f) => (
                  <li key={f.countyId}>
                    {names.get(f.countyId) ?? f.countyId}: {f.flag2.pending}
                  </li>
                ))}
              </ul>
            </>
          )}
          {unchecked.length > 0 && (
            <>
              <h3>Not fully checked</h3>
              <ul className="plain-list">
                {unchecked.map((f) => (
                  <li key={f.countyId}>
                    {names.get(f.countyId) ?? f.countyId}:{' '}
                    {[
                      ...(f.registered === null ? [f.flag1.reasons[0] ?? ''] : []),
                      ...(f.flag2.unchecked === null ? [] : [f.flag2.unchecked]),
                    ]
                      .filter((t) => t !== '')
                      .join('; ')}
                  </li>
                ))}
              </ul>
            </>
          )}
          {unreachable > 0 && (
            <p className="hint">
              {unreachable} {unreachable === 1 ? 'server' : 'servers'} did not answer.
            </p>
          )}
        </div>
      )}
    </section>
  );
}
