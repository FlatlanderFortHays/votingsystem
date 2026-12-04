// The count's data (DESIGN 12; Phase 5b spec 9.3), polled while the page is visible: federal's
// count view and every tier's GET /results, every 10 s while the verified state is TALLYING, every
// 60 s once CERTIFIED until every tier's results are complete (then it stops). Everything is
// verified in this browser (lib/count.ts): the basis, every trustee's share proofs (cached per
// upload) and every result's signature against its tier's pinned key. Nothing is stored.
import { useMemo, useRef, useState } from 'react';
import { listTiers, type CountView, type ElectionState, type TierResults } from '@vs/shared';
import { useApp } from './app-context.js';
import { ApiError } from './lib/api.js';
import {
  verifyCount,
  verifyTierResults,
  type CountVerification,
  type TierResultsCheck,
} from './lib/count.js';
import type { FederalVerification } from './lib/election.js';
import { describeError } from './lib/messages.js';
import { countyRows, type CountyTotalsRow } from './lib/totals.js';
import { usePolling } from './use-polling.js';

export const COUNT_TALLYING_MS = 10_000;
export const COUNT_CERTIFIED_MS = 60_000;
const STOPPED_MS = 24 * 60 * 60 * 1000;

export interface CountData {
  view: CountView | null;
  count: CountVerification | null;
  tiers: TierResultsCheck[];
  rows: CountyTotalsRow[];
  /** Why federal's count view could not be read (e.g. a server before Phase 5b). */
  error: string | null;
  /** True when federal answered 404 for the count view or /results (a server before Phase 5b). */
  oldServer: boolean;
}

export function useCountData(
  electionId: string,
  input: {
    state: ElectionState | null; // verified
    verification: FederalVerification | null;
    teams: readonly { optionId: string }[];
  },
): CountData {
  const { api, cfg } = useApp();
  const [view, setView] = useState<CountView | null>(null);
  const [tiers, setTiers] = useState<TierResultsCheck[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [oldServer, setOldServer] = useState(false);
  const cache = useRef(new Map<string, boolean>());
  const vRef = useRef(input.verification);
  vRef.current = input.verification;
  const done = useRef(false);
  const active = input.state === 'TALLYING' || input.state === 'CERTIFIED';
  const hasVerification = input.verification !== null;

  usePolling(
    async (isCurrent) => {
      const v = vRef.current;
      if (!active || v === null || (input.state === 'CERTIFIED' && done.current)) {
        return { ok: true, running: false };
      }
      let next: CountView | null = null;
      try {
        next = await api.countView(electionId);
      } catch (err) {
        if (isCurrent()) {
          setError(describeError(err));
          setOldServer(err instanceof ApiError && err.status === 404);
        }
        return { ok: false, running: false };
      }
      const count = verifyCount(cfg, v, next, cache.current);
      let checks: TierResultsCheck[] = [];
      if (count.basis !== null && count.basis.ok) {
        const basisHash = count.basis.basisHash;
        const tierIds = listTiers(cfg).map((t) => t.id);
        const answers = await Promise.allSettled(
          tierIds.map((id) => api.tierResults(id, electionId)),
        );
        checks = tierIds.map((id, i) => {
          const a = answers[i] as PromiseSettledResult<TierResults>;
          return verifyTierResults(
            cfg,
            id,
            basisHash,
            a.status === 'fulfilled' ? a.value : null,
            electionId,
          );
        });
        if (input.state === 'CERTIFIED' && checks.every((c) => c.status === 'complete')) {
          done.current = true;
        }
      }
      if (isCurrent()) {
        setView(next);
        setTiers(checks);
        setError(null);
        setOldServer(false);
      }
      return { ok: true, running: false };
    },
    () =>
      input.state === 'CERTIFIED'
        ? done.current
          ? STOPPED_MS
          : COUNT_CERTIFIED_MS
        : COUNT_TALLYING_MS,
    `${electionId}/${String(input.state)}/${String(hasVerification)}`,
  );

  const count = useMemo(
    () =>
      input.verification === null || !active
        ? null
        : verifyCount(cfg, input.verification, view, cache.current),
    [cfg, input.verification, view, active],
  );
  const perTier = useMemo(() => new Map(tiers.map((t) => [t.tierId, t])), [tiers]);
  const rows = useMemo(
    () =>
      count?.basis?.ok === true
        ? countyRows(
            cfg,
            count.basis.basis,
            perTier,
            input.teams.length > 0 ? input.teams : undefined,
          )
        : [],
    [cfg, count, perTier, input.teams],
  );
  return { view, count, tiers, rows, error, oldServer };
}
