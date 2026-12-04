// web/src/lib/map.ts (DESIGN 15): county rows and their shapes, grouping by state, the registered
// voters colouring (state registry first, county count as fallback), value buckets, labels, and
// the /election status colouring; the turnout colouring (Phase 4b: buckets, fallbacks, above 100%,
// no data; per-team numbers never appear); Phase 5b: the cheating flags on any colouring. Runs on
// the six-tier fixture (no shapes: table only) and on hand-made shapes.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { COUNTS_FORMAT, listCountyIds, type TierCounts } from '@vs/shared';
import {
  bucketKey,
  countyAriaLabel,
  FLAG_LEGEND_TEXT,
  groupRowsByState,
  mapCountyRows,
  noDataColouring,
  registeredColouring,
  registeredCounts,
  registeredText,
  registeredValue,
  stateShortName,
  statusColouring,
  turnoutColouring,
  turnoutCounts,
  turnoutKey,
  turnoutText,
  turnoutValue,
  valueBuckets,
  withFlags,
  type TurnoutCounts,
} from '../src/lib/map.js';
import type { CountyFlags } from '../src/lib/flags.js';
import { cfg } from './helpers.js';

const AT = '2026-12-01T12:00:00.000Z';

function counts(
  tier: string,
  kind: TierCounts['kind'],
  values: Record<string, number | null>,
): TierCounts {
  return {
    format: COUNTS_FORMAT,
    tier,
    kind,
    electionId: null,
    asOf: AT,
    counties: Object.entries(values).map(([countyId, registeredVoters]) => ({
      countyId,
      registeredVoters,
      ballotCount: null,
      submissionCount: null,
    })),
  };
}

describe('mapCountyRows and groupRowsByState', () => {
  it('lists every configured county in config order, with a shape only where one exists', () => {
    const shape = { tierId: 'cedar', d: 'M0,0L1,1Z', labelX: 1, labelY: 2 };
    const rows = mapCountyRows(cfg, [
      shape,
      { tierId: 'not-configured', d: 'M0,0Z', labelX: 0, labelY: 0 },
    ]);
    assert.deepEqual(
      rows.map((r) => r.countyId),
      listCountyIds(cfg),
    );
    assert.deepEqual(
      rows.filter((r) => r.shape !== null).map((r) => r.countyId),
      ['cedar'],
    );
    const pine = rows.find((r) => r.countyId === 'pine')!;
    assert.equal(pine.stateName, cfg.states[0]!.name);
    assert.equal(pine.stateShort, stateShortName(cfg.states[0]!.name));
  });

  it('groups rows by state in config order and drops empty states', () => {
    const rows = mapCountyRows(cfg, []);
    const groups = groupRowsByState(cfg, rows);
    assert.deepEqual(
      groups.map((g) => g.stateId),
      cfg.states.map((s) => s.id),
    );
    assert.deepEqual(
      groups.map((g) => g.rows.map((r) => r.countyId)),
      cfg.states.map((s) => s.counties.map((c) => c.id)),
    );
    const onlyHarbor = groupRowsByState(
      cfg,
      rows.filter((r) => r.countyId === 'harbor'),
    );
    assert.deepEqual(
      onlyHarbor.map((g) => g.stateId),
      ['borealis'],
    );
  });

  it('shortens state names', () => {
    assert.equal(stateShortName('State of Texas'), 'Texas');
    assert.equal(stateShortName('Texas'), 'Texas');
  });
});

