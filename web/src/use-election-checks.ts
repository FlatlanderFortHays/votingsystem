// The cheating checks' data (DESIGN 11.4; Phase 5b spec 9.3), polled while the page is visible:
// every 10 s while voting is open, every 30 s after. Every tier's GET /counts?election= and GET
// /reconcile/summary?election= (in parallel), then GET /alerts?election=&county= at the three tiers
// of each flagged county when its digests changed or 30 s passed (alertsDue). While voting is open a
// mismatch first seen in this poll is not looked into yet (a ballot may be in flight), and flag 2 is
// raised only once an alert backs it or it has lasted FLAG2_GRACE_MS (applyFlag2Grace, review F1).
// A 429 keeps the last data with "Refresh paused". Only public counts, hashes and alerts: nothing is
// stored.
import { useRef, useState } from 'react';
import {
  listTiers,
  TIER_ROLES,
  type AlertRecord,
  type ElectionState,
  type ReconcileSummary,
  type TierCounts,
  type TierRole,
} from '@vs/shared';
import { useApp } from './app-context.js';
import { ApiError } from './lib/api.js';
import {
  alertsDue,
  applyFlag2Grace,
  computeFlags,
  countyDigestKey,
  countyTiers,
  hasMismatchAlert,
  type CountyFlags,
  type MismatchSeen,
} from './lib/flags.js';
import { usePolling } from './use-polling.js';

export const CHECKS_OPEN_MS = 10_000;
export const CHECKS_LATER_MS = 30_000;

export type CountyAlerts = Record<TierRole, AlertRecord[] | null>;

export interface ElectionChecks {
  counts: ReadonlyMap<string, TierCounts>;
  summaries: ReadonlyMap<string, ReconcileSummary>;
  /** County id -> the three tiers' alerts (flagged counties only). */
  alerts: ReadonlyMap<string, CountyAlerts>;
  flags: CountyFlags[] | null;
  /** Tiers that answered neither /counts nor /reconcile/summary in the last poll. */
  unreachable: number;
  /** Seconds of a 429 pause while the last data stays shown. */
  paused: number | null;
}

const EMPTY: ElectionChecks = {
  counts: new Map(),
  summaries: new Map(),
  alerts: new Map(),
  flags: null,
  unreachable: 0,
  paused: null,
};

export function useElectionChecks(
  electionId: string,
  input: { state: ElectionState | null; year: number | null },
): ElectionChecks {
  const { api, cfg } = useApp();
  const [data, setData] = useState<ElectionChecks>(EMPTY);
  const alertsMeta = useRef(new Map<string, { key: string; atMs: number }>());
  const alertsCache = useRef(new Map<string, CountyAlerts>());
  const mismatchSeen = useRef(new Map<string, MismatchSeen>());
  const active =
    input.state === 'OPEN' ||
    input.state === 'CLOSED' ||
    input.state === 'TALLYING' ||
    input.state === 'CERTIFIED';
  const open = input.state === 'OPEN';

  usePolling(
    async (isCurrent) => {
      if (!active || input.year === null) return { ok: false, running: false };
      const year = input.year;
      const tierIds = listTiers(cfg).map((t) => t.id);
      const [countResults, summaryResults] = await Promise.all([
        Promise.allSettled(tierIds.map((id) => api.tierCounts(id, electionId))),
        Promise.allSettled(tierIds.map((id) => api.reconcileSummary(id, electionId))),
      ]);
      const counts = new Map<string, TierCounts>();
      const summaries = new Map<string, ReconcileSummary>();
      const limit: { seconds: number | null } = { seconds: null };
      const noteLimit = (reason: unknown): void => {
        if (reason instanceof ApiError && reason.status === 429) {
          limit.seconds = Math.max(
            limit.seconds ?? 0,
            reason.retryAfterSeconds ?? CHECKS_LATER_MS / 1000,
          );
        }
      };
      let unreachable = 0;
      tierIds.forEach((id, i) => {
        const c = countResults[i] as PromiseSettledResult<TierCounts>;
        const s = summaryResults[i] as PromiseSettledResult<ReconcileSummary>;
        if (c.status === 'fulfilled') counts.set(id, c.value);
        else noteLimit(c.reason);
        if (s.status === 'fulfilled') summaries.set(id, s.value);
        else noteLimit(s.reason);
        if (c.status === 'rejected' && s.status === 'rejected') unreachable += 1;
      });
      const paused = limit.seconds;
      if (paused !== null) {
        // Too many requests from this address: keep what is shown, say so.
        if (isCurrent()) setData((prev) => ({ ...prev, paused }));
        return { ok: false, running: false };
      }

      const raw = computeFlags(cfg, { electionId, year, counts, summaries });
      const now = Date.now();
      await Promise.all(
        raw
          // While open, a mismatch seen for the first time is most likely a ballot in flight.
          .filter((f) => f.flag2.flagged && (!open || mismatchSeen.current.has(f.countyId)))
          .map(async (f) => {
            const cached = alertsCache.current.get(f.countyId);
            // Once an alert backs the flag, new ballots moving the digests do not refetch every poll.
            const key = hasMismatchAlert(f.countyId, cached)
              ? 'confirmed'
              : countyDigestKey(cfg, summaries, electionId, f.countyId);
            if (!alertsDue(alertsMeta.current.get(f.countyId) ?? null, key, now)) return;
            const tiers = countyTiers(cfg, f.countyId);
            const answers = await Promise.allSettled(
              TIER_ROLES.map((role) => api.tierAlerts(tiers[role], electionId, f.countyId)),
            );
            const record = {} as CountyAlerts;
            TIER_ROLES.forEach((role, i) => {
              const a = answers[i] as PromiseSettledResult<{ tier: string; alerts: AlertRecord[] }>;
              record[role] =
                a.status === 'fulfilled' && a.value.tier === tiers[role] ? a.value.alerts : null;
            });
            alertsCache.current.set(f.countyId, record);
            alertsMeta.current.set(f.countyId, { key, atMs: now });
          }),
      );
      const graced = applyFlag2Grace(raw, {
        open,
        nowMs: now,
        seen: mismatchSeen.current,
        alerts: alertsCache.current,
        recheckSeconds: Math.round(CHECKS_OPEN_MS / 1000),
      });
      mismatchSeen.current = graced.seen;
      const flags = graced.flags;
      const alerts = new Map<string, CountyAlerts>();
      for (const f of flags) {
        const a = alertsCache.current.get(f.countyId);
        if (f.flag2.flagged && a !== undefined) alerts.set(f.countyId, a);
      }
      if (isCurrent()) {
        setData({ counts, summaries, alerts, flags, unreachable, paused: null });
      }
      return { ok: counts.size > 0 || summaries.size > 0, running: false };
    },
    () => (open ? CHECKS_OPEN_MS : CHECKS_LATER_MS),
    `${electionId}/${String(active)}/${String(open)}/${String(input.year)}`,
  );

  return active ? data : EMPTY;
}
