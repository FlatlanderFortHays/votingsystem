// Phase 5a: team names and election names are free text with bounds (labels.ts): 1..40 (names)
// or 1..80 (titles) code points, trimmed, NFC, letters / marks / numbers / punctuation / symbols and
// the ASCII space only, unique within a contest ignoring case.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  duplicateLabel,
  ElectionTitleSchema,
  freeTextProblem,
  labelKey,
  labelledBallotContests,
  OPTION_LABEL_MAX_CHARS,
  ELECTION_TITLE_MAX_CHARS,
  OptionLabelRefSchema,
  OptionLabelSchema,
  type JurisdictionsConfig,
} from '../src/index.js';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '../src/node/index.js';

const fixture = loadJurisdictionsConfig(TEST_CONFIG_PATH);
const template = fixture.ballotTemplate.contests;
const VALE = { contestId: 'president', optionId: 'vale' };

describe('freeTextProblem', () => {
  test('every branch, in order', () => {
    assert.equal(freeTextProblem('', 40), 'is empty');
    assert.equal(freeTextProblem(' Team', 40), 'has spaces at the start or end');
    assert.equal(freeTextProblem('Team ', 40), 'has spaces at the start or end');
    assert.equal(freeTextProblem('Café', 40), 'is not in Unicode NFC form'); // NFD
    assert.equal(freeTextProblem('Café', 40), null); // the NFC spelling
    assert.equal(freeTextProblem('x'.repeat(41), 40), 'is longer than 40 characters');
    assert.equal(freeTextProblem('x'.repeat(40), 40), null);
    for (const bad of [
      'Team\tA', // tab
      'Team\nA', // newline
      'Team ‮A', // right-to-left override
      'Team ⁦A', // left-to-right isolate
      'Team​A', // zero-width space
      'Team\u0007A', // bell
      'Team A', // no-break space
      'Team ', // private use
      'Team \ud800', // lone surrogate
    ]) {
      assert.equal(
        freeTextProblem(bad, 40),
        'contains a character that is not allowed',
        JSON.stringify(bad),
      );
    }
  });
  test('code points, not UTF-16 units: an astral emoji counts once', () => {
    const emoji = '\u{1F600}';
    assert.equal(freeTextProblem(`${'x'.repeat(39)}${emoji}`, 40), null);
    assert.equal(freeTextProblem(`${'x'.repeat(40)}${emoji}`, 40), 'is longer than 40 characters');
  });
  test('ordinary names pass', () => {
    for (const ok of ['Team A', 'Rivers & Co.', 'Équipe Bleue', '緑の党', 'Party #1 (2027)']) {
      assert.equal(freeTextProblem(ok, 40), null, ok);
    }
  });
  test('invisible characters that are letters, marks or symbols are refused (review F1)', () => {
    for (const ch of [
      '͏', // combining grapheme joiner (Mn)
      '︀', // variation selector 1 (Mn)
      '️', // emoji presentation, not after a pictograph
      '︎', // text presentation
      '\u{E0100}', // variation selector 17 (Mn)
      'ᅟ', // Hangul choseong filler (Lo)
      'ᅠ', // Hangul jungseong filler (Lo)
      'ㅤ', // Hangul filler (Lo)
      'ﾠ', // halfwidth Hangul filler (Lo)
      '⠀', // Braille pattern blank (So)
    ]) {
      const hex = ch.codePointAt(0)?.toString(16);
      assert.equal(freeTextProblem(`Blue${ch}`, 40), 'contains an invisible character', hex);
      assert.equal(freeTextProblem(`Bl${ch}ue`, 40), 'contains an invisible character', hex);
      assert.notEqual(freeTextProblem(ch, 40), null, `${hex} alone`);
      assert.equal(ElectionTitleSchema.safeParse(ch).success, false, `${hex} as a name`);
    }
  });
  test('a name needs a letter or number and cannot start with a combining mark', () => {
    assert.equal(freeTextProblem('́Blue', 40), 'starts with a combining mark');
    assert.equal(freeTextProblem('!!!', 40), 'has no letter or number');
    assert.equal(freeTextProblem('\u{1F600}', 40), 'has no letter or number');
    assert.equal(freeTextProblem('Team 1', 40), null);
    assert.equal(freeTextProblem('7', 40), null);
  });
  test('emoji: U+FE0F directly after a pictograph is allowed', () => {
    assert.equal(freeTextProblem('Sun ☀️', 40), null);
    assert.equal(freeTextProblem('Sun \u{1F600}', 40), null);
    assert.equal(freeTextProblem('Sun ☀️️', 40), 'contains an invisible character');
  });
});

