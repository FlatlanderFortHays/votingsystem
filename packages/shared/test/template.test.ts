// The ballot template (DESIGN 7 step 1): optionalOptionRefs, templateContests (federal's side) and
// matchTemplateContests (every verifier's side), against the fixture's six-contest template.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  ConfigError,
  matchTemplateContests,
  OptionRefSchema,
  optionalOptionRefs,
  templateContests,
  type BallotTemplateContest,
  type ManifestContest,
} from '../src/index.js';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '../src/node/index.js';

const cfg = loadJurisdictionsConfig(TEST_CONFIG_PATH);
const template = cfg.ballotTemplate.contests;
const VALE = { contestId: 'president', optionId: 'vale' };

// A template with two optional options in different contests (and one at the front).
const TWO: BallotTemplateContest[] = [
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
  {
    contestId: 'senate',
    jurisdiction: 'federal',
    title: 'Senate',
    selections: 1,
    options: [
      { optionId: 'write-in', label: 'Write-in', optional: true },
      { optionId: 'x', label: 'X' },
      { optionId: 'y', label: 'Y', optional: false },
    ],
  },
];

const presidentOptions = (contests: readonly ManifestContest[]): string[] =>
  contests.find((c) => c.contestId === 'president')!.options.map((o) => o.optionId);

describe('optionalOptionRefs', () => {
  test('the fixture: only vale', () => {
    assert.deepEqual(optionalOptionRefs(template), [VALE]);
  });
  test('template order (contests, then options); optional: false is not optional', () => {
    assert.deepEqual(optionalOptionRefs(TWO), [
      { contestId: 'president', optionId: 'team-c' },
      { contestId: 'senate', optionId: 'write-in' },
    ]);
  });
  test('none', () => {
    assert.deepEqual(
      optionalOptionRefs([{ ...TWO[0]!, options: TWO[0]!.options.slice(0, 2) }]),
      [],
    );
  });
});

describe('OptionRefSchema', () => {
  test('strict', () => {
    assert.equal(OptionRefSchema.safeParse(VALE).success, true);
    assert.equal(OptionRefSchema.safeParse({ ...VALE, extra: 1 }).success, false);
    assert.equal(OptionRefSchema.safeParse({ contestId: 'president' }).success, false);
    assert.equal(OptionRefSchema.safeParse({ contestId: 'P', optionId: 'x' }).success, false);
  });
});

describe('templateContests', () => {
  test('without refs: every optional option is left out; no `optional` field', () => {
    const contests = templateContests(template, []);
    assert.equal(contests.length, 6);
    assert.deepEqual(presidentOptions(contests), ['rivers', 'summit', 'meadow', 'skip']);
    for (const c of contests) {
      for (const o of c.options) assert.deepEqual(Object.keys(o).sort(), ['label', 'optionId']);
    }
    assert.deepEqual(
      contests.map((c) => c.contestId),
      template.map((c) => c.contestId),
    );
    const governor = contests[1]!;
    assert.deepEqual(governor, {
      contestId: 'governor-aurora',
      jurisdiction: 'aurora',
      title: 'Governor of Aurora',
      selections: 1,
      options: [
        { optionId: 'frost', label: 'Dana Frost' },
        { optionId: 'glacier', label: 'Ellis Glacier' },
        { optionId: 'skip', label: 'Skip this contest' },
      ],
    });
  });

  test('an included optional option is kept in template order', () => {
    const contests = templateContests(template, [VALE]);
    assert.deepEqual(presidentOptions(contests), ['rivers', 'summit', 'meadow', 'skip', 'vale']);
    assert.deepEqual(contests[0]!.options.at(-1), { optionId: 'vale', label: 'Robin Vale' });
  });

  test('refs may come in any order', () => {
    const a = templateContests(TWO, [
      { contestId: 'senate', optionId: 'write-in' },
      { contestId: 'president', optionId: 'team-c' },
    ]);
    assert.deepEqual(
      a[1]!.options.map((o) => o.optionId),
      ['write-in', 'x', 'y'],
    );
    assert.deepEqual(
      a[0]!.options.map((o) => o.optionId),
      ['team-a', 'team-b', 'team-c'],
    );
  });

  test('does not modify the template', () => {
    const before = structuredClone(TWO);
    templateContests(TWO, [{ contestId: 'president', optionId: 'team-c' }]);
    assert.deepEqual(TWO, before);
  });

  const refuses = (name: string, refs: { contestId: string; optionId: string }[], re: RegExp) =>
    test(`refuses: ${name}`, () => {
      assert.throws(
        () => templateContests(template, refs),
        (e: unknown) => e instanceof ConfigError && re.test(e.message),
      );
    });
  refuses(
    'an unknown contest',
    [{ contestId: 'mayor', optionId: 'vale' }],
    /unknown contest.*mayor\/vale/,
  );
  refuses(
    'an unknown option',
    [{ contestId: 'president', optionId: 'zed' }],
    /unknown option "president\/zed"/,
  );
  refuses(
    'an option that is not optional',
    [{ contestId: 'president', optionId: 'rivers' }],
    /"president\/rivers" is not optional/,
  );
  refuses('a ref listed twice', [VALE, VALE], /"president\/vale" is listed twice/);
  refuses(
    'the first bad ref is named',
    [
      { contestId: 'president', optionId: 'skip' },
      { contestId: 'mayor', optionId: 'x' },
    ],
    /president\/skip/,
  );
});