describe('registered voters', () => {
  it("prefers the state's registry count and falls back to the county's own", () => {
    const answers = new Map<string, TierCounts>([
      ['aurora', counts('aurora', 'state', { pine: 5, cedar: 2 })],
      ['pine', counts('pine', 'county', { pine: 4 })],
      ['harbor', counts('harbor', 'county', { harbor: 7 })],
      // borealis unreachable; cedar's county unreachable
    ]);
    const r = registeredCounts(cfg, answers);
    assert.deepEqual(
      r.map((c) => c.countyId),
      listCountyIds(cfg),
    );
    const by = new Map(r.map((c) => [c.countyId, c]));
    assert.deepEqual(by.get('pine'), { countyId: 'pine', stateRegistry: 5, countyOwn: 4 });
    assert.equal(registeredValue(by.get('pine')!), 5);
    assert.deepEqual(by.get('cedar'), { countyId: 'cedar', stateRegistry: 2, countyOwn: null });
    assert.deepEqual(by.get('harbor'), { countyId: 'harbor', stateRegistry: null, countyOwn: 7 });
    assert.equal(registeredValue(by.get('harbor')!), 7);
  });

  it('ignores an answer that names another tier, and federal nulls', () => {
    const answers = new Map<string, TierCounts>([
      ['aurora', counts('borealis', 'state', { pine: 99 })],
      ['federal', counts('federal', 'federal', { pine: null })],
    ]);
    const pine = registeredCounts(cfg, answers).find((c) => c.countyId === 'pine')!;
    assert.equal(registeredValue(pine), null);
  });

  it('buckets values into at most five equal ranges plus zero', () => {
    assert.deepEqual(valueBuckets([null, 0]), [{ key: 'n0', min: 0, max: 0, label: '0' }]);
    const b = valueBuckets([0, 3, 130, null]);
    assert.deepEqual(
      b.map((x) => x.key),
      ['n0', 'n1', 'n2', 'n3', 'n4', 'n5'],
    );
    assert.deepEqual(
      b.map((x) => x.label),
      ['0', '1–26', '27–52', '53–78', '79–104', '105–130'],
    );
    assert.equal(bucketKey(b, 0), 'n0');
    assert.equal(bucketKey(b, 1), 'n1');
    assert.equal(bucketKey(b, 130), 'n5');
    assert.equal(bucketKey(b, null), 'none');
    const small = valueBuckets([2, 1]);
    assert.deepEqual(
      small.map((x) => x.label),
      ['0', '1', '2'],
    );
    // every value from 0 to the max lands in a bucket
    for (const max of [1, 4, 7, 99, 131]) {
      const bs = valueBuckets([max]);
      for (let v = 0; v <= max; v++) assert.notEqual(bucketKey(bs, v), 'none', `${max}/${v}`);
    }
  });

  it('builds the colouring, the aria label and the table columns', () => {
    const c = registeredColouring([
      { countyId: 'pine', stateRegistry: 130, countyOwn: 128 },
      { countyId: 'cedar', stateRegistry: null, countyOwn: 1 },
      { countyId: 'harbor', stateRegistry: null, countyOwn: null },
    ]);
    assert.equal(c.title, 'Registered voters');
    assert.deepEqual(c.cell('pine'), { key: 'n5', text: '130 registered voters' });
    assert.deepEqual(c.cell('cedar'), { key: 'n1', text: '1 registered voter' });
    assert.deepEqual(c.cell('harbor'), { key: 'none', text: 'no data' });
    assert.equal(c.legend.at(-1)?.key, 'none');
    assert.deepEqual(
      c.columns.map((col) => [col.header, col.value('pine'), col.value('harbor')]),
      [
        ['State registry', '130', '–'],
        ['County count', '128', '–'],
      ],
    );
    const row = mapCountyRows(cfg, []).find((r) => r.countyId === 'pine')!;
    assert.equal(
      countyAriaLabel(row, c.cell('pine')),
      `Pine County, ${stateShortName(cfg.states[0]!.name)}: 130 registered voters`,
    );
    assert.equal(registeredText(1234), '1,234 registered voters');
  });

  it('shows "no data" everywhere before anything answered', () => {
    const c = registeredColouring(null);
    assert.deepEqual(c.legend, [{ key: 'none', label: 'No data' }]);
    assert.deepEqual(c.cell('pine'), { key: 'none', text: 'no data' });
    assert.deepEqual(noDataColouring('X').cell('cedar'), { key: 'none', text: 'no data' });
  });
});

describe('statusColouring (/election)', () => {
  const labels = { match: 'Match', behind: 'Catching up', mismatch: 'Mismatch' } as const;
  const order = ['match', 'behind', 'mismatch'] as const;

  it('colours by status, legend in order, only statuses that occur', () => {
    const c = statusColouring(
      new Map<string, 'match' | 'behind' | 'mismatch'>([
        ['pine', 'mismatch'],
        ['cedar', 'match'],
      ]),
      labels,
      order,
    );
    assert.deepEqual(
      c.legend.map((l) => l.key),
      ['match', 'mismatch'],
    );
    assert.deepEqual(c.cell('pine'), { key: 'mismatch', text: 'mismatch' });
    assert.deepEqual(c.cell('cedar'), { key: 'match', text: 'match' });
    assert.deepEqual(c.cell('harbor'), { key: 'none', text: 'no data' });
    assert.deepEqual(statusColouring(null, labels, order).legend, [
      { key: 'none', label: 'No data' },
    ]);
  });
});

