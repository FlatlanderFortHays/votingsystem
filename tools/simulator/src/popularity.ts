// Randomize election's draws (DESIGN 20; Phase 4a spec 7.4 step 2 and 7.5). Pure functions of the
// config and a `random` in [0, 1), with a fixed draw order so a seeded `random` reproduces them:
//   1. one draw per optional option, template order: included iff random() < 1/3;
//   2. per contest on the ballot (template order): the national draws in option order (the two
//      leaders U(44, 52), every other option U(1, 6)), normalised to 100; then one lean draw
//      U(-15, 15) per county whose ballot has the contest (config order): leader 0 gets +lean/2,
//      leader 1 -lean/2 (their margin moves by `lean` points), each clamped to [0, 100], then the
//      county's shares are normalised to 100 again.
// The leaders are the first two template options that are not optional (Team A and Team B).
// Phase 5a (spec 7.2): New election gives the headline (first) contest's national shares itself
// (the form's whole percents): that contest then draws no national shares, only the county leans.
// The numbers stay in sim-data: no tier ever sees them.
import {
  countyContestIds,
  listCountyIds,
  optionalOptionRefs,
  templateContests,
  type JurisdictionsConfig,
  type OptionRef,
} from '@vs/shared';

export type Random = () => number;

export const OPTIONAL_INCLUDE_PROBABILITY = 1 / 3;
export const LEADER_SHARE: readonly [number, number] = [44, 52];
export const OTHER_SHARE: readonly [number, number] = [1, 6];
export const MAX_LEAN = 15;

export interface ContestPopularity {
  contestId: string;
  national: Record<string, number>; // optionId -> percent, sums to 100
  counties: Record<string, Record<string, number>>; // countyId -> optionId -> percent
}

/** U(a, b) = a + (b - a) * random(). */
export function uniform(random: Random, a: number, b: number): number {
  return a + (b - a) * random();
}

/** Step 1: which optional options run (template order). */
export function drawIncludeOptional(cfg: JurisdictionsConfig, random: Random): OptionRef[] {
  return optionalOptionRefs(cfg.ballotTemplate.contests).filter(
    () => random() < OPTIONAL_INCLUDE_PROBABILITY,
  );
}

function normalise(shares: Record<string, number>): Record<string, number> {
  const total = Object.values(shares).reduce((a, b) => a + b, 0);
  const out: Record<string, number> = {};
  for (const [id, v] of Object.entries(shares)) out[id] = total > 0 ? (v / total) * 100 : 0;
  return out;
}

const clampPct = (n: number): number => Math.min(100, Math.max(0, n));

/**
 * Step 2: the popularity of every contest on this election's ballot. `national`: the shares of one
 * contest given instead of drawn (optionId -> percent; normalised to 100; an option of the ballot
 * missing from it gets 0).
 */
export function drawPopularity(
  cfg: JurisdictionsConfig,
  includeOptional: readonly OptionRef[],
  random: Random,
  national?: { contestId: string; shares: Readonly<Record<string, number>> },
): ContestPopularity[] {
  const template = cfg.ballotTemplate.contests;
  const contests = templateContests(template, includeOptional);
  const counties = listCountyIds(cfg);
  const ballotOf = new Map(counties.map((c) => [c, new Set(countyContestIds(cfg, c))]));
  return contests.map((contest): ContestPopularity => {
    const templateContest = template.find((t) => t.contestId === contest.contestId);
    const leaders = (templateContest?.options ?? [])
      .filter((o) => o.optional !== true)
      .slice(0, 2)
      .map((o) => o.optionId);
    const raw: Record<string, number> = {};
    for (const option of contest.options) {
      if (national !== undefined && national.contestId === contest.contestId) {
        raw[option.optionId] = Math.max(0, national.shares[option.optionId] ?? 0);
        continue;
      }
      const [lo, hi] = leaders.includes(option.optionId) ? LEADER_SHARE : OTHER_SHARE;
      raw[option.optionId] = uniform(random, lo, hi);
    }
    const nationalShares = normalise(raw);
    const byCounty: Record<string, Record<string, number>> = {};
    for (const countyId of counties) {
      if (ballotOf.get(countyId)?.has(contest.contestId) !== true) continue;
      const lean = uniform(random, -MAX_LEAN, MAX_LEAN);
      const shares = { ...nationalShares };
      const [a, b] = leaders;
      if (a !== undefined && shares[a] !== undefined) shares[a] = clampPct(shares[a] + lean / 2);
      if (b !== undefined && shares[b] !== undefined) shares[b] = clampPct(shares[b] - lean / 2);
      byCounty[countyId] = normalise(shares);
    }
    return { contestId: contest.contestId, national: nationalShares, counties: byCounty };
  });
}

/**
 * Simulate voting's choice for one contest (DESIGN 20; Phase 4b spec 6.2): ONE draw u = random(),
 * then the first option (in the given order: the manifest's option order) whose cumulative share
 * exceeds u * total. Shares need not sum to 100; negative or non-finite shares count as 0. When
 * every share is 0, the draw picks uniformly by position. Throws RangeError for no options.
 */
export function drawChoice(
  shares: readonly { readonly optionId: string; readonly share: number }[],
  random: Random,
): string {
  if (shares.length === 0) throw new RangeError('drawChoice needs at least one option');
  const weight = (s: number): number => (Number.isFinite(s) && s > 0 ? s : 0);
  const total = shares.reduce((n, o) => n + weight(o.share), 0);
  const u = random();
  if (total <= 0) {
    const i = Math.min(shares.length - 1, Math.max(0, Math.floor(u * shares.length)));
    return (shares[i] as { optionId: string }).optionId;
  }
  const target = u * total;
  let cumulative = 0;
  let last: string | null = null;
  for (const o of shares) {
    const w = weight(o.share);
    if (w === 0) continue;
    cumulative += w;
    last = o.optionId;
    if (target < cumulative) return o.optionId;
  }
  return last as string; // u at (or rounding just below) 1: the last option with a share
}
