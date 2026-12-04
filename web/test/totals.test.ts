// web/src/lib/totals.ts (DESIGN 12; Phase 5b spec 9.2, 10.4): the totals computed in this browser
// from verified per-county results: each county's resolution (the agreeing databases published the
// same numbers; the odd one may say disputed), the popular vote and its winner or a tie, the
// counties left out and why, each state's winner, the winner map (every county's text says the
// result: never colour alone) and the comparison with the simulator's own tally.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ContestCounts, ResultBody, SimulatedComparison } from '@vs/shared';
import { verifyTierResults, type TierResultsCheck } from '../src/lib/count.js';
import {
  comparisonText,
  countyRows,
  headlineText,
  popularVote,
  sideBySide,
  stateWinners,
  teamKey,
  winnerColouring,
  type CountyTotalsRow,
  type Headline,
} from '../src/lib/totals.js';
import { countWorld, ELECTION } from './count-fixtures.js';

const w = countWorld();
const { cfg } = w;
const TIERS = ['federal', 'aurora', 'pine', 'cedar', 'borealis', 'harbor'];
const president = w.manifest.contests.find((c) => c.contestId === 'president');
const teams = (president?.options ?? []).map((o) => ({ optionId: o.optionId, label: o.label }));
const headline: Headline = { contestId: 'president', optionIds: teams.map((t) => t.optionId) };

function perTier(
  bodies: Partial<Record<string, ResultBody[]>> = {},
): Map<string, TierResultsCheck> {
  return new Map(
    TIERS.map((id) => {
      const answer = w.tierResults(id, bodies[id] === undefined ? {} : { bodies: bodies[id] });
      return [id, verifyTierResults(cfg, id, w.basisHash, answer, ELECTION)];
    }),
  );
}

const votesOf = (counts: ContestCounts | undefined): number[] =>
  headline.optionIds.map(
    (id) =>
      counts?.find((c) => c.contestId === 'president')?.options.find((o) => o.optionId === id)
        ?.count ?? 0,
  );

describe('countyRows', () => {
  it('counted where every agreeing database published the same numbers', () => {
    const rows = countyRows(cfg, w.basis, perTier(), teams);
    assert.deepEqual(
      rows.map((r) => [r.countyId, r.resolution.status]),
      [
        ['pine', 'counted'],
        ['cedar', 'counted'],
        ['harbor', 'counted'],
      ],
    );
    const pine = rows[0] as CountyTotalsRow;
    assert.deepEqual(pine.resolution.contests, w.expected.get('pine'));
    // pine: 5 ballots, choices rotate over the 4 president options -> rivers wins 2 of 5
    assert.deepEqual(votesOf(w.expected.get('pine')), [2, 1, 1, 1]);
    assert.equal(pine.winner, 'rivers');
    assert.equal(rows[2]?.winner, null); // harbor: no ballots
  });

  it('the odd database may say disputed; a missing agreeing one makes it wait', () => {
    const disputed = w.resultBody('cedar', 'cedar', {
      status: 'disputed',
      reason: 'totals_differ',
      contests: null,
      totalsHash: w.digests.cedarStuffed.totalsHash,
      ballotCount: 9,
    });
    const rows = countyRows(cfg, w.basis, perTier({ cedar: [disputed] }), teams);
    const cedar = rows[1] as CountyTotalsRow;
    assert.equal(cedar.resolution.status, 'counted');
    assert.equal(cedar.resolution.perRole.county, 'disputed');
    const marks = sideBySide(cedar, teams, 'president');
    assert.deepEqual(
      marks.map((m) => [m.role, m.mark]),
      [
        ['county', 'disputed'],
        ['state', 'identical'],
        ['federal', 'identical'],
      ],
    );
    assert.match(marks[0]?.text ?? '', /^disputed: its own sealed totals differ/);
    assert.equal(
      marks[1]?.text,
      teams.map((t, i) => `${t.label} ${votesOf(w.expected.get('cedar'))[i]}`).join(' · '),
    );
    const waiting = countyRows(
      cfg,
      w.basis,
      perTier({ aurora: [w.resultBody('aurora', 'cedar')] }),
      teams,
    );
    assert.equal(waiting[0]?.resolution.status, 'waiting');
    assert.equal(sideBySide(waiting[0] as CountyTotalsRow, teams)[1]?.mark, 'missing');
  });
});

