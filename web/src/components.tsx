// Small shared UI pieces. All server-provided text is rendered as React text (escaped).
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useApp } from './app-context.js';
import { useQueryParam } from './router.js';
import { countyChoices, isTierDeployed, NOT_DEPLOYED_MESSAGE } from './lib/tiers.js';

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
export function PageTitle({ children }: { children: string }) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    document.title = `${children} · VotingSystem`;
    ref.current?.focus();
  }, [children]);
  return (
    <h1 ref={ref} tabIndex={-1}>
      {children}
    </h1>
  );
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

/** Shown instead of a page's actions when the county's tier has no public URL yet. */
export function NotDeployedNotice() {
  return (
    <Alert tone="warning" title="Not available on the public site yet">
      <p>{NOT_DEPLOYED_MESSAGE}</p>
    </Alert>
  );
}

export function useTierDeployed(tierId: string): boolean {
  const { cfg, mode } = useApp();
  return isTierDeployed(cfg, tierId, mode);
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
