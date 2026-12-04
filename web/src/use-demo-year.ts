// The demo year as this browser verified it (lib/demo-year.ts): federal's GET /demo-year, its
// signed records checked against the pinned federal key. Read on mount, whenever `refreshKey`
// changes, and every 30 s while the page is visible.
import { useState } from 'react';
import { useApp } from './app-context.js';
import { calendarYearView, demoYearView, type DemoYearView } from './lib/demo-year.js';
import { fixedDelay } from './lib/polling.js';
import { usePolling } from './use-polling.js';

export const DEMO_YEAR_POLL_MS = 30_000;

export function useDemoYear(refreshKey: unknown = 0): DemoYearView | null {
  const { api, cfg } = useApp();
  const [view, setView] = useState<DemoYearView | null>(null);
  usePolling(
    async (isCurrent) => {
      try {
        const status = await api.demoYear(cfg.federal.id);
        if (isCurrent()) setView(demoYearView(cfg, status, new Date()));
        return { ok: true, running: false };
      } catch {
        if (isCurrent()) setView((v) => v ?? calendarYearView(new Date()));
        return { ok: false, running: false };
      }
    },
    fixedDelay(DEMO_YEAR_POLL_MS),
    refreshKey,
  );
  return view;
}
