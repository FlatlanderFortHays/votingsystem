// The signed-in voter's page (site restructure A5): the elections that are open, each one verified
// in this browser the way /manage/election verifies it (federal's signed manifest and lifecycle
// records against the federal key pinned in this site's build), with the voter's own county tier's
// view of it. Federal's unsigned list only nominates candidates; an election is shown as open only
// when its verified records say OPEN. Pure (no DOM, no Vite), so web/test covers it.
import type {
  ElectionDetail,
  ElectionList,
  ElectionState,
  ElectionSummary,
  JurisdictionsConfig,
  TierElectionStatus,
} from '@vs/shared';
import type { ApiClient } from './api.js';
import {
  federalStateView,
  STATE_LABELS,
  TIER_ROW_LABELS,
  tierRow,
  verifyFederalDetail,
  type TierRowStatus,
} from './election.js';
import { describeError } from './messages.js';

export const MAX_OPEN_ELECTIONS_CHECKED = 10;
export const OPEN_ELECTIONS_POLL_MS = 15_000;

export interface OpenElection {
  electionId: string;
  title: string; // from the verified manifest
  opensAt: string; // verified manifest window
  closesAt: string;
  manifestHash: string; // verified
  recordCount: number; // verified lifecycle records
  county: { tierId: string; name: string; status: TierRowStatus; state: ElectionState | null };
}
export interface UnverifiedElection {
  electionId: string;
  reason: string;
}
export interface OpenElectionsResult {
  open: OpenElection[];
  unverified: UnverifiedElection[];
  skipped: number;
}

/** Summaries whose (unsigned) state is 'OPEN', in list order (newest first), at most 10. */
export function openElectionCandidates(list: ElectionList): ElectionSummary[] {
  return list.elections.filter((e) => e.state === 'OPEN').slice(0, MAX_OPEN_ELECTIONS_CHECKED);
}

type CountyResult = { ok: true; status: TierElectionStatus } | { ok: false; error: unknown };

/** The browser's own check (first failure wins). */
export function verifyOpenElection(
  cfg: JurisdictionsConfig,
  countyId: string,
  detail: ElectionDetail,
  countyResult: CountyResult,
): { ok: true; election: OpenElection } | { ok: false; reason: string } {
  const v = verifyFederalDetail(cfg, detail);
  if (!v.pinnedKey) return { ok: false, reason: 'this site has no pinned federal key' };
  if (v.manifest === null) {
    return { ok: false, reason: 'federal has not published a signed manifest' };
  }
  if (!v.manifest.ok) {
    return { ok: false, reason: `federal's manifest was refused (${v.manifest.reason})` };
  }
  if (!v.records.ok) {
    return {
      ok: false,
      reason: `federal's lifecycle record ${v.records.index + 1} was refused (${v.records.reason})`,
    };
  }
  const verified = federalStateView(detail, v).verified;
  if (verified !== 'OPEN') {
    const said = verified === null ? 'nothing' : (STATE_LABELS[verified] ?? 'nothing');
    return { ok: false, reason: `its verified records say ${said}, not Open` };
  }
  const row = tierRow(cfg, countyId, { detail, verification: v }, countyResult);
  const m = v.manifest.manifest;
  return {
    ok: true,
    election: {
      electionId: detail.electionId,
      title: m.title,
      opensAt: m.opensAt,
      closesAt: m.closesAt,
      manifestHash: v.manifest.manifestHash,
      recordCount: v.records.verified.length,
      county: { tierId: row.tierId, name: row.name, status: row.status, state: row.state },
    },
  };
}

/**
 * listElections (a failure rejects: the page shows describeError and keeps the last result); then
 * for each candidate in parallel electionDetail + tierElectionStatus(countyId) (settled). A detail
 * that fails -> unverified with describeError(err). skipped = OPEN claims beyond 10.
 */
export async function loadOpenElections(
  api: Pick<ApiClient, 'listElections' | 'electionDetail' | 'tierElectionStatus'>,
  cfg: JurisdictionsConfig,
  countyId: string,
): Promise<OpenElectionsResult> {
  const list = await api.listElections();
  const candidates = openElectionCandidates(list);
  const claimed = list.elections.filter((e) => e.state === 'OPEN').length;
  const checks = await Promise.all(
    candidates.map(async (c) => {
      const [detail, status] = await Promise.allSettled([
        api.electionDetail(c.electionId),
        api.tierElectionStatus(countyId, c.electionId),
      ]);
      if (detail.status === 'rejected') {
        return {
          ok: false as const,
          electionId: c.electionId,
          reason: describeError(detail.reason),
        };
      }
      const countyResult: CountyResult =
        status.status === 'fulfilled'
          ? { ok: true, status: status.value }
          : { ok: false, error: status.reason as unknown };
      const r = verifyOpenElection(cfg, countyId, detail.value, countyResult);
      return r.ok
        ? { ok: true as const, election: r.election }
        : { ok: false as const, electionId: c.electionId, reason: r.reason };
    }),
  );
  const open: OpenElection[] = [];
  const unverified: UnverifiedElection[] = [];
  for (const c of checks) {
    if (c.ok) open.push(c.election);
    else unverified.push({ electionId: c.electionId, reason: c.reason });
  }
  return { open, unverified, skipped: claimed - candidates.length };
}

/** One sentence about the voter's county tier's view of an open election. */
export function countyLine(e: OpenElection): string {
  const { name, status, state } = e.county;
  switch (status) {
    case 'match':
      if (state === 'OPEN') return `${name} has this election open.`;
      break;
    case 'behind':
      return `${name} is still catching up with federal's records.`;
    case 'not_known':
      return `${name} has not heard of this election yet.`;
    case 'mismatch':
      return `${name} disagrees with federal's records (see Election status).`;
    case 'unreachable':
      return `${name} did not answer.`;
    case 'not_deployed':
      return `${name} is not deployed in this build.`;
  }
  return `${name}: ${TIER_ROW_LABELS[status]}`;
}

export const VOTE_BUTTON_LABEL = 'Vote in this election';
export const VOTE_NOT_BUILT_NOTE =
  'Casting a ballot is the next part being built. When it is ready, this button opens your ballot: ' +
  'it is encrypted in this browser and sent to your county, state and federal servers at once.';
