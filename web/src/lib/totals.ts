// The totals (DESIGN 12, 15; Phase 5b spec 9.2, deviation D3), computed in this browser from
// per-county results whose signatures were verified here: each county's resolution (the agreeing
// databases published the same numbers), the national popular vote and its winner (or a tie),
// each state's winner, each county's county / state / federal results side by side, the map
// coloured by the winning team (a CSS class per team, never colour alone: every county's text says
// who won), and the line comparing the count with the simulator's own tally. Team names are
// untrusted text. Pure: no DOM, so web/test covers it.
import {
  headlineContest,
  resolveCountyResult,
  TIER_ROLES,
  type CountBasis,
  type CountyResolution,
  type JurisdictionsConfig,
  type ResultBody,
  type SimulatedComparison,
  type TierRole,
} from '@vs/shared';
import { WITHHELD_TEXT, type TierResultsCheck } from './count.js';
import { countyTiers } from './flags.js';
import type { MapCell, MapColouring, MapLegendItem } from './map.js';

export interface CountyTotalsRow {
  countyId: string;
  resolution: CountyResolution;
  winner: string | 'tie' | null;
  /** Each role's verified result body (null: not published or not verified). */
  results: Record<TierRole, ResultBody | null>;
}

export interface Headline {
  contestId: string;
  optionIds: readonly string[];
}

/** The headline contest's options of a resolved county, in `optionIds` order (0 when absent). */
function headlineVotes(
  row: Pick<CountyTotalsRow, 'resolution'>,
  headline: Headline,
): number[] | null {
  if (row.resolution.status !== 'counted' || row.resolution.contests === null) return null;
  const contest = row.resolution.contests.find((c) => c.contestId === headline.contestId);
  if (contest === undefined) return headline.optionIds.map(() => 0);
  return headline.optionIds.map((id) => contest.options.find((o) => o.optionId === id)?.count ?? 0);
}

/** The highest count's option; 'tie' when two or more share it; null when there are no votes. */
function winnerOf(optionIds: readonly string[], votes: readonly number[]): string | 'tie' | null {
  const top = Math.max(0, ...votes);
  if (top === 0) return null;
  const leaders = optionIds.filter((_, i) => votes[i] === top);
  return leaders.length === 1 ? (leaders[0] as string) : 'tie';
}

/** The configured headline contest with the basis-independent option order of `teams`. */
export function headlineOf(
  cfg: JurisdictionsConfig,
  teams: readonly { optionId: string }[],
): Headline {
  return { contestId: headlineContest(cfg).contestId, optionIds: teams.map((t) => t.optionId) };
}

/** One row per basis county (basis order) from every tier's verified results. */
export function countyRows(
  cfg: JurisdictionsConfig,
  basis: CountBasis,
  perTier: ReadonlyMap<string, TierResultsCheck>,
  teams?: readonly { optionId: string }[],
): CountyTotalsRow[] {
  const contestId = headlineContest(cfg).contestId;
  return basis.counties.map((county) => {
    const tiers = countyTiers(cfg, county.countyId);
    const results = {} as Record<TierRole, ResultBody | null>;
    for (const role of TIER_ROLES) {
      results[role] = perTier.get(tiers[role])?.verified.get(county.countyId) ?? null;
    }
    const resolution = resolveCountyResult({ county, results });
    let optionIds: readonly string[] = teams?.map((t) => t.optionId) ?? [];
    if (teams === undefined && resolution.contests !== null) {
      optionIds =
        resolution.contests
          .find((c) => c.contestId === contestId)
          ?.options.map((o) => o.optionId) ?? [];
    }
    const votes = headlineVotes({ resolution }, { contestId, optionIds });
    return {
      countyId: county.countyId,
      resolution,
      winner: votes === null ? null : winnerOf(optionIds, votes),
      results,
    };
  });
}

export interface PopularVote {
  perOption: { optionId: string; votes: number }[];
  winner: string | 'tie' | null;
  counties: number; // counted counties
  excluded: { countyId: string; why: string }[];
}

/** Why a county is not in the totals yet (or ever). */
export function excludedWhy(r: CountyResolution): string {
  switch (r.status) {
    case 'withheld':
      return `withheld: ${r.reason === null ? 'not counted' : WITHHELD_TEXT[r.reason]}`;
    case 'waiting':
      return 'not every database that agrees with the count basis has published its result yet';
    case 'conflict':
      return 'the databases that agree with the count basis published different results';
    case 'counted':
      return '';
  }
}

export function popularVote(rows: readonly CountyTotalsRow[], headline: Headline): PopularVote {
  const totals = headline.optionIds.map(() => 0);
  let counties = 0;
  const excluded: { countyId: string; why: string }[] = [];
  for (const row of rows) {
    const votes = headlineVotes(row, headline);
    if (votes === null) {
      excluded.push({ countyId: row.countyId, why: excludedWhy(row.resolution) });
      continue;
    }
    counties += 1;
    votes.forEach((n, i) => {
      totals[i] = (totals[i] as number) + n;
    });
  }
  return {
    perOption: headline.optionIds.map((optionId, i) => ({ optionId, votes: totals[i] as number })),
    winner: counties === 0 ? null : winnerOf(headline.optionIds, totals),
    counties,
    excluded,
  };
}

