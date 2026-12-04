// Randomize election's draws (Phase 4a spec 7.4 step 2, 7.5): the optional-option draws come
// first, one per optional option; the popularity draws follow in a fixed order; every share is in
// bounds and each contest's shares sum to 100; a seeded random reproduces everything. Simulate
// voting's drawChoice (Phase 4b spec 6.2): one draw, cumulative over the given option order, its
// distribution follows the shares, and a seeded random reproduces it.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  countyContestIds,
  listCountyIds,
  optionalOptionRefs,
  parseJurisdictionsConfig,
  templateContests,
  type JurisdictionsConfig,
} from '@vs/shared';
import {
  drawChoice,
  drawIncludeOptional,
  drawPopularity,
  LEADER_SHARE,
  MAX_LEAN,
  OTHER_SHARE,
  simElectionId,
} from '../src/index.js';
import { fixtureConfig } from './helpers.js';

/** mulberry32: a small seeded PRNG for reproducible tests. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** A random that records how many draws were made. */
function counting(values: readonly number[]): { random: () => number; count: () => number } {
  let i = 0;
  return {
    random: () => {
      const v = values[i % values.length] as number;
      i += 1;
      return v;
    },
    count: () => i,
  };
}

const sum = (r: Record<string, number>): number => Object.values(r).reduce((a, b) => a + b, 0);

/** The 19-tier default's ballot shape, built by hand on the fixture (no default config load). */
function teamConfig(): JurisdictionsConfig {
  const cfg = structuredClone(fixtureConfig());
  cfg.ballotTemplate = {
    title: 'Simulated General Election',
    contests: [
      {
        contestId: 'president',
        jurisdiction: 'federal',
        title: 'President',
        selections: 1,
        options: [
          { optionId: 'team-a', label: 'Team A' },
          { optionId: 'team-b', label: 'Team B' },
          { optionId: 'team-c', label: 'Team C', optional: true },
        ],
      },
    ],
  };
  return parseJurisdictionsConfig(cfg);
}

describe('drawIncludeOptional', () => {
  it('draws once per optional option, in template order, before anything else', () => {
    const cfg = teamConfig();
    const low = counting([0.2]);
    assert.deepEqual(drawIncludeOptional(cfg, low.random), [
      { contestId: 'president', optionId: 'team-c' },
    ]);
    assert.equal(low.count(), 1);
    const high = counting([0.34]);
    assert.deepEqual(drawIncludeOptional(cfg, high.random), []);
    assert.equal(high.count(), 1);
    // The boundary: < 1/3 is included.
    assert.equal(drawIncludeOptional(cfg, () => 1 / 3).length, 0);
    assert.equal(drawIncludeOptional(cfg, () => 1 / 3 - 1e-9).length, 1);
    // The fixture: one optional option (president/vale).
    const fixture = fixtureConfig();
    const refs = optionalOptionRefs(fixture.ballotTemplate.contests);
    assert.deepEqual(refs, [{ contestId: 'president', optionId: 'vale' }]);
    assert.deepEqual(
      drawIncludeOptional(fixture, () => 0),
      refs,
    );
  });

  it('includes Team C about one time in three', () => {
    const cfg = teamConfig();
    const random = seeded(7);
    let included = 0;
    for (let i = 0; i < 3000; i++) included += drawIncludeOptional(cfg, random).length;
    assert.ok(included > 850 && included < 1150, String(included));
  });
});