describe('schemas', () => {
  test('OptionLabelSchema and ElectionTitleSchema', () => {
    assert.equal(OPTION_LABEL_MAX_CHARS, 40);
    assert.equal(ELECTION_TITLE_MAX_CHARS, 80);
    assert.equal(OptionLabelSchema.safeParse('Team A').success, true);
    assert.equal(OptionLabelSchema.safeParse('x'.repeat(41)).success, false);
    assert.equal(OptionLabelSchema.safeParse(' x').success, false);
    assert.equal(OptionLabelSchema.safeParse(7).success, false);
    const r = OptionLabelSchema.safeParse('');
    assert.equal(r.success, false);
    if (!r.success) assert.equal(r.error.issues[0]?.message, 'label is empty');
    assert.equal(ElectionTitleSchema.safeParse('x'.repeat(80)).success, true);
    assert.equal(ElectionTitleSchema.safeParse('x'.repeat(81)).success, false);
    const t = ElectionTitleSchema.safeParse('a‮b');
    if (!t.success) {
      assert.equal(t.error.issues[0]?.message, 'name contains a character that is not allowed');
    } else assert.fail('a bidi override is refused');
  });
  test('OptionLabelRefSchema is strict', () => {
    const ref = { contestId: 'president', optionId: 'rivers', label: 'Red' };
    assert.equal(OptionLabelRefSchema.safeParse(ref).success, true);
    assert.equal(OptionLabelRefSchema.safeParse({ ...ref, extra: 1 }).success, false);
    assert.equal(OptionLabelRefSchema.safeParse({ ...ref, contestId: 'President' }).success, false);
  });
});

describe('duplicates', () => {
  test('labelKey ignores case; duplicateLabel finds the later one', () => {
    assert.equal(labelKey('Team A'), labelKey('team a'));
    assert.equal(
      duplicateLabel({
        options: [
          { optionId: 'a', label: 'Red' },
          { optionId: 'b', label: 'Blue' },
          { optionId: 'c', label: 'RED' },
        ],
      }),
      'RED',
    );
    assert.equal(
      duplicateLabel({
        options: [
          { optionId: 'a', label: 'Red' },
          { optionId: 'b', label: 'Blue' },
        ],
      }),
      null,
    );
  });
  test('labelKey is a visual skeleton: compatibility forms and ignorables collide', () => {
    assert.equal(labelKey('Ｂlue'), labelKey('Blue')); // full-width B
    assert.equal(labelKey('Blue͏'), labelKey('Blue'));
    assert.equal(labelKey('Blue⠀'), labelKey('Blue'));
    assert.equal(labelKey('Sun ☀️'), labelKey('Sun ☀'));
    assert.notEqual(labelKey('Blue'), labelKey('Bleu'));
    const pair = (b: string): string | null =>
      duplicateLabel({
        options: [
          { optionId: 'a', label: 'Blue' },
          { optionId: 'b', label: b },
        ],
      });
    assert.equal(pair('ＢLUE'), 'ＢLUE');
    assert.equal(pair('Sun'), null);
  });
});

describe('labelledBallotContests', () => {
  test('no labels: the template contests unchanged', () => {
    const r = labelledBallotContests(template, [], []);
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.equal(r.contests[0]?.options.length, 4); // vale not included
      assert.equal(r.contests[0]?.options[0]?.label, 'Alex Rivers');
    }
  });
  test('renames apply to their option only', () => {
    const r = labelledBallotContests(
      template,
      [VALE],
      [
        { contestId: 'president', optionId: 'rivers', label: 'Red Team' },
        { contestId: 'president', optionId: 'vale', label: 'Green Team' },
      ],
    );
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.deepEqual(
        r.contests[0]?.options.map((o) => o.label),
        ['Red Team', 'Blair Summit', 'Casey Meadow', 'Skip this contest', 'Green Team'],
      );
      assert.equal(r.contests[1]?.options[0]?.label, 'Dana Frost');
    }
    // The template itself is untouched.
    assert.equal(template[0]?.options[0]?.label, 'Alex Rivers');
  });
  test('unknown_option_label: an unknown option, an optional option not included, a ref twice', () => {
    const code = (refs: { contestId: string; optionId: string; label: string }[]): string => {
      const r = labelledBallotContests(template, [], refs);
      return r.ok ? 'ok' : r.code;
    };
    assert.equal(
      code([{ contestId: 'president', optionId: 'nobody', label: 'X' }]),
      'unknown_option_label',
    );
    assert.equal(
      code([{ contestId: 'mayor', optionId: 'rivers', label: 'X' }]),
      'unknown_option_label',
    );
    assert.equal(
      code([{ contestId: 'president', optionId: 'vale', label: 'X' }]),
      'unknown_option_label',
    );
    assert.equal(
      code([
        { contestId: 'president', optionId: 'rivers', label: 'X' },
        { contestId: 'president', optionId: 'rivers', label: 'Y' },
      ]),
      'unknown_option_label',
    );
  });
  test("duplicate_label: a rename to another option's default label, ignoring case", () => {
    const r = labelledBallotContests(
      template,
      [],
      [{ contestId: 'president', optionId: 'rivers', label: 'blair summit' }],
    );
    assert.equal(r.ok ? 'ok' : r.code, 'duplicate_label');
    const swap = labelledBallotContests(
      template,
      [],
      [
        { contestId: 'president', optionId: 'rivers', label: 'Blair Summit' },
        { contestId: 'president', optionId: 'summit', label: 'Alex Rivers' },
      ],
    );
    assert.equal(swap.ok, true);
  });
});

describe('both configs fit the bounds', () => {
  const check = (cfg: JurisdictionsConfig): void => {
    assert.equal(ElectionTitleSchema.safeParse(cfg.ballotTemplate.title).success, true);
    for (const c of cfg.ballotTemplate.contests) {
      for (const o of c.options) {
        assert.equal(OptionLabelSchema.safeParse(o.label).success, true, o.label);
      }
      assert.equal(duplicateLabel(c), null, c.contestId);
    }
  };
  test('config/jurisdictions.json and the test fixture', () => {
    check(loadJurisdictionsConfig());
    check(fixture);
  });
});
