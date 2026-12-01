// web/src/lib/map.ts (DESIGN 15): county rows and their shapes, grouping by state, the registered
// voters colouring (state registry first, county count as fallback), value buckets, labels, and
// the /election status colouring. Runs on the six-tier fixture (no shapes: table only) and on
// hand-made shapes.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { COUNTS_FORMAT, listCountyIds, type TierCounts } from '@vs/shared';
import {
  bucketKey,
  countyAriaLabel,
  groupRowsByState,
  mapCountyRows,
  noDataColouring,
  registeredColouring,
  registeredCounts,
  registeredText,
  registeredValue,
  stateShortName,
  statusColouring,
  valueBuckets,
} from '../src/lib/map.js';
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