/**
 * The popular vote's headline (review F4). "Winner" only once the count is final: federal's record 6
 * (CERTIFIED) verified in this browser and every county resolved (counted or withheld). Before that
 * the leader is only "Leading", since later counties may still change it. No votes in the counted
 * counties is "No ballots were cast" once final; every county withheld says so with the reasons.
 */
export function headlineText(
  rows: readonly CountyTotalsRow[],
  vote: PopularVote,
  teams: readonly { optionId: string; label: string }[],
  certified: boolean,
): { text: string; hint: string; final: boolean } {
  const final =
    certified &&
    rows.every((r) => r.resolution.status === 'counted' || r.resolution.status === 'withheld');
  const of = `${vote.counties} of ${rows.length} counties counted${final ? '' : ' so far'}`;
  if (rows.length > 0 && rows.every((r) => r.resolution.status === 'withheld')) {
    const reasons = [
      ...new Set(rows.map((r) => excludedWhy(r.resolution).replace(/^withheld: /, ''))),
    ];
    return {
      text: `No county could be counted: every county was withheld (${reasons.join('; ')}).`,
      hint: of,
      final,
    };
  }
  if (vote.winner === null) {
    return {
      text:
        vote.counties === 0
          ? 'No county counted yet'
          : final
            ? 'No ballots were cast'
            : 'No votes counted yet',
      hint: of,
      final,
    };
  }
  if (vote.winner === 'tie') return { text: final ? 'Tie' : 'Tied so far', hint: of, final };
  const team = winnerLabel(vote.winner, teams);
  return { text: final ? `Winner: ${team}` : `Leading: ${team}`, hint: of, final };
}

export function stateWinners(
  cfg: JurisdictionsConfig,
  rows: readonly CountyTotalsRow[],
  headline: Headline,
): {
  stateId: string;
  perOption: { optionId: string; votes: number }[];
  winner: string | 'tie' | null;
  counted: number;
  counties: number;
}[] {
  return cfg.states.map((s) => {
    const ids = new Set(s.counties.map((c) => c.id));
    const mine = rows.filter((r) => ids.has(r.countyId));
    const vote = popularVote(mine, headline);
    return {
      stateId: s.id,
      perOption: vote.perOption,
      winner: vote.winner,
      counted: vote.counties,
      counties: s.counties.length,
    };
  });
}

/** Team colour key by headline option position: 'team-1'..'team-3', 'team-4' for any later option. */
export function teamKey(index: number): string {
  return `team-${Math.min(Math.max(index, 0), 3) + 1}`;
}

/** "Blue Herons", "Tie", "No result yet". */
export function winnerLabel(
  winner: string | 'tie' | null,
  teams: readonly { optionId: string; label: string }[],
): string {
  if (winner === null) return 'No result yet';
  if (winner === 'tie') return 'Tie';
  return teams.find((t) => t.optionId === winner)?.label ?? winner;
}

const n = (x: number): string => x.toLocaleString('en-US');

/** The map coloured by each county's winner. Every cell's text says the result in words. */
const NO_BALLOTS_TEXT = 'no ballots counted';