describe('popularVote and stateWinners', () => {
  it('sums the counted counties; the national popular vote decides', () => {
    const rows = countyRows(cfg, w.basis, perTier(), teams);
    const vote = popularVote(rows, headline);
    const expected = [0, 1, 2, 3].map(
      (i) => (votesOf(w.expected.get('pine'))[i] ?? 0) + (votesOf(w.expected.get('cedar'))[i] ?? 0),
    );
    assert.deepEqual(
      vote.perOption.map((p) => p.votes),
      expected,
    );
    assert.equal(vote.counties, 3);
    assert.deepEqual(vote.excluded, []);
    // pine 2/1/1/1 + cedar 1/1/1/0 -> rivers 3 wins
    assert.equal(vote.winner, 'rivers');
    const states = stateWinners(cfg, rows, headline);
    assert.deepEqual(
      states.map((s) => [s.stateId, s.winner, s.counted, s.counties]),
      [
        ['aurora', 'rivers', 2, 2],
        ['borealis', null, 1, 1],
      ],
    );
  });

  it('a tie, a withheld county and no counted county', () => {
    const row = (
      countyId: string,
      counts: number[] | null,
      status: 'counted' | 'withheld' | 'waiting' = 'counted',
    ): CountyTotalsRow => ({
      countyId,
      winner: null,
      results: { county: null, state: null, federal: null },
      resolution: {
        countyId,
        status,
        contests:
          counts === null
            ? null
            : [
                {
                  contestId: 'president',
                  options: headline.optionIds.map((optionId, i) => ({
                    optionId,
                    count: counts[i] ?? 0,
                  })),
                },
              ],
        agreeing: [],
        perRole: { county: 'same', state: 'same', federal: 'same' },
        reason: status === 'withheld' ? 'no_majority' : null,
      },
    });
    const tie = popularVote(
      [row('pine', [2, 2, 0, 0]), row('harbor', null, 'withheld'), row('cedar', null, 'waiting')],
      headline,
    );
    assert.equal(tie.winner, 'tie');
    assert.deepEqual(tie.excluded, [
      { countyId: 'harbor', why: 'withheld: no two databases agree' },
      {
        countyId: 'cedar',
        why: 'not every database that agrees with the count basis has published its result yet',
      },
    ]);
    assert.equal(popularVote([row('harbor', null, 'withheld')], headline).winner, null);
    const colouring = winnerColouring(
      cfg,
      [row('pine', [2, 2, 0, 0]), row('harbor', null, 'withheld')],
      teams,
    );
    assert.equal(colouring.cell('pine').key, 'tie');
    assert.match(colouring.cell('pine').text, /^tie between .+ and .+ \(2 each of 4 ballots\)$/);
    assert.equal(colouring.cell('harbor').key, 'withheld');
    assert.equal(colouring.cell('harbor').text, 'withheld: no two databases agree');
    assert.equal(colouring.cell('cedar').key, 'none');
    assert.deepEqual(colouring.legend.map((l) => l.key).slice(-3), ['tie', 'none', 'withheld']);
    assert.deepEqual(
      colouring.legend
        .filter((l) => l.key === 'tie' || l.key === 'none' || l.key === 'withheld')
        .map((l) => l.label),
      ['Tie', 'No result yet', 'Withheld'],
    );
  });
});

describe('winnerColouring', () => {
  it('every county carries text; the legend names each team in ballot order', () => {
    const rows = countyRows(cfg, w.basis, perTier(), teams);
    const c = winnerColouring(cfg, rows, teams);
    assert.equal(c.title, 'Winner');
    assert.deepEqual(
      c.legend.slice(0, 3).map((l) => [l.key, l.label]),
      teams.slice(0, 3).map((t, i) => [teamKey(i), t.label]),
    );
    // A fourth and later team share the fourth colour, named together.
    assert.equal(c.legend[3]?.key, 'team-4');
    for (const id of ['pine', 'cedar', 'harbor']) {
      assert.ok(c.cell(id).text.length > 0, id);
    }
    assert.equal(c.cell('pine').key, 'team-1');
    assert.equal(c.cell('pine').text, `${teams[0]?.label} won (2 of 5 ballots)`);
    assert.equal(c.cell('harbor').text, 'no ballots counted');
    // F4: a counted county without ballots is not "No result yet" in the legend.
    assert.equal(c.legend.find((l) => l.key === 'none')?.label, 'No ballots');
    assert.equal(c.columns.at(-1)?.header, 'Ballots counted');
    assert.equal(c.columns.at(-1)?.value('pine'), '5');
  });

  it('teamKey', () => {
    assert.deepEqual([0, 1, 2, 3, 4, 9].map(teamKey), [
      'team-1',
      'team-2',
      'team-3',
      'team-4',
      'team-4',
      'team-4',
    ]);
  });
});

