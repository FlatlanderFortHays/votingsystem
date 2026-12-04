// Small shared UI pieces. All server-provided text is rendered as React text (escaped).
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { ElectionSummary } from '@vs/shared';
import { useApp } from './app-context.js';
import { useQueryParam } from './router.js';
import {
  manifestCheckText,
  manifestFacts,
  STATE_LABELS,
  type FederalVerification,
} from './lib/election.js';
import {
  countyChoices,
  isTierDeployed,
  NOT_DEPLOYED_MESSAGE,
  WRONG_SITE_MESSAGE,
} from './lib/tiers.js';

/** The selected county, kept in the `?county=` query parameter so links can carry it. */
export function useCounty(): [string, (countyId: string) => void] {
  const { cfg } = useApp();
  const [param, setParam] = useQueryParam('county');
  const choices = countyChoices(cfg);
  const selected = choices.find((c) => c.id === param)?.id ?? choices[0]?.id ?? '';
  return [selected, setParam];
}

export function CountySelect({
  value,
  onChange,
  label = 'County',
  disabled = false,
}: {
  value: string;
  onChange: (countyId: string) => void;
  label?: string;
  disabled?: boolean;
}) {
  const { cfg } = useApp();
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select id={id} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
        {cfg.states.map((s) => (
          <optgroup key={s.id} label={s.name}>
            {s.counties.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
    </div>
  );
}

/** h1 that receives focus when the page opens, so screen readers announce the new page. */
export function PageTitle({
  children,
  documentTitle,
}: {
  children: string;
  /** The tab's title when it differs from the h1 (the election wizard adds the step's name). */
  documentTitle?: string;
}) {
  const ref = useRef<HTMLHeadingElement>(null);
  // The title first, then the focus (as before the split), so the new title is in place when the
  // h1 is announced; the h1 is focused only when its own text changes.
  useEffect(() => {
    document.title = `${documentTitle ?? children} · VotingSystem`;
  }, [children, documentTitle]);
  useEffect(() => {
    ref.current?.focus();
  }, [children]);
  return (
    <h1 ref={ref} tabIndex={-1}>
      {children}
    </h1>
  );
}

/**
 * A ref for a step's `<h2 tabIndex={-1}>` that receives focus whenever `key` changes after the
 * first render (on the first render PageTitle already focuses the h1), so screen readers announce
 * each new step of a multi-step page.
 */
export function useFocusOnChange<T extends HTMLElement>(key: unknown) {
  const ref = useRef<T>(null);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    ref.current?.focus();
  }, [key]);
  return ref;
}

type Tone = 'info' | 'success' | 'warning' | 'error';

export function Alert({
  tone,
  title,
  children,
}: {
  tone: Tone;
  title?: string;
  children?: ReactNode;
}) {
  return (
    <div className={`alert alert-${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
      {title !== undefined && <p className="alert-title">{title}</p>}
      {children}
    </div>
  );
}

export function ErrorAlert({ message }: { message: string | null }) {
  if (message === null) return null;
  return (
    <Alert tone="error">
      <p>{message}</p>
    </Alert>
  );
}

/** Shown instead of a page's actions when this build cannot reach the tier servers. */
export function NotDeployedNotice() {
  const { target } = useApp();
  if (target.siteUrl !== undefined) {
    return (
      <Alert tone="warning" title="Open the demo at its own address">
        <p>
          {WRONG_SITE_MESSAGE} <a href={target.siteUrl}>{target.siteUrl}</a>
        </p>
      </Alert>
    );
  }
  return (
    <Alert tone="warning" title="Not available in this build of the site">
      <p>{NOT_DEPLOYED_MESSAGE}</p>
    </Alert>
  );
}

export function useTierDeployed(tierId: string): boolean {
  const { cfg, target } = useApp();
  return isTierDeployed(cfg, tierId, target);
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [copied, setCopied] = useState<'idle' | 'done' | 'failed'>('idle');
  useEffect(() => {
    if (copied === 'idle') return;
    const t = window.setTimeout(() => setCopied('idle'), 2500);
    return () => window.clearTimeout(t);
  }, [copied]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied('done');
    } catch {
      setCopied('failed');
    }
  };
  return (
    <button type="button" className="button-secondary" onClick={() => void copy()}>
      {copied === 'done' ? 'Copied' : copied === 'failed' ? 'Copy failed: select and copy' : label}
    </button>
  );
}

/** Re-renders every `intervalMs` with the current time. */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(t);
  }, [intervalMs]);
  return now;
}

export function formatTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export function formatRemaining(ms: number): string {
  if (ms <= 0) return 'expired';
  const total = Math.ceil(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** A hash shown short ('abcd-efgh-ijkl') with the full value in a tooltip and for screen readers. */
export function HashText({ hash, short }: { hash: string | null; short: string }) {
  if (hash === null) return <span className="muted">{short}</span>;
  return (
    <span className="mono hash" title={hash}>
      {short}
      <span className="visually-hidden"> (full hash {hash})</span>
    </span>
  );
}

/**
 * A modal <dialog> asking the user to confirm a final action. `open` drives showModal/close;
 * Escape and Cancel call `onCancel`.
 */
export function ConfirmDialog({
  open,
  title,
  confirmLabel,
  onCancel,
  onConfirm,
  children,
}: {
  open: boolean;
  title: string;
  confirmLabel: string;
  onCancel: () => void;
  onConfirm: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={`${id}-title`}
      onCancel={(e) => {
        e.preventDefault();
        onCancel();
      }}
    >
      {open && (
        <form
          method="dialog"
          onSubmit={(e) => {
            e.preventDefault();
            onConfirm();
          }}
        >
          <h2 id={`${id}-title`}>{title}</h2>
          {children}
          <div className="actions">
            <button type="submit" className="button-danger">
              {confirmLabel}
            </button>
            <button type="button" className="button-secondary" onClick={onCancel}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </dialog>
  );
}

/** Chooser for an election from federal's list (newest first). */
export function ElectionSelect({
  elections,
  value,
  onChange,
  disabled = false,
}: {
  elections: readonly ElectionSummary[];
  value: string;
  onChange: (electionId: string) => void;
  disabled?: boolean;
}) {
  const id = useId();
  const known = elections.some((e) => e.electionId === value);
  return (
    <div className="field">
      <label htmlFor={id}>Election</label>
      <select id={id} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
        {!known && value !== '' && <option value={value}>{value}</option>}
        {elections.map((e) => (
          <option key={e.electionId} value={e.electionId}>
            {e.electionId} ({STATE_LABELS[e.state]})
          </option>
        ))}
      </select>
    </div>
  );
}

/**
 * What this browser verified about federal's election detail, against the federal key pinned in
 * this site's build: the manifest signature and contents, and the lifecycle record chain.
 */
export function VerificationSummary({
  verification,
  recordCount,
}: {
  verification: FederalVerification;
  recordCount: number;
}) {
  const { manifest, records, pinnedKey } = verification;
  if (!pinnedKey) {
    return (
      <Alert tone="error" title="Cannot verify">
        <p>
          This site's build has no pinned federal key, so nothing federal says can be verified in
          this browser.
        </p>
      </Alert>
    );
  }
  return (
    <>
      {manifest === null ? (
        <Alert tone="info" title="Manifest not finalized yet">
          <p>
            Federal has not published a signed manifest for this election yet. It is finalized
            during the key ceremony, once all trustees have uploaded their public keys.
          </p>
        </Alert>
      ) : manifest.ok ? (
        <Alert tone="success" title="Manifest verified in this browser">
          <p>
            Federal's manifest signature verified in this browser against the federal key pinned in
            this site's build. The contests, ballot styles, tier keys and trustee list match the
            site's config, every trustee key has a valid proof of knowledge, and the joint key is
            their sum. {manifestCheckText(manifestFacts(manifest.manifest))}
          </p>
          <p>
            Manifest hash: <code className="code-block">{manifest.manifestHash}</code>
          </p>
        </Alert>
      ) : (
        <Alert tone="error" title={`Manifest refused (${manifest.reason})`}>
          <p>{manifest.detail}</p>
        </Alert>
      )}
      {records.ok ? (
        <Alert tone="success" title="Lifecycle records verified">
          <p>
            All {recordCount} lifecycle record{recordCount === 1 ? '' : 's'} carry a valid federal
            signature, follow each other in sequence and form an unbroken hash chain.
          </p>
        </Alert>
      ) : (
        <Alert
          tone="error"
          title={`Lifecycle record ${records.index + 1} refused (${records.reason})`}
        >
          <p>{records.detail}</p>
          <p>
            {records.verified.length} of {recordCount} records verified before it.
          </p>
        </Alert>
      )}
    </>
  );
}

/** Disables its button while `onClick` runs. */
export function AsyncButton({
  onClick,
  children,
  busyLabel,
  className,
  disabled = false,
  type = 'button',
}: {
  onClick?: () => Promise<void>;
  children: ReactNode;
  busyLabel?: string;
  className?: string;
  disabled?: boolean;
  type?: 'button' | 'submit';
}) {
  const [busy, setBusy] = useState(false);
  const run = async () => {
    if (onClick === undefined) return;
    setBusy(true);
    try {
      await onClick();
    } finally {
      setBusy(false);
    }
  };
  return (
    <button
      type={type}
      className={className}
      disabled={disabled || busy}
      aria-busy={busy}
      onClick={type === 'button' ? () => void run() : undefined}
    >
      {busy && busyLabel !== undefined ? busyLabel : children}
    </button>
  );
}