export function winnerColouring(
  cfg: JurisdictionsConfig,
  rows: readonly CountyTotalsRow[],
  teams: readonly { optionId: string; label: string }[],
): MapColouring {
  const headline = headlineOf(cfg, teams);
  const byId = new Map(rows.map((r) => [r.countyId, r]));
  const cell = (countyId: string): MapCell => {
    const row = byId.get(countyId);
    if (row === undefined) return { key: 'none', text: 'no result yet' };
    const votes = headlineVotes(row, headline);
    if (votes === null) {
      if (row.resolution.status === 'withheld') {
        return { key: 'withheld', text: excludedWhy(row.resolution) };
      }
      return { key: 'none', text: `no result yet: ${excludedWhy(row.resolution)}` };
    }
    const total = votes.reduce((a, b) => a + b, 0);
    const winner = winnerOf(headline.optionIds, votes);
    if (winner === null) return { key: 'none', text: NO_BALLOTS_TEXT };
    if (winner === 'tie') {
      const top = Math.max(...votes);
      const names = teams.filter((_, i) => votes[i] === top).map((t) => t.label);
      return {
        key: 'tie',
        text: `tie between ${names.join(' and ')} (${n(top)} each of ${n(total)} ballots)`,
      };
    }
    const i = teams.findIndex((t) => t.optionId === winner);
    return {
      key: teamKey(i),
      text: `${winnerLabel(winner, teams)} won (${n(votes[i] ?? 0)} of ${n(total)} ${total === 1 ? 'ballot' : 'ballots'})`,
    };
  };
  const legend: MapLegendItem[] = [];
  teams.forEach((t, i) => {
    if (i < 3) legend.push({ key: teamKey(i), label: t.label });
  });
  if (teams.length > 3) {
    legend.push({
      key: teamKey(3),
      label: teams
        .slice(3)
        .map((t) => t.label)
        .join(', '),
    });
  }
  const keys = new Set(rows.map((r) => cell(r.countyId).key));
  // 'none' covers two cases: a county with no result yet, and a counted county without ballots.
  let noneWaiting = false;
  let noneEmpty = false;
  for (const countyId of cfg.states.flatMap((s) => s.counties.map((c) => c.id))) {
    const c = cell(countyId);
    keys.add(c.key);
    if (c.key === 'none') {
      if (c.text === NO_BALLOTS_TEXT) noneEmpty = true;
      else noneWaiting = true;
    }
  }
  if (keys.has('tie')) legend.push({ key: 'tie', label: 'Tie' });
  if (keys.has('none')) {
    legend.push({
      key: 'none',
      label:
        noneWaiting && noneEmpty
          ? 'No result yet, or no ballots'
          : noneEmpty
            ? 'No ballots'
            : 'No result yet',
    });
  }
  if (keys.has('withheld')) legend.push({ key: 'withheld', label: 'Withheld' });
  return {
    title: 'Winner',
    legend,
    cell,
    columns: [
      ...teams.map((t, i) => ({
        header: t.label,
        value: (countyId: string) => {
          const row = byId.get(countyId);
          const votes = row === undefined ? null : headlineVotes(row, headline);
          return votes === null ? '–' : n(votes[i] ?? 0);
        },
      })),
      {
        header: 'Ballots counted',
        value: (countyId: string) => {
          const row = byId.get(countyId);
          const votes = row === undefined ? null : headlineVotes(row, headline);
          return votes === null ? '–' : n(votes.reduce((a, b) => a + b, 0));
        },
      },
    ],
  };
}

/**
 * The decision 9 line: counted = simulated choices + untallied + votes by people on this site.
 * Aggregates only: a per-team split (counted minus simulated per team) would say how the people on
 * this site voted, so it is never shown (review F2). `untallied` includes simulated ballots that
 * reached two of the three databases (review F3), so "people" are only people.
 */
export function comparisonText(c: SimulatedComparison): string {
  return c.people >= 0
    ? `Counted ${n(c.counted)} ballots: ${n(c.simulated)} chosen by simulated voters, ` +
        `${n(c.untallied)} cast by simulated voters whose choice the simulator did not record, and ` +
        `${n(c.people)} cast by people on this site.`
    : `Counted ${n(c.counted)} ballots: the simulator recorded ${n(c.simulated)} choices of ` +
        `simulated voters and ${n(c.untallied)} ballots whose choice it did not record, which is ` +
        `${n(-c.people)} fewer than the simulator cast: see the cheating checks.`;
}

export type SideMark = 'identical' | 'disputed' | 'differs' | 'withheld' | 'missing';

/** Each tier's result of a county, in words, with its mark against the resolved numbers. */
export function sideBySide(
  row: CountyTotalsRow,
  teams: readonly { optionId: string; label: string }[],
  contestId?: string,
): { role: TierRole; text: string; mark: SideMark }[] {
  return TIER_ROLES.map((role) => {
    const body = row.results[role];
    const per = row.resolution.perRole[role];
    const mark: SideMark = per === 'same' ? 'identical' : per;
    let text: string;
    if (body === null) text = 'not published yet';
    else if (body.status === 'disputed') {
      text = `disputed: its own sealed totals differ from the agreed ones (${n(body.ballotCount)} ${body.ballotCount === 1 ? 'ballot' : 'ballots'})`;
    } else if (body.status === 'withheld') {
      text = `withheld: ${body.reason === null ? 'not counted' : (WITHHELD_TEXT[body.reason as keyof typeof WITHHELD_TEXT] ?? body.reason)}`;
    } else {
      const contest =
        body.contests?.find((c) => c.contestId === contestId) ?? body.contests?.[0] ?? null;
      text =
        contest === null
          ? `${n(body.ballotCount)} ballots`
          : teams
              .map((t) => {
                const votes = contest.options.find((o) => o.optionId === t.optionId)?.count ?? 0;
                return `${t.label} ${n(votes)}`;
              })
              .join(' · ');
    }
    return { role, text, mark };
  });
}

/** "identical ✓", "disputed", "differs ✗", "withheld", "not yet". */
export const SIDE_MARK_TEXT: Record<SideMark, string> = {
  identical: 'identical ✓',
  disputed: 'disputed',
  differs: 'differs ✗',
  withheld: 'withheld',
  missing: 'not yet',
};
