// The signed-in voter's page (site restructure A5): the elections that are open, each one verified
// in this browser the way /manage/election verifies it (federal's signed manifest and lifecycle
// records against the federal key pinned in this site's build), with the voter's own county tier's
// view of it, and a link to its ballot (Phase 4b). Federal's unsigned list only nominates
// candidates; an election is shown as open only when its verified records say OPEN. Phase 5a: each
// election's year (from the signed manifest) and whether this voter is registered for it. Pure
// (no DOM, no Vite), so web/test covers it.
import {
  manifestYear,
  type ApplicationReason,
  type ApplicationStatus,
  type ElectionDetail,
  type ElectionList,
  type ElectionState,
  type ElectionSummary,
  type JurisdictionsConfig,
  type TierElectionStatus,
  type VoterRegistrationsView,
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
import { describeError, STATUS_LABELS } from './messages.js';

export const MAX_OPEN_ELECTIONS_CHECKED = 10;
export const OPEN_ELECTIONS_POLL_MS = 15_000;

export interface OpenElection {
  electionId: string;
  title: string; // from the verified manifest (untrusted free text: render as text)
  year: number; // the election's year, from the verified manifest (version 1: 2026)
  opensAt: string; // verified manifest window
  closesAt: string;
  manifestHash: string; // verified
  recordCount: number; // verified lifecycle records
  /** The first contest of the verified manifest and its options in ballot order ("Team A ·
   *  Team B"): the team names chosen at create time (untrusted free text: render as text). */
  headline: { title: string; options: string } | null;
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
  const first = m.contests[0];
  return {
    ok: true,
    election: {
      electionId: detail.electionId,
      title: m.title,
      year: manifestYear(m),
      opensAt: m.opensAt,
      closesAt: m.closesAt,
      manifestHash: v.manifest.manifestHash,
      recordCount: v.records.verified.length,
      headline:
        first === undefined
          ? null
          : { title: first.title, options: first.options.map((o) => o.label).join(' · ') },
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
export const VOTE_NOTE =
  'Your ballot is encrypted in this browser and sent to your county, state and federal servers at once.';

// ---- eligibility per year (Phase 5a, DESIGN 5, 10.1) ----

export type Eligibility =
  | { eligible: true; year: number }
  | {
      eligible: false;
      year: number;
      /** This voter's registration for the election's year, when there is one (not registered). */
      status: ApplicationStatus | null;
      reason: ApplicationReason | null;
      /** The newest year this voter is registered for, else null. */
      registeredYear: number | null;
      /**
       * The election's year is before the county's current year: nobody can register for it any
       * more (the county refuses a passed year), so the wizard offers no Register button. Only an
       * election that was OPEN across January 1st (or a Start next year) is in this state.
       */
      registrationClosed: boolean;
    };

/**
 * Whether the signed-in voter can vote in an election of `year`: the county's answer to
 * GET /voter/registrations must hold a 'registered' registration for exactly that year (the
 * county enforces the same rule when it issues the alias and the voting key).
 */
export function eligibilityFor(registrations: VoterRegistrationsView, year: number): Eligibility {
  const forYear = registrations.registrations.find((r) => r.registrationYear === year);
  if (forYear?.status === 'registered') return { eligible: true, year };
  const registered = registrations.registrations
    .filter((r) => r.status === 'registered')
    .map((r) => r.registrationYear)
    .sort((a, b) => b - a);
  return {
    eligible: false,
    year,
    status: forYear?.status ?? null,
    reason: forYear?.reason ?? null,
    registeredYear: registered[0] ?? null,
    registrationClosed: year < registrations.currentYear,
  };
}

/** One sentence for an election this voter cannot vote in yet. */
export function ineligibleText(e: Extract<Eligibility, { eligible: false }>): string {
  if (e.registrationClosed) {
    return (
      `Registration for ${e.year} has closed, so only voters who registered for ${e.year} can ` +
      'vote in this election.'
    );
  }
  if (e.status !== null && e.status !== 'rejected') {
    return (
      `Your registration for ${e.year} is not finished yet (${STATUS_LABELS[e.status].toLowerCase()}), so you ` +
      'cannot vote in this election yet.'
    );
  }
  if (e.registeredYear !== null) {
    return `You are registered for ${e.registeredYear}; this is a ${e.year} election. Register for ${e.year} to vote in it (your passkey keeps working).`;
  }
  return `You are not registered for ${e.year}. Register for ${e.year} to vote in this election.`;
}
