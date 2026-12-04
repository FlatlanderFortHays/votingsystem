// Phase 5a: the election form shared by the website and POST /sim/elections: validation messages
// per field, the Randomize draw as a form (seeded, so reproducible), whole-number percents.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  drawElectionForm,
  electionFormIssues,
  formIncludeOptional,
  formOptionLabels,
  headlineContest,
  SimCreateElectionRequestSchema,
  wholePercents,
  type JurisdictionsConfig,
  type SimElectionForm,
} from '../src/index.js';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '../src/node/index.js';

const live = loadJurisdictionsConfig(); // president: team-a, team-b, team-c (optional)
const fixture = loadJurisdictionsConfig(TEST_CONFIG_PATH); // president: rivers, summit, meadow, skip, vale?

/** mulberry32: a small deterministic PRNG for reproducible draws. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const form = (over: Partial<SimElectionForm> = {}): SimElectionForm => ({
  title: '2027 Presidential Election',
  options: [
    { optionId: 'team-a', label: 'Red Team', percent: 60 },
    { optionId: 'team-b', label: 'Blue Team', percent: 35 },
    { optionId: 'team-c', label: 'Green Team', percent: 5 },
  ],
  ...over,
});
const fields = (cfg: JurisdictionsConfig, value: unknown): string[] =>
  electionFormIssues(cfg, value).map((i) => i.field);

describe('headlineContest', () => {
  test("the template's first contest", () => {
    assert.equal(headlineContest(live).contestId, 'president');
    assert.equal(headlineContest(fixture).contestId, 'president');
  });
});

describe('electionFormIssues', () => {
  test('a fitting form has no issues and the wire schema accepts it', () => {
    assert.deepEqual(electionFormIssues(live, form()), []);
    assert.equal(SimCreateElectionRequestSchema.safeParse(form()).success, true);
    const two = form({ options: form().options.slice(0, 2) });
    two.options[0]!.percent = 65;
    assert.deepEqual(electionFormIssues(live, two), []);
  });
  test('title', () => {
    assert.deepEqual(fields(live, form({ title: '' })), ['title']);
    assert.deepEqual(fields(live, form({ title: 'x'.repeat(81) })), ['title']);
    assert.deepEqual(fields(live, form({ title: 'Bad‮Name' })), ['title']);
    assert.deepEqual(fields(live, { options: form().options }), ['title']);
    assert.equal(electionFormIssues(live, form({ title: '' }))[0]?.message, 'name is empty');
  });
  test('options: unknown, duplicate, order, required missing, count', () => {
    const o = form().options;
    assert.ok(
      fields(
        live,
        form({ options: [...o.slice(0, 2), { ...o[2]!, optionId: 'team-z' }] }),
      ).includes('options'),
    );
    assert.ok(fields(live, form({ options: [o[0]!, o[0]!, o[1]!] })).includes('options'));
    assert.deepEqual(fields(live, form({ options: [o[1]!, o[0]!, o[2]!] })), ['options']);
    const missingB = form({
      options: [
        { ...o[0]!, percent: 90 },
        { ...o[2]!, percent: 10 },
      ],
    });
    assert.deepEqual(fields(live, missingB), ['options']);
    assert.match(electionFormIssues(live, missingB)[0]!.message, /Team B/);
    assert.ok(fields(live, form({ options: [{ ...o[0]!, percent: 100 }] })).includes('options'));
    assert.deepEqual(fields(live, { title: 'x', options: 'none' }), ['options']);
    assert.deepEqual(fields(live, null), ['options', 'title', 'options']);
  });
  test('labels: bounds and case-insensitive uniqueness, reported on the later one', () => {
    const o = form().options;
    assert.deepEqual(fields(live, form({ options: [{ ...o[0]!, label: ' Red' }, o[1]!, o[2]!] })), [
      'label:team-a',
    ]);
    assert.deepEqual(
      fields(live, form({ options: [o[0]!, { ...o[1]!, label: 'x'.repeat(41) }, o[2]!] })),
      ['label:team-b'],
    );
    assert.deepEqual(
      fields(live, form({ options: [o[0]!, o[1]!, { ...o[2]!, label: 'RED TEAM' }] })),
      ['label:team-c'],
    );
  });
  test('percents: whole numbers 1..98, and the total must be 100', () => {
    const o = form().options;
    const withPercents = (a: unknown, b: unknown, c: unknown) =>
      form({
        options: [
          { ...o[0]!, percent: a as number },
          { ...o[1]!, percent: b as number },
          { ...o[2]!, percent: c as number },
        ],
      });
    assert.deepEqual(fields(live, withPercents(60.5, 34.5, 5)), [
      'percent:team-a',
      'percent:team-b',
    ]);
    assert.deepEqual(fields(live, withPercents(99, 0, 1)), ['percent:team-a', 'percent:team-b']);
    assert.deepEqual(fields(live, withPercents('60', 35, 5)), ['percent:team-a']);
    assert.deepEqual(fields(live, withPercents(60, 35, 6)), ['total']);
    assert.match(electionFormIssues(live, withPercents(60, 30, 5))[0]!.message, /95/);
  });
  test('an unexpected field', () => {
    assert.deepEqual(fields(live, { ...form(), seed: 1 }), ['options']);
    assert.deepEqual(
      fields(live, form({ options: form().options.map((x) => ({ ...x, colour: 'red' })) })),
      ['options'],
    );
  });
  test('never throws', () => {
    for (const junk of [undefined, 42, 'x', [], { options: [null, 1, 'x'] }]) {
      assert.ok(Array.isArray(electionFormIssues(live, junk)));
      assert.ok(electionFormIssues(live, junk).length > 0);
    }
  });
});

describe('formIncludeOptional and formOptionLabels', () => {
  test('from the form', () => {
    assert.deepEqual(formIncludeOptional(live, form()), [
      { contestId: 'president', optionId: 'team-c' },
    ]);
    assert.deepEqual(formIncludeOptional(live, form({ options: form().options.slice(0, 2) })), []);
    assert.deepEqual(formOptionLabels(live, form()), [
      { contestId: 'president', optionId: 'team-a', label: 'Red Team' },
      { contestId: 'president', optionId: 'team-b', label: 'Blue Team' },
      { contestId: 'president', optionId: 'team-c', label: 'Green Team' },
    ]);
  });
});

describe('wholePercents', () => {
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  test('largest remainder, summing to 100', () => {
    assert.deepEqual(wholePercents([1, 1, 1]), [34, 33, 33]);
    assert.deepEqual(wholePercents([50, 50]), [50, 50]);
    assert.deepEqual(wholePercents([48.6, 47.2, 4.2]), [49, 47, 4]);
    assert.equal(sum(wholePercents([0.3, 7, 11.9, 2])), 100);
  });
  test('every share gets at least 1, taken from the largest', () => {
    assert.deepEqual(wholePercents([1000, 1, 1]), [98, 1, 1]);
    assert.deepEqual(wholePercents([10, 0]), [99, 1]);
  });
  test('RangeError for no shares, a negative, a non-finite share, or a zero sum', () => {
    for (const bad of [[], [1, -1], [1, Number.NaN], [1, Infinity], [0, 0]]) {
      assert.throws(() => wholePercents(bad), RangeError, JSON.stringify(bad));
    }
  });
});

describe('drawElectionForm', () => {
  test('seeded draws are deterministic and always valid', () => {
    for (const cfg of [live, fixture]) {
      for (let seed = 1; seed <= 200; seed++) {
        const a = drawElectionForm(cfg, 2027, seeded(seed));
        assert.deepEqual(a, drawElectionForm(cfg, 2027, seeded(seed)));
        assert.deepEqual(electionFormIssues(cfg, a), [], `seed ${seed}`);
        assert.equal(
          a.options.reduce((s, o) => s + o.percent, 0),
          100,
        );
        for (const o of a.options) assert.ok(Number.isInteger(o.percent) && o.percent >= 1);
        assert.equal(a.title, '2027 Presidential Election');
      }
    }
  });
  test('labels are the template labels; the first two required options lead', () => {
    const a = drawElectionForm(fixture, 2028, seeded(7));
    assert.equal(a.title, '2028 Presidential Election');
    assert.equal(a.options[0]?.label, 'Alex Rivers');
    assert.equal(a.options[1]?.label, 'Blair Summit');
    assert.ok(a.options[0]!.percent >= 30 && a.options[1]!.percent >= 30);
    for (const o of a.options.slice(2)) assert.ok(o.percent <= 10, `${o.optionId}`);
  });
  test('the optional Team C runs in about a third of 3000 draws', () => {
    let withC = 0;
    for (let seed = 1; seed <= 3000; seed++) {
      const f = drawElectionForm(live, 2027, seeded(seed));
      if (f.options.some((o) => o.optionId === 'team-c')) withC++;
    }
    assert.ok(withC > 850 && withC < 1150, `${withC} of 3000`);
  });
  test('the first draw decides Team C (fixed draw order)', () => {
    const draws = [0.1, 0.5, 0.5, 0.5];
    let i = 0;
    const f = drawElectionForm(live, 2027, () => draws[i++] ?? 0.5);
    assert.deepEqual(
      f.options.map((o) => o.optionId),
      ['team-a', 'team-b', 'team-c'],
    );
    assert.equal(i, 4); // 1 inclusion draw + 3 share draws
    i = 0;
    const g = drawElectionForm(live, 2027, () => [0.9, 0.5, 0.5][i++] ?? 0.5);
    assert.deepEqual(
      g.options.map((o) => o.optionId),
      ['team-a', 'team-b'],
    );
    assert.deepEqual(
      g.options.map((o) => o.percent),
      [50, 50],
    );
  });
});
