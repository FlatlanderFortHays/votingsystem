import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import {
  ConfigError,
  demoBallotStyleSpec,
  envSuffix,
  findTier,
  getTier,
  listCountyIds,
  listTiers,
  parseJurisdictionsConfig,
  peersForCounty,
  stateOfCounty,
  webSettings,
  type JurisdictionsConfig,
} from '../src/index.js';
import { DEFAULT_CONFIG_PATH, loadJurisdictionsConfig } from '../src/node/index.js';

const RAW = JSON.parse(readFileSync(DEFAULT_CONFIG_PATH, 'utf8')) as Record<string, unknown>;
const cfg = loadJurisdictionsConfig();

// A deep copy of the repo config to break in one place.
function variant(mutate: (c: JurisdictionsConfig) => void): unknown {
  const c = structuredClone(RAW) as unknown as JurisdictionsConfig;
  mutate(c);
  return c;
}

function rejects(name: string, mutate: (c: JurisdictionsConfig) => void, pattern: RegExp): void {
  test(`rejects: ${name}`, () => {
    assert.throws(
      () => parseJurisdictionsConfig(variant(mutate)),
      (error: unknown) => error instanceof ConfigError && pattern.test(error.message),
    );
  });
}

describe('repo config', () => {
  test('parses', () => {
    assert.equal(cfg.version, 1);
    assert.equal(cfg.demoElection.electionId, 'demo-2026');
  });

  test('listTiers order and kinds', () => {
    assert.deepEqual(
      listTiers(cfg).map((t) => `${t.kind}:${t.id}`),
      [
        'federal:federal',
        'state:aurora',
        'county:pine',
        'county:cedar',
        'state:borealis',
        'county:harbor',
      ],
    );
    assert.deepEqual(listCountyIds(cfg), ['pine', 'cedar', 'harbor']);
  });

  test('scopes and state ids', () => {
    assert.deepEqual(getTier(cfg, 'pine').scope, ['pine']);
    assert.deepEqual(getTier(cfg, 'aurora').scope, ['pine', 'cedar']);
    assert.deepEqual(getTier(cfg, 'federal').scope, ['pine', 'cedar', 'harbor']);
    assert.equal(getTier(cfg, 'pine').stateId, 'aurora');
    assert.equal(getTier(cfg, 'aurora').stateId, 'aurora');
    assert.equal(getTier(cfg, 'federal').stateId, null);
    assert.equal(getTier(cfg, 'harbor').devPort, 8621);
    assert.equal(stateOfCounty(cfg, 'harbor'), 'borealis');
    assert.throws(() => stateOfCounty(cfg, 'aurora'), ConfigError);
    assert.equal(findTier(cfg, 'nowhere'), undefined);
    assert.throws(() => getTier(cfg, 'nowhere'), /unknown tier "nowhere"/);
  });

  test('peersForCounty for all three kinds', () => {
    assert.deepEqual(peersForCounty(cfg, 'pine', 'pine'), ['aurora', 'federal']);
    assert.deepEqual(peersForCounty(cfg, 'aurora', 'cedar'), ['cedar', 'federal']);
    assert.deepEqual(peersForCounty(cfg, 'federal', 'harbor'), ['harbor', 'borealis']);
    assert.throws(() => peersForCounty(cfg, 'pine', 'cedar'), ConfigError);
    assert.throws(() => peersForCounty(cfg, 'borealis', 'pine'), ConfigError);
  });

  test('envSuffix and webSettings', () => {
    assert.equal(envSuffix('new-york'), 'NEW_YORK');
    assert.equal(envSuffix('pine'), 'PINE');
    assert.deepEqual(webSettings(cfg, 'dev'), {
      origin: 'http://localhost:5173',
      rpId: 'localhost',
    });
    assert.equal(webSettings(cfg, 'production').origin.startsWith('https://'), true);
  });

  test('demoBallotStyleSpec for pine', () => {
    const style = demoBallotStyleSpec(cfg, 'pine');
    assert.equal(style.styleId, 'pine');
    assert.equal(style.countyId, 'pine');
    assert.deepEqual(
      style.contests.map((c) => c.contestId),
      ['president', 'governor-aurora', 'sheriff-pine'],
    );
    assert.equal(
      style.contests.reduce((n, c) => n + c.options.length, 0),
      11,
    );
    assert.deepEqual(style.contests[0]?.options, ['rivers', 'summit', 'meadow', 'skip']);
  });

  test('loadJurisdictionsConfig names the path on failure', () => {
    assert.throws(
      () => loadJurisdictionsConfig('does/not/exist.json'),
      (error: unknown) => error instanceof ConfigError && error.message.includes('exist.json'),
    );
  });
});

describe('superRefine rules', () => {
  rejects('federal id not "federal"', (c) => (c.federal.id = 'nation'), /federal\.id/);
  rejects(
    'duplicate tier id',
    (c) => ((c.states[0]!.counties[1] as { id: string }).id = 'pine'),
    /duplicate tier id "pine"/,
  );
  rejects('duplicate port', (c) => (c.states[1]!.devPort = 8610), /duplicate devPort 8610/);
  rejects(
    'duplicate database',
    (c) => (c.states[1]!.counties[0]!.database = 'vote_county_pine'),
    /duplicate database "vote_county_pine"/,
  );
  rejects(
    'test database equal to a demo database',
    (c) => (c.testDatabases.county = 'vote_county_pine'),
    /duplicate database "vote_county_pine"/,
  );
  rejects(
    'test databases not distinct',
    (c) => (c.testDatabases.state = 'vote_test_county'),
    /duplicate test database/,
  );
  // DATABASE_RE caps names at 55 characters, so `<name>_owner` (61) always fits in 63; the
  // regex is what rejects a longer name.
  rejects(
    'database name too long',
    (c) => (c.federal.database = `vote_${'x'.repeat(51)}`),
    /federal\.database/,
  );
  test('accepts the longest database name', () => {
    assert.doesNotThrow(() =>
      parseJurisdictionsConfig(variant((c) => (c.federal.database = `vote_${'x'.repeat(50)}`))),
    );
  });
  rejects(
    'missing skip option',
    (c) => {
      const contest = c.demoElection.contests[0]!;
      contest.options = contest.options.filter((o) => o.optionId !== 'skip');
    },
    /exactly one "skip"/,
  );
  rejects(
    'duplicate option id',
    (c) => (c.demoElection.contests[0]!.options[1]!.optionId = 'rivers'),
    /duplicate option id "rivers"/,
  );
  rejects(
    'duplicate contest id',
    (c) => (c.demoElection.contests[2]!.contestId = 'governor-aurora'),
    /duplicate contest id/,
  );
  rejects(
    'contest with unknown jurisdiction',
    (c) => (c.demoElection.contests[5]!.jurisdiction = 'atlantis'),
    /unknown jurisdiction "atlantis"/,
  );
  rejects(
    'county without a sheriff contest',
    (c) => {
      c.demoElection.contests = c.demoElection.contests.filter((x) => x.jurisdiction !== 'cedar');
    },
    /county "cedar" needs exactly one county contest, found 0/,
  );
  rejects(
    'http production origin',
    (c) => (c.web.production.origin = 'http://example.test'),
    /web\.production\.origin/,
  );
  rejects('unknown key', (c) => Object.assign(c.federal, { extra: 1 }), /federal/);
});
