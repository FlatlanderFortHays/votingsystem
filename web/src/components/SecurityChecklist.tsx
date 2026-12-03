// The ballot page's security checklist (Phase 4b spec 5.3): every check the page and the tiers
// run, named as it happens, its state shown as a glyph and a word (never by colour alone) and
// announced politely to screen readers. Deliberately visible: this is a privacy class's demo.
import type { SecurityCheck, SecurityCheckStatus } from '../lib/ballot-flow.js';
import { SECURITY_STATUS_TEXT } from '../lib/ballot-flow.js';

const GLYPH: Record<SecurityCheckStatus, string> = {
  todo: '○',
  running: '…',
  done: '✓',
  failed: '✕',
};

// The Register to vote flow's progress classes (styles.css), so both lists look alike.
const MARK: Record<SecurityCheckStatus, string> = {
  todo: 'pending',
  running: 'current',
  done: 'done',
  failed: 'failed',
};

export function SecurityChecklist({ checks }: { checks: readonly SecurityCheck[] }) {
  return (
    <details className="panel security-checklist" open>
      <summary>Security checks</summary>
      <ol className="progress-steps" aria-label="Security checks" aria-live="polite">
        {checks.map((c) => (
          <li
            key={c.id}
            className={`progress-step mark-${MARK[c.status]}`}
            aria-current={c.status === 'running' ? 'step' : undefined}
          >
            <span className="progress-mark" aria-hidden="true">
              {GLYPH[c.status]}
            </span>
            <span className="progress-body">
              <strong>{c.label}</strong>
              <span className="visually-hidden"> ({SECURITY_STATUS_TEXT[c.status]})</span>{' '}
              <span className="progress-state" aria-hidden="true">
                {SECURITY_STATUS_TEXT[c.status]}
              </span>
            </span>
          </li>
        ))}
      </ol>
    </details>
  );
}
