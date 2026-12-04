// A list of steps with their marks (site restructure A4.7; Phase 5a: also the voting wizard's step
// bar and an election's setup steps; the election wizard, 2026-12-04: a navigable bar whose
// reachable steps are links and whose shown step carries aria-current). Each mark is shown as a
// glyph and a word (never by colour alone) and named for screen readers.
import { MARK_TEXT, type ProgressMark } from '../lib/register-flow.js';
import { Link } from '../router.js';

const MARK_GLYPH: Record<ProgressMark, string> = {
  done: '✓',
  current: '…',
  pending: '○',
  failed: '✕',
  held: '!',
};

export interface StepRow {
  id: string;
  label: string;
  detail: string;
  mark: ProgressMark;
}

export function ProgressSteps({
  steps,
  ariaLabel = 'Registration checks',
  compact = false,
  nav,
}: {
  steps: readonly StepRow[];
  ariaLabel?: string;
  /** The step bar: short rows, the detail only for screen readers. */
  compact?: boolean;
  /** A navigable bar (the election wizard): links to the steps that can be opened. */
  nav?: {
    /** The row shown below the bar: it alone gets aria-current="step" and is never a link. */
    shownId: string | null;
    /** A row's link target, or null when it cannot be opened (rendered as plain text). */
    linkFor: (id: string) => string | null;
  };
}) {
  const className = compact
    ? nav === undefined
      ? 'progress-steps step-bar'
      : 'progress-steps step-bar step-bar-nav'
    : 'progress-steps';
  return (
    <ol className={className} aria-label={ariaLabel}>
      {steps.map((s) => {
        const current =
          nav === undefined
            ? s.mark === 'current'
              ? 'step'
              : undefined
            : s.id === nav.shownId
              ? 'step'
              : undefined;
        const to = nav === undefined || s.id === nav.shownId ? null : nav.linkFor(s.id);
        return (
          <li key={s.id} className={`progress-step mark-${s.mark}`} aria-current={current}>
            <span className="progress-mark" aria-hidden="true">
              {MARK_GLYPH[s.mark]}
            </span>
            <span className="progress-body">
              <strong>{to === null ? s.label : <Link to={to}>{s.label}</Link>}</strong>
              <span className="visually-hidden"> ({MARK_TEXT[s.mark]})</span>{' '}
              <span className="progress-state" aria-hidden="true">
                {MARK_TEXT[s.mark]}
              </span>
              <span className={compact ? 'visually-hidden' : 'hint progress-detail'}>
                {compact ? `: ${s.detail}` : s.detail}
              </span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}