describe('matchTemplateContests', () => {
  const accepts = (
    name: string,
    tmpl: readonly BallotTemplateContest[],
    contests: ManifestContest[],
    expected: { contestId: string; optionId: string }[],
  ) =>
    test(`accepts: ${name}`, () => {
      assert.deepEqual(matchTemplateContests(tmpl, contests), {
        ok: true,
        includeOptional: expected,
      });
    });
  const refuses = (
    name: string,
    mutate: (c: ManifestContest[]) => void,
    re: RegExp,
    tmpl: readonly BallotTemplateContest[] = template,
    refs: { contestId: string; optionId: string }[] = [],
  ) =>
    test(`refuses: ${name}`, () => {
      const contests = structuredClone(templateContests(tmpl, refs));
      mutate(contests);
      const r = matchTemplateContests(tmpl, contests);
      assert.equal(r.ok, false);
      assert.match(r.ok ? '' : r.detail, re);
    });

  accepts('the template without optional options', template, templateContests(template, []), []);
  accepts('an included optional option', template, templateContests(template, [VALE]), [VALE]);
  accepts(
    'every subset of two optional options (round trip)',
    TWO,
    templateContests(TWO, [{ contestId: 'senate', optionId: 'write-in' }]),
    [{ contestId: 'senate', optionId: 'write-in' }],
  );
  test('round trip for every subset of TWO', () => {
    const all = optionalOptionRefs(TWO);
    for (const subset of [[], [all[0]!], [all[1]!], all]) {
      assert.deepEqual(matchTemplateContests(TWO, templateContests(TWO, subset)), {
        ok: true,
        includeOptional: subset,
      });
    }
  });

  refuses(
    'an option not in the template',
    (c) => c[0]!.options.push({ optionId: 'mallory', label: 'Mallory' }),
    /option "mallory"/,
  );
  refuses(
    'a missing required option',
    (c) => (c[0]!.options = c[0]!.options.filter((o) => o.optionId !== 'summit')),
    /president/,
  );
  refuses(
    'a missing required option at the end',
    (c) => c[0]!.options.pop(),
    /option "skip" is missing/,
  );
  refuses(
    'a relabelled option',
    (c) => (c[0]!.options[0]!.label = 'Someone Else'),
    /option "rivers" has a different label/,
  );
  refuses(
    'a relabelled optional option',
    (c) => (c[0]!.options[4]!.label = 'Robin V.'),
    /option "vale" has a different label/,
    template,
    [VALE],
  );
  refuses('reordered options', (c) => c[0]!.options.reverse(), /president/);
  refuses(
    'an optional option moved before a required one',
    (c) => {
      const vale = c[0]!.options.pop()!;
      c[0]!.options.unshift(vale);
    },
    /president/,
    template,
    [VALE],
  );
  refuses(
    'a duplicated option',
    (c) => c[0]!.options.push(structuredClone(c[0]!.options[3]!)),
    /president/,
  );
  refuses(
    'an optional option listed twice',
    (c) => c[0]!.options.push(structuredClone(c[0]!.options[4]!)),
    /president/,
    template,
    [VALE],
  );
  refuses('a missing contest', (c) => c.pop(), /5 contests, the template has 6/);
  refuses(
    'an extra contest',
    (c) => c.push(structuredClone(c[0]!)),
    /7 contests, the template has 6/,
  );
  refuses('reordered contests', (c) => c.reverse(), /contest 0 differs/);
  refuses('a changed title', (c) => (c[1]!.title = 'Governor'), /contest 1 differs/);
  refuses('a changed jurisdiction', (c) => (c[1]!.jurisdiction = 'borealis'), /contest 1 differs/);
  refuses('a changed contest id', (c) => (c[2]!.contestId = 'governor-x'), /contest 2 differs/);
  refuses(
    'an option with an `optional` field',
    (c) => Object.assign(c[0]!.options[0]!, { optional: false }),
    /unexpected fields/,
  );
  refuses(
    'a contest with an extra field',
    (c) => Object.assign(c[0]!, { extra: 1 }),
    /unexpected fields/,
  );

  test('never throws on garbage', () => {
    const r = matchTemplateContests(template, [
      null as unknown as ManifestContest,
      ...templateContests(template, []).slice(1),
    ]);
    assert.equal(r.ok, false);
  });
});

// Phase 5a: { labels: 'free' } (version 2 manifests) skips only the label comparison.
describe("matchTemplateContests with labels: 'free'", () => {
  const free = { labels: 'free' } as const;
  test('renamed labels pass in free mode and fail in the default mode', () => {
    const contests = templateContests(template, [VALE]);
    contests[0]!.options[0]!.label = 'Red Team';
    contests[0]!.options[4]!.label = 'Green Team';
    assert.equal(matchTemplateContests(template, contests).ok, false);
    assert.equal(matchTemplateContests(template, contests, { labels: 'template' }).ok, false);
    assert.deepEqual(matchTemplateContests(template, contests, free), {
      ok: true,
      includeOptional: [VALE],
    });
  });
  test('the structure is still refused in free mode', () => {
    const variants: ((c: ManifestContest[]) => void)[] = [
      (c) => c[0]!.options.splice(0, 1), // a required option removed
      (c) => c[0]!.options.reverse(), // reordered
      (c) => c[0]!.options.push({ optionId: 'extra', label: 'Extra' }), // added
      (c) => (c[0]!.title = 'Emperor'), // contest title
      (c) => (c[0]!.jurisdiction = 'aurora'),
      (c) => c.reverse(), // contest order
      (c) => c.pop(), // a contest missing
      (c) => Object.assign(c[0]!.options[0]!, { optional: true }), // an extra option field
      (c) => Object.assign(c[0]!, { note: 'x' }), // an extra contest field
    ];
    variants.forEach((mutate, i) => {
      const contests = templateContests(template, []);
      mutate(contests);
      assert.equal(matchTemplateContests(template, contests, free).ok, false, `variant ${i}`);
    });
  });
});