/** A /counts?election= answer: [registered, ballots] per county. */
function electionCounts(
  tier: string,
  kind: TierCounts['kind'],
  values: Record<string, [number | null, number]>,
): TierCounts {
  return {
    format: COUNTS_FORMAT,
    tier,
    kind,
    electionId: 'e1',
    asOf: AT,
    counties: Object.entries(values).map(([countyId, [registeredVoters, ballotCount]]) => ({
      countyId,
      registeredVoters,
      ballotCount,
      submissionCount: ballotCount,
    })),
  };
}

describe('turnout (Phase 4b)', () => {
  const t = (
    ballots: [number | null, number | null, number | null],
    registered: number | null,
  ): TurnoutCounts => ({
    countyId: 'pine',
    ballots: { county: ballots[0], state: ballots[1], federal: ballots[2] },
    registered,
  });

  it('reads ballots from all three tiers and registered from the state, else the county', () => {
    const answers = new Map<string, TierCounts>([
      ['aurora', electionCounts('aurora', 'state', { pine: [10, 4], cedar: [5, 1] })],
      ['pine', electionCounts('pine', 'county', { pine: [9, 5] })],
      ['harbor', electionCounts('harbor', 'county', { harbor: [8, 2] })],
      [
        'federal',
        electionCounts('federal', 'federal', {
          pine: [null, 3],
          cedar: [null, 1],
          harbor: [null, 2],
        }),
      ],
    ]);
    const rows = turnoutCounts(cfg, answers);
    assert.deepEqual(
      rows.map((r) => r.countyId),
      listCountyIds(cfg),
    );
    const by = new Map(rows.map((r) => [r.countyId, r]));
    assert.deepEqual(by.get('pine'), {
      countyId: 'pine',
      ballots: { county: 5, state: 4, federal: 3 },
      registered: 10,
    });
    // cedar's county did not answer: the state's ballots are used.
    assert.deepEqual(by.get('cedar'), {
      countyId: 'cedar',
      ballots: { county: null, state: 1, federal: 1 },
      registered: 5,
    });
    // harbor's state did not answer: the county's own registered count.
    assert.deepEqual(by.get('harbor'), {
      countyId: 'harbor',
      ballots: { county: 2, state: null, federal: 2 },
      registered: 8,
    });
    assert.equal(turnoutValue(by.get('pine')!), 0.5);
    assert.equal(turnoutValue(by.get('cedar')!), 0.2);
  });

  it('ignores an answer that names another tier', () => {
    const answers = new Map<string, TierCounts>([
      ['aurora', electionCounts('borealis', 'state', { pine: [10, 4] })],
    ]);
    const pine = turnoutCounts(cfg, answers).find((r) => r.countyId === 'pine')!;
    assert.deepEqual(pine.ballots, { county: null, state: null, federal: null });
    assert.equal(pine.registered, null);
  });

  it('falls back county -> state -> federal for the ballots, null without data', () => {
    assert.equal(turnoutValue(t([5, 4, 3], 10)), 0.5);
    assert.equal(turnoutValue(t([null, 4, 3], 10)), 0.4);
    assert.equal(turnoutValue(t([null, null, 3], 10)), 0.3);
    assert.equal(turnoutValue(t([null, null, null], 10)), null);
    assert.equal(turnoutValue(t([5, 4, 3], null)), null);
    assert.equal(turnoutValue(t([0, 0, 0], 0)), null); // nobody registered
  });

  it('buckets 0, (0, 20], (20, 40], (40, 60], (60, 80] and above 80%', () => {
    const cases: [number | null, string][] = [
      [null, 'none'],
      [0, 'n0'],
      [0.001, 'n1'],
      [0.2, 'n1'],
      [0.2001, 'n2'],
      [0.4, 'n2'],
      [0.6, 'n3'],
      [0.8, 'n4'],
      [0.81, 'n5'],
      [1, 'n5'],
      [1.5, 'n5'],
    ];
    for (const [v, key] of cases) assert.equal(turnoutKey(v), key, String(v));
  });

  it('says the exact percent, and more ballots than registered voters above 100%', () => {
    assert.equal(
      turnoutText(t([55, 55, 55], 130)),
      '42% turnout (55 ballots, 130 registered voters)',
    );
    assert.equal(turnoutText(t([0, 0, 0], 3)), '0% turnout (0 ballots, 3 registered voters)');
    assert.equal(
      turnoutText(t([1, 1, 1], 1000)),
      'under 1% turnout (1 ballot, 1,000 registered voters)',
    );
    assert.equal(
      turnoutText(t([4, 4, 4], 3)),
      'more ballots than registered voters (133%: 4 ballots, 3 registered voters)',
    );
    assert.equal(turnoutText(t([2, 2, 2], null)), '2 ballots, no registered count');
    assert.equal(turnoutText(t([null, null, null], 3)), 'no data');
  });

  it('builds the colouring: legend, cells, columns, and never a per-team number', () => {
    const rows: TurnoutCounts[] = listCountyIds(cfg).map((countyId, i) => ({
      countyId,
      ballots: { county: i, state: i, federal: i },
      registered: i === 0 ? null : 10,
    }));
    const c = turnoutColouring(rows);
    assert.equal(c.title, 'Turnout');
    assert.deepEqual(
      c.legend.map((l) => l.label),
      ['0%', '1–20%', '21–40%', '41–60%', '61–80%', '81% and more', 'No data'],
    );
    assert.deepEqual(
      c.legend.map((l) => l.key),
      ['n0', 'n1', 'n2', 'n3', 'n4', 'n5', 'none'],
    );
    const ids = listCountyIds(cfg);
    assert.equal(c.cell(ids[0]!).key, 'none');
    assert.equal(c.cell(ids[1]!).key, 'n1'); // 1 of 10
    assert.equal(c.cell('nowhere').key, 'none');
    assert.deepEqual(
      c.columns.map((col) => col.header),
      [
        'County ballots',
        'State ballots',
        'Federal ballots',
        'Registered (state registry)',
        'Turnout',
      ],
    );
    assert.deepEqual(
      c.columns.map((col) => col.value(ids[1]!)),
      ['1', '1', '1', '10', '10%'],
    );
    assert.deepEqual(
      c.columns.map((col) => col.value(ids[0]!)),
      ['0', '0', '0', '–', '–'],
    );
    const text = JSON.stringify([c.legend, ids.map((id) => c.cell(id))]);
    assert.ok(!/team/i.test(text));
    // Before anything answered: no data everywhere.
    assert.equal(turnoutColouring(null).cell(ids[0]!).key, 'none');
    assert.equal(turnoutColouring(null).title, 'Turnout');
    // Without a null row there is no "No data" legend entry.
    const full = turnoutColouring(rows.filter((r) => r.registered !== null));
    assert.equal(full.legend.length, 6);
  });
});