describe('drawPopularity', () => {
  it('keeps every share in bounds and each contest summing to 100 (Team C included)', () => {
    const cfg = teamConfig();
    const counties = listCountyIds(cfg);
    for (let seed = 1; seed <= 200; seed++) {
      const random = seeded(seed);
      const include = drawIncludeOptional(cfg, random);
      const [pres] = drawPopularity(cfg, include, random);
      assert.ok(pres);
      assert.equal(pres.contestId, 'president');
      const ids = Object.keys(pres.national);
      assert.deepEqual(
        ids,
        include.length > 0 ? ['team-a', 'team-b', 'team-c'] : ['team-a', 'team-b'],
      );
      assert.ok(Math.abs(sum(pres.national) - 100) < 1e-9);
      // Raw A, B in [44, 52], C in [1, 6]: after normalising, each leader is in [44/110, 52/89].
      const a = pres.national['team-a'] as number;
      const b = pres.national['team-b'] as number;
      for (const v of [a, b]) assert.ok(v >= 4400 / 110 - 1e-9 && v <= 5200 / 89 + 1e-9, String(v));
      if (include.length > 0) {
        const c = pres.national['team-c'] as number;
        assert.ok(c >= 100 / 105 - 1e-9 && c <= 600 / 94 + 1e-9, String(c));
      } else {
        assert.ok(Math.abs(a + b - 100) < 1e-9);
      }
      assert.deepEqual(Object.keys(pres.counties), counties);
      for (const countyId of counties) {
        const shares = pres.counties[countyId] as Record<string, number>;
        assert.deepEqual(Object.keys(shares), ids);
        assert.ok(Math.abs(sum(shares) - 100) < 1e-9, countyId);
        for (const v of Object.values(shares)) assert.ok(v >= 0 && v <= 100);
        // The A - B margin moves by at most MAX_LEAN points before renormalising.
        const margin = (shares['team-a'] as number) - (shares['team-b'] as number);
        assert.ok(
          Math.abs(margin - (a - b)) <= MAX_LEAN * 1.2,
          `${countyId} ${margin} vs ${a - b}`,
        );
      }
    }
  });

  it('follows the documented draw order exactly', () => {
    const cfg = teamConfig();
    // includeOptional draw (0: Team C runs), then national A, B, C, then one lean per county.
    const values = [0, 0, 1, 0.5, 0.5, 1, 0];
    const r = counting(values);
    const include = drawIncludeOptional(cfg, r.random);
    const [pres] = drawPopularity(cfg, include, r.random);
    assert.ok(pres);
    assert.equal(r.count(), 1 + 3 + 3); // three fixture counties
    // Raw: A = U(44,52)(0) = 44, B = U(44,52)(1) = 52, C = U(1,6)(0.5) = 3.5; total 99.5.
    const total = 44 + 52 + 3.5;
    assert.ok(Math.abs((pres.national['team-a'] as number) - (44 / total) * 100) < 1e-9);
    assert.ok(Math.abs((pres.national['team-b'] as number) - (52 / total) * 100) < 1e-9);
    assert.ok(Math.abs((pres.national['team-c'] as number) - (3.5 / total) * 100) < 1e-9);
    // County leans: pine 0.5 -> 0, cedar 1 -> +15, harbor 0 -> -15.
    const nat = pres.national;
    for (const [k, v] of Object.entries(nat)) {
      assert.ok(Math.abs((pres.counties.pine?.[k] ?? NaN) - v) < 1e-9, `pine ${k}`);
    }
    const expectLean = (lean: number): Record<string, number> => {
      const s = { ...nat };
      s['team-a'] = (s['team-a'] as number) + lean / 2;
      s['team-b'] = (s['team-b'] as number) - lean / 2;
      const t = sum(s);
      return Object.fromEntries(Object.entries(s).map(([k, v]) => [k, (v / t) * 100]));
    };
    for (const [county, lean] of [
      ['cedar', 15],
      ['harbor', -15],
    ] as const) {
      const got = pres.counties[county] as Record<string, number>;
      const want = expectLean(lean);
      for (const k of Object.keys(want))
        assert.ok(Math.abs((got[k] ?? NaN) - (want[k] ?? 0)) < 1e-9);
    }
  });

  it('is deterministic for a seed and covers every fixture contest on the right ballots', () => {
    const cfg = fixtureConfig();
    const run = (seed: number) => {
      const random = seeded(seed);
      const include = drawIncludeOptional(cfg, random);
      return { include, contests: drawPopularity(cfg, include, random) };
    };
    assert.deepEqual(run(42), run(42));
    assert.notDeepEqual(run(42), run(43));
    const { include, contests } = run(42);
    const onBallot = templateContests(cfg.ballotTemplate.contests, include);
    assert.deepEqual(
      contests.map((c) => c.contestId),
      onBallot.map((c) => c.contestId),
    );
    for (const contest of contests) {
      const holders = listCountyIds(cfg).filter((c) =>
        countyContestIds(cfg, c).includes(contest.contestId),
      );
      assert.deepEqual(Object.keys(contest.counties), holders, contest.contestId);
      const options = onBallot.find((c) => c.contestId === contest.contestId)?.options ?? [];
      assert.deepEqual(
        Object.keys(contest.national),
        options.map((o) => o.optionId),
      );
      assert.ok(Math.abs(sum(contest.national) - 100) < 1e-9);
      // The two leaders (first two non-optional options) each beat every other option.
      const template = cfg.ballotTemplate.contests.find((c) => c.contestId === contest.contestId);
      const leaders = (template?.options ?? []).filter((o) => o.optional !== true).slice(0, 2);
      const others = options.filter((o) => !leaders.some((l) => l.optionId === o.optionId));
      for (const l of leaders) {
        for (const o of others) {
          assert.ok((contest.national[l.optionId] ?? 0) > (contest.national[o.optionId] ?? 100));
        }
      }
    }
    assert.ok(LEADER_SHARE[0] > OTHER_SHARE[1]);
  });
});

