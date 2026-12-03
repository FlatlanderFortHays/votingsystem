// The three confirmation lines of a cast (DESIGN 10.4): one per tier, each naming the choice, each
// checked in this page against that tier's PINNED key and the tracking code computed here. A
// mismatch is shown in the error colour with what was reported to the other two tiers. Nothing
// here is stored: the lines live only in the ballot page's memory.
import type { MismatchReport, TierLine, TierRole } from '@vs/voting-client';
import { useNow } from '../components.js';
import { confirmationLineText, reportText, ROLES } from '../lib/ballot-flow.js';

export function ConfirmationLines({
  lines,
  labels,
  choiceLabel,
  reports = [],
}: {
  lines: Readonly<Record<TierRole, TierLine>>;
  labels: Readonly<Record<TierRole, string>>;
  choiceLabel: string;
  reports?: readonly MismatchReport[];
}) {
  // Ticks so "next try in N s" counts down.
  const now = useNow(1000);
  return (
    <ul className="plain-list confirmation-lines" aria-label="Confirmations from the three tiers">
      {ROLES.map((role) => {
        const line = lines[role];
        const bad =
          line.state === 'mismatch' || line.state === 'refused' || line.state === 'gave_up';
        const mine = reports.filter((r) => r.accused === role);
        return (
          <li
            key={role}
            className={`confirmation-line confirmation-${line.state}${bad ? ' confirmation-bad' : ''}`}
          >
            <span className="confirmation-text">
              {confirmationLineText(line, labels[role], choiceLabel, now)}
            </span>
            {line.state === 'confirmed' && line.signed !== null && (
              <span className="hint">
                {' '}
                Signed at {line.signed.confirmation.receivedAt}; signature checked against this
                database&apos;s key built into this site.
              </span>
            )}
            {line.problem !== null && line.state !== 'confirmed' && (
              <span className="hint confirmation-problem"> {line.problem.message}</span>
            )}
            {mine.length > 0 && (
              <ul className="confirmation-reports">
                {mine.map((r) => (
                  <li key={`${r.accused}-${r.to}`}>{reportText(r, labels)}</li>
                ))}
              </ul>
            )}
          </li>
        );
      })}
    </ul>
  );
}