// ---- Phase 5b: the cheating flags on any colouring ----

describe('withFlags', () => {
  const flags = (): CountyFlags[] => {
    const none = { ballots: 6, rosterAliases: 6 };
    const base = (countyId: string): CountyFlags => ({
      countyId,
      registered: 10,
      numbers: { county: none, state: none, federal: none },
      flag1: { flagged: false, reasons: [] },
      flag2: {
        flagged: false,
        decision: { outcome: 'agreed', oddTier: null, reason: null, agreed: null },
        reason: null,
        unchecked: null,
      },
      flagged: false,
    });
    const pine = base('pine');
    pine.flag1 = { flagged: true, reasons: ['…'] };
    pine.flag2 = {
      flagged: true,
      decision: { outcome: 'two_of_three', oddTier: 'pine', reason: null, agreed: null },
      reason: "The databases don't match: Pine County's differs from the other two.",
      unchecked: null,
    };
    pine.flagged = true;
    const harbor = base('harbor');
    harbor.flag2 = { flagged: false, decision: null, reason: null, unchecked: 'could not check' };
    return [pine, base('cedar'), harbor];
  };

  it('adds the outline set, the reason to the cell text and a Cheating flag column', () => {
    const base = noDataColouring('Turnout');
    const c = withFlags(base, flags(), cfg);
    assert.deepEqual([...(c.flagged ?? [])], ['pine']);
    assert.equal(
      c.cell('pine').text,
      "no data, flagged for cheating: more votes than registered; the databases don't match " +
        '(odd one: Pine County)',
    );
    assert.equal(c.cell('pine').key, 'none'); // the fill keeps its colour; the outline is extra
    assert.equal(c.cell('cedar').text, 'no data');
    assert.deepEqual(
      c.columns.map((col) => col.header),
      ['Cheating flag'],
    );
    assert.deepEqual(
      ['pine', 'cedar', 'harbor'].map((id) => c.columns[0]?.value(id)),
      [
        "Flagged: more votes than registered; the databases don't match (odd one: Pine County)",
        'No',
        'not checked',
      ],
    );
    assert.equal(c.title, base.title);
    assert.deepEqual(c.legend, base.legend);
    assert.equal(FLAG_LEGEND_TEXT, 'Red dashed outline: flagged for cheating');
    // Nothing flagged: an empty set, no outline.
    assert.equal(withFlags(base, []).flagged?.size, 0);
    assert.equal(base.flagged, undefined);
  });
});
