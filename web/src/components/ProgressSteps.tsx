// The Register to vote flow's progress view (site restructure A4.7): one row per real check, its
// mark shown as a glyph and a word (never by colour alone) and named for screen readers.
import { MARK_TEXT, type ProgressMark, type ProgressStep } from '../lib/register-flow.js';

const MARK_GLYPH: Record<ProgressMark, string> = {
  done: '✓',
  current: '…',
  pending: '○',
  failed: '✕',
  held: '!',
};

export function ProgressSteps({ steps }: { steps: readonly ProgressStep[] }) {
  return (
    <ol className="progress-steps" aria-label="Registration checks">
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
            <span className="hint progress-detail">{s.detail}</span>
          </span>
        </li>
      ))}
    </ol>
  );
}
