// Phase 5a: manifest version 2 carries the election's name, its year and free team names; version 1
// (every election before 5a) parses exactly as before. Matching against the template: labels are
// free for version 2, pinned for version 1; the structure is pinned for both.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  ElectionManifestSchema,
  manifestYear,
  matchManifestTemplate,
  SignedManifestSchema,
  templateContests,
  type ElectionManifest,
} from '../src/index.js';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '../src/node/index.js';

const K = 'A'.repeat(43);
const K2 = `${'B'.repeat(42)}E`;
const SIG = 'A'.repeat(86);
const T0 = '2026-12-01T00:00:00.000Z';
const T1 = '2026-12-02T00:00:00.000Z';
const trustee = { trusteeId: 'pine', publicKey: K2, pok: { a: K, z: K } };

const v1 = {
  version: 1,
  electionId: 'demo-2026',
  title: 'Demo',
  opensAt: T0,
  closesAt: T1,
  contests: [
    {
      contestId: 'sheriff-pine',
      jurisdiction: 'pine',
      title: 'Sheriff',
      selections: 1,
      options: [
        { optionId: 'spruce', label: 'Indy Spruce' },
        { optionId: 'skip', label: 'Skip this contest' },
      ],
    },
  ],
  ballotStyles: [{ styleId: 'pine', countyId: 'pine', contestIds: ['sheriff-pine'] }],
  trustees: [trustee],
  jointKey: K2,
  tierPublicKeys: [{ tierId: 'federal', publicKey: K }],
};
const v2 = { ...structuredClone(v1), version: 2, title: '2027 Presidential Election', year: 2027 };

const parses = (value: unknown): boolean => ElectionManifestSchema.safeParse(value).success;
function changed(base: object, mutate: (m: Record<string, any>) => void): unknown {
  const m = structuredClone(base) as Record<string, any>;
  mutate(m);
  return m;
}

describe('version 1 (unchanged)', () => {
  test('parses; a year field or a free label rule is not part of it', () => {
    assert.equal(parses(v1), true);
    assert.equal(parses(changed(v1, (m) => (m.year = 2026))), false);
    // Version 1 labels keep their old bounds (1..120 chars, any text): the template pins them.
    assert.equal(
      parses(changed(v1, (m) => (m.contests[0].options[0].label = 'x'.repeat(120)))),
      true,
    );
    assert.equal(manifestYear(ElectionManifestSchema.parse(v1)), 2026);
  });
});

describe('version 2', () => {
  test('parses with a name, a year and free labels', () => {
    assert.equal(parses(v2), true);
    const m = ElectionManifestSchema.parse(v2);
    assert.equal(m.version, 2);
    assert.equal(manifestYear(m), 2027);
    assert.equal(SignedManifestSchema.safeParse({ manifest: v2, signature: SIG }).success, true);
  });
  test('refuses: a missing year, duplicate labels, a 41-char label, a bidi character, a bad title', () => {
    assert.equal(parses(changed(v2, (m) => delete m.year)), false);
    assert.equal(parses(changed(v2, (m) => (m.year = 1999))), false);
    assert.equal(
      parses(changed(v2, (m) => (m.contests[0].options[1].label = 'indy SPRUCE'))),
      false,
    );
    assert.equal(
      parses(changed(v2, (m) => (m.contests[0].options[0].label = 'x'.repeat(41)))),
      false,
    );
    assert.equal(
      parses(changed(v2, (m) => (m.contests[0].options[0].label = 'x'.repeat(40)))),
      true,
    );
    assert.equal(parses(changed(v2, (m) => (m.contests[0].options[0].label = 'Team ‮A'))), false);
    assert.equal(parses(changed(v2, (m) => (m.title = ' padded'))), false);
    assert.equal(parses(changed(v2, (m) => (m.title = 'x'.repeat(81)))), false);
  });
  test('refuses look-alike or blank-looking names (review F1)', () => {
    // Two options that render the same: an invisible joiner, or a full-width letter.
    const second = (label: string): unknown =>
      changed(v2, (m) => (m.contests[0].options[1].label = label));
    assert.equal(parses(second('Indy Spruce͏')), false);
    assert.equal(parses(second('Ｉndy Spruce')), false); // full-width I: same skeleton
    assert.equal(parses(second('Indy Spruce 2')), true);
    // A name that shows as blank.
    assert.equal(parses(changed(v2, (m) => (m.contests[0].options[0].label = 'ㅤ'))), false);
    assert.equal(parses(changed(v2, (m) => (m.title = '⠀'))), false);
  });
  test('strict: no unknown field, no version 3, the shared refinements still apply', () => {
    assert.equal(parses(changed(v2, (m) => (m.popularity = {}))), false);
    assert.equal(parses(changed(v2, (m) => (m.contests[0].options[0].percent = 50))), false);
    assert.equal(parses(changed(v2, (m) => (m.version = 3))), false);
    assert.equal(parses(changed(v2, (m) => (m.closesAt = m.opensAt))), false);
    assert.equal(parses(changed(v2, (m) => (m.contests[0].options[1].optionId = 'spruce'))), false);
  });
});

describe('matchManifestTemplate', () => {
  const cfg = loadJurisdictionsConfig(TEST_CONFIG_PATH);
  const template = cfg.ballotTemplate.contests;
  const base = (version: 1 | 2): ElectionManifest =>
    ({
      ...v1,
      version,
      ...(version === 2 ? { year: 2027 } : {}),
      contests: templateContests(template, []),
    }) as ElectionManifest;

  test('renamed teams: accepted for version 2, refused for version 1', () => {
    for (const version of [1, 2] as const) {
      const m = base(version);
      m.contests[0]!.options[0]!.label = 'Red Team';
      const r = matchManifestTemplate(template, m);
      assert.equal(r.ok, version === 2, `version ${version}`);
    }
  });
  test('the structure is pinned for version 2 too', () => {
    const removed = base(2);
    removed.contests[0]!.options.splice(1, 1); // a required option gone
    assert.equal(matchManifestTemplate(template, removed).ok, false);
    const reordered = base(2);
    reordered.contests[0]!.options.reverse();
    assert.equal(matchManifestTemplate(template, reordered).ok, false);
    const retitled = base(2);
    retitled.contests[0]!.title = 'Emperor';
    assert.equal(matchManifestTemplate(template, retitled).ok, false);
  });
});