describe("drawPopularity with the form's national shares (Phase 5a)", () => {
  it('uses the given headline shares (no national draws) and still leans each county', () => {
    const cfg = teamConfig();
    const include = [{ contestId: 'president', optionId: 'team-c' }];
    const { random, count } = counting([0.75]);
    const [president] = drawPopularity(cfg, include, random, {
      contestId: 'president',
      shares: { 'team-a': 60, 'team-b': 35, 'team-c': 5 },
    });
    assert.ok(president);
    assert.deepEqual(president.national, { 'team-a': 60, 'team-b': 35, 'team-c': 5 });
    // One lean draw per county, no national draw: lean = U(-15, 15) at 0.75 = +7.5 points.
    const counties = Object.keys(president.counties);
    assert.equal(count(), counties.length);
    for (const id of counties) {
      const c = president.counties[id]!;
      assert.ok(Math.abs(sum(c) - 100) < 1e-9);
      assert.ok(Math.abs(c['team-a']! - 63.75) < 1e-9, id);
      assert.ok(Math.abs(c['team-b']! - 31.25) < 1e-9, id);
      assert.ok(Math.abs(c['team-c']! - 5) < 1e-9, id);
    }
  });

  it('only the named contest is overridden; the others draw as before', () => {
    const cfg = fixtureConfig();
    const shares = { rivers: 40, summit: 40, meadow: 10, skip: 10 };
    const a = drawPopularity(cfg, [], seeded(7), { contestId: 'president', shares });
    const b = drawPopularity(cfg, [], seeded(7));
    assert.deepEqual(a[0]?.national, shares);
    assert.notDeepEqual(b[0]?.national, shares);
    for (const contest of a.slice(1)) {
      assert.ok(Math.abs(sum(contest.national) - 100) < 1e-9, contest.contestId);
    }
  });
});

describe('simElectionId', () => {
  it("is 'sim-YYYYMMDD-HHMMSS' in UTC", () => {
    assert.equal(simElectionId(new Date('2026-12-01T09:05:07.123Z')), 'sim-20261201-090507');
    assert.equal(simElectionId(new Date('2027-01-31T23:59:59.999Z')), 'sim-20270131-235959');
  });
});

describe('drawChoice', () => {
  const shares = [
    { optionId: 'team-a', share: 48 },
    { optionId: 'team-b', share: 47 },
    { optionId: 'team-c', share: 5 },
  ];

  it('is cumulative over the given order, with exactly one draw', () => {
    const at = (u: number): string => {
      let draws = 0;
      const pick = drawChoice(shares, () => {
        draws += 1;
        return u;
      });
      assert.equal(draws, 1);
      return pick;
    };
    assert.equal(at(0), 'team-a');
    assert.equal(at(0.4799), 'team-a');
    assert.equal(at(0.48), 'team-b');
    assert.equal(at(0.9499), 'team-b');
    assert.equal(at(0.95), 'team-c');
    assert.equal(at(0.999999999), 'team-c');
    // Order matters: the same u picks by position.
    assert.equal(
      drawChoice([...shares].reverse(), () => 0),
      'team-c',
    );
  });

  it('skips zero, negative and non-finite shares; all zero is uniform by position', () => {
    const odd = [
      { optionId: 'x', share: 0 },
      { optionId: 'y', share: -5 },
      { optionId: 'z', share: Number.NaN },
      { optionId: 'w', share: 10 },
    ];
    for (const u of [0, 0.3, 0.99])
      assert.equal(
        drawChoice(odd, () => u),
        'w',
      );
    const zero = [
      { optionId: 'x', share: 0 },
      { optionId: 'y', share: 0 },
    ];
    assert.equal(
      drawChoice(zero, () => 0.1),
      'x',
    );
    assert.equal(
      drawChoice(zero, () => 0.9),
      'y',
    );
    assert.throws(() => drawChoice([], () => 0.5), RangeError);
  });

  it('follows the shares over many draws and is reproducible with a seeded random', () => {
    const counts = new Map<string, number>();
    const random = seeded(42);
    const n = 20_000;
    for (let i = 0; i < n; i++) {
      const pick = drawChoice(shares, random);
      counts.set(pick, (counts.get(pick) ?? 0) + 1);
    }
    for (const { optionId, share } of shares) {
      const got = ((counts.get(optionId) ?? 0) / n) * 100;
      assert.ok(Math.abs(got - share) < 1.5, `${optionId}: ${got.toFixed(2)}% vs ${share}%`);
    }
    const run = (seed: number): string[] => {
      const r = seeded(seed);
      return Array.from({ length: 50 }, () => drawChoice(shares, r));
    };
    assert.deepEqual(run(7), run(7));
    assert.notDeepEqual(run(7), run(8));
  });
});