describe('headlineText (F4)', () => {
  const row = (
    countyId: string,
    status: 'counted' | 'waiting' | 'withheld',
    votes: number[] | null,
    reason: string | null = null,
  ): CountyTotalsRow =>
    ({
      countyId,
      resolution: {
        countyId,
        status,
        contests:
          votes === null
            ? null
            : [
                {
                  contestId: 'president',
                  options: headline.optionIds.map((optionId, i) => ({
                    optionId,
                    count: votes[i] ?? 0,
                  })),
                },
              ],
        agreeing: [],
        perRole: { county: 'same', state: 'same', federal: 'same' },
        reason,
      },
      winner: null,
      results: { county: null, state: null, federal: null },
    }) as unknown as CountyTotalsRow;

  it('Leading while counties are still waiting or before record 6; Winner only when final', () => {
    const partial = [row('pine', 'counted', [3, 1, 0, 0]), row('cedar', 'waiting', null)];
    const leading = headlineText(partial, popularVote(partial, headline), teams, false);
    assert.equal(leading.text, `Leading: ${teams[0]!.label}`);
    assert.equal(leading.hint, '1 of 2 counties counted so far');
    assert.equal(leading.final, false);
    // Every county counted but not certified yet: still not final.
    const all = [row('pine', 'counted', [3, 1, 0, 0]), row('cedar', 'counted', [0, 1, 0, 0])];
    assert.equal(
      headlineText(all, popularVote(all, headline), teams, false).text,
      `Leading: ${teams[0]!.label}`,
    );
    const final = headlineText(all, popularVote(all, headline), teams, true);
    assert.equal(final.text, `Winner: ${teams[0]!.label}`);
    assert.equal(final.hint, '2 of 2 counties counted');
    // Certified with a withheld county is final too (withheld counties never come).
    const withheld = [
      row('pine', 'counted', [1, 1, 0, 0]),
      row('cedar', 'withheld', null, 'no_majority'),
    ];
    assert.equal(headlineText(withheld, popularVote(withheld, headline), teams, true).text, 'Tie');
    assert.equal(
      headlineText(withheld, popularVote(withheld, headline), teams, false).text,
      'Tied so far',
    );
  });

  it('no ballots at all, and every county withheld, say so', () => {
    const empty = [row('pine', 'counted', [0, 0, 0, 0]), row('cedar', 'counted', [0, 0, 0, 0])];
    assert.equal(
      headlineText(empty, popularVote(empty, headline), teams, true).text,
      'No ballots were cast',
    );
    assert.equal(
      headlineText(empty, popularVote(empty, headline), teams, false).text,
      'No votes counted yet',
    );
    const none = [
      row('pine', 'withheld', null, 'no_majority'),
      row('cedar', 'withheld', null, 'too_few_observations'),
    ];
    const t = headlineText(none, popularVote(none, headline), teams, true);
    assert.match(t.text, /^No county could be counted: every county was withheld \(/);
    assert.doesNotMatch(t.text, /withheld: /);
  });
});

describe('comparisonText', () => {
  const cmp = (over: Partial<SimulatedComparison>): SimulatedComparison => ({
    counted: 80,
    simulated: 70,
    untallied: 3,
    people: 7,
    ...over,
  });

  it('counted = simulated + untallied + people, and never a per-team split (F2)', () => {
    const text = comparisonText(cmp({}));
    assert.equal(
      text,
      'Counted 80 ballots: 70 chosen by simulated voters, 3 cast by simulated voters whose ' +
        'choice the simulator did not record, and 7 cast by people on this site.',
    );
    // One person voting must never have their team printed next to the simulated choices.
    const one = comparisonText(cmp({ counted: 25, simulated: 24, untallied: 0, people: 1 }));
    assert.doesNotMatch(one, /Per team|counted,|Blue Herons|Red Foxes/);
  });

  it('says so when fewer were counted than the simulator cast', () => {
    const text = comparisonText(cmp({ counted: 60, people: -13 }));
    assert.equal(
      text,
      'Counted 60 ballots: the simulator recorded 70 choices of simulated voters and 3 ballots ' +
        'whose choice it did not record, which is 13 fewer than the simulator cast: see the ' +
        'cheating checks.',
    );
  });
});
