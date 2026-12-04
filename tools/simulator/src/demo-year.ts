// The demo year as the simulator sees it (Phase 5a spec 7.5; DESIGN 5, 7). Federal's GET /demo-year
// lists the signed "Start next year" records it stored; the simulator verifies each against the
// PINNED federal key (evaluateDemoYearRecords, the same reading the browser does) and never takes
// federal's unsigned `currentYear` on trust. Its current year is max(calendar year in
// America/Chicago, the newest record that verifies) while federal reports DEMO_YEAR_ENABLED on,
// else the calendar year (federal ignores its records then too). Read at startup (a failure is
// logged and the calendar year used), at the start of every job and at the end of a next_year job.
// Logs carry years, counts and codes only.
import { evaluateDemoYearRecords } from '@vs/crypto/election';
import {
  calendarYear,
  DemoYearStatusSchema,
  effectiveYear,
  type DemoYearStatus,
  type SimYearView,
} from '@vs/shared';
import type { SimContext } from './context.js';
import { TierError, type TierCall } from './tiers.js';

/** The simulator's year before it read federal: the calendar year, feature off, never checked. */
export function calendarYearView(now: Date): SimYearView {
  const year = calendarYear(now);
  return { calendar: year, current: year, enabled: false, checkedAt: null };
}

/**
 * The newest year among `status.records` that verifies under the pinned federal key, else null.
 * Refused records are counted in `refused` (never trusted).
 */
export function verifiedNewestYear(
  status: DemoYearStatus,
  federalPublicKey: string | null,
  at: Date,
): { newestYear: number | null; refused: number } {
  // No pinned key in the config: nothing can be verified, so nothing is trusted.
  if (federalPublicKey === null) return { newestYear: null, refused: status.records.length };
  const evaluation = evaluateDemoYearRecords(status.records, federalPublicKey, at);
  return { newestYear: evaluation.newestYear, refused: evaluation.refused.length };
}

/**
 * Reads federal's GET /demo-year and updates sim.year. Throws TierError when federal cannot be
 * asked or answers something invalid (sim.year is then left as it was).
 */
export async function refreshYear(
  sim: SimContext,
  signal: AbortSignal,
  options: Pick<TierCall<unknown>, 'maxTries' | 'timeoutMs'> = {},
): Promise<SimYearView> {
  const federal = sim.cfg.federal.id;
  const status = await sim.client.call(
    federal,
    { method: 'GET', path: '/demo-year', schema: DemoYearStatusSchema, ...options },
    signal,
  );
  if (status.tier !== federal) {
    throw new TierError('tier_error', federal, 200, 'invalid_answer');
  }
  const now = sim.now();
  const { newestYear, refused } = verifiedNewestYear(status, sim.cfg.federal.publicKey, now);
  if (refused > 0) {
    sim.log('warn', "federal's demo year records do not all verify", { refused });
  }
  const view: SimYearView = {
    calendar: calendarYear(now),
    current: effectiveYear(now, status.enabled ? newestYear : null),
    enabled: status.enabled,
    checkedAt: now.toISOString(),
  };
  if (view.current !== sim.year.current) {
    sim.log('info', 'demo year', { year: view.current, enabled: view.enabled });
  }
  sim.year = view;
  return structuredClone(view);
}

/** refreshYear at startup: one try, 5 s; a failure is logged and the calendar year kept. */
export async function refreshYearAtStartup(sim: SimContext): Promise<void> {
  try {
    await refreshYear(sim, new AbortController().signal, { maxTries: 1, timeoutMs: 5_000 });
  } catch (error) {
    if (!(error instanceof TierError)) throw error;
    sim.log('warn', 'demo year not read; using the calendar year', {
      code: error.errorCode ?? error.code,
    });
  }
}
