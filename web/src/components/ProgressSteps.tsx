// A list of steps with their marks (site restructure A4.7; Phase 5a: also the voting wizard's step
// bar and an election's setup steps). Each mark is shown as a glyph and a word (never by colour
// alone) and named for screen readers.
import { MARK_TEXT, type ProgressMark } from '../lib/register-flow.js';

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
}: {
  steps: readonly StepRow[];
  ariaLabel?: string;
  /** The step bar: short rows, the detail only for screen readers. */
  compact?: boolean;
}) {
  return (
    <ol className={compact ? 'progress-steps step-bar' : 'progress-steps'} aria-label={ariaLabel}>
      {steps.map((s) => (
        <li
          key={s.id}
          className={`progress-step mark-${s.mark}`}
          aria-current={s.mark === 'current' ? 'step' : undefined}
        >
          <span className="progress-mark" aria-hidden="true">
            {MARK_GLYPH[s.mark]}
          </span>
          <span className="progress-body">
            <strong>{s.label}</strong>
            <span className="visually-hidden"> ({MARK_TEXT[s.mark]})</span>{' '}
            <span className="progress-state" aria-hidden="true">
              {MARK_TEXT[s.mark]}
            </span>
            <span className={compact ? 'visually-hidden' : 'hint progress-detail'}>
              {compact ? `: ${s.detail}` : s.detail}
            </span>
          </span>
        </li>
      ))}
    </ol>
  );
}
