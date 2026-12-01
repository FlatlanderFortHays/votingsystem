import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import {
  ConfigError,
  countyContestIds,
  envSuffix,
  findTier,
  getTier,
  listCounties,
  listCountyIds,
  listTiers,
  listTrustees,
  MAX_CONTESTS_PER_STYLE,
  parseJurisdictionsConfig,
  peersForCounty,
  stateOfCounty,
  webSettings,
  type JurisdictionsConfig,
} from '../src/index.js';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '../src/node/index.js';

const RAW = JSON.parse(readFileSync(TEST_CONFIG_PATH, 'utf8')) as Record<string, unknown>;
const cfg = loadJurisdictionsConfig(TEST_CONFIG_PATH);

// A deep copy of the fixture config to break in one place.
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

function accepts(name: string, mutate: (c: JurisdictionsConfig) => void): void {
  test(`accepts: ${name}`, () => {
    assert.doesNotThrow(() => parseJurisdictionsConfig(variant(mutate)));
  });
}

describe('fixture config', () => {
  test('parses as version 2 with trustees and a ballot template', () => {
    assert.equal(cfg.version, 2);
    assert.equal(cfg.ballotTemplate.title, 'Demo General Election 2026');
    assert.equal(cfg.ballotTemplate.contests.length, 6);
    assert.equal('demoElection' in cfg, false);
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
    assert.equal(envSuffix('little-river'), 'LITTLE_RIVER');
    assert.equal(envSuffix('pine'), 'PINE');
    assert.deepEqual(webSettings(cfg, 'dev'), {
      origin: 'http://localhost:5173',
      rpId: 'localhost',
    });
    assert.equal(webSettings(cfg, 'production').origin.startsWith('https://'), true);
  });

  test('listCounties: config order with state, fips and population (null in the fixture)', () => {
    assert.deepEqual(listCounties(cfg), [
      {
        id: 'pine',
        name: 'Pine County',
        stateId: 'aurora',
        stateName: 'State of Aurora',
        devPort: 8611,
        fips: null,
        population: null,
      },
      {
        id: 'cedar',
        name: 'Cedar County',
        stateId: 'aurora',
        stateName: 'State of Aurora',
        devPort: 8612,
        fips: null,
        population: null,
      },
      {
        id: 'harbor',
        name: 'Harbor County',
        stateId: 'borealis',
        stateName: 'State of Borealis',
        devPort: 8621,
        fips: null,
        population: null,
      },
    ]);
    const withFips = parseJurisdictionsConfig(
      variant((c) => {
        c.states[1]!.counties[0]!.fips = '48113';
        c.states[1]!.counties[0]!.population = 2614000;
      }),
    );
    const harbor = listCounties(withFips).find((x) => x.id === 'harbor')!;
    assert.equal(harbor.fips, '48113');
    assert.equal(harbor.population, 2614000);
  });

  test('listTrustees: config order, as copies', () => {
    const trustees = listTrustees(cfg);
    assert.deepEqual(
      trustees.map((t) => t.id),
      ['federal', 'aurora', 'pine', 'cedar', 'borealis', 'harbor'],
    );
    assert.equal(trustees[0]!.name, 'Federal');
    trustees[0]!.name = 'changed';
    assert.equal(cfg.trustees[0]!.name, 'Federal');
  });

  test('countyContestIds: federal, state, county; ConfigError for an unknown county', () => {
    assert.deepEqual(countyContestIds(cfg, 'pine'), [
      'president',
      'governor-aurora',
      'sheriff-pine',
    ]);
    assert.deepEqual(countyContestIds(cfg, 'harbor'), [
      'president',
      'governor-borealis',
      'sheriff-harbor',
    ]);
    assert.throws(() => countyContestIds(cfg, 'aurora'), ConfigError);
    assert.throws(() => countyContestIds(cfg, 'nowhere'), ConfigError);
  });

  test('countyContestIds keeps template order within a level', () => {
    const two = parseJurisdictionsConfig(
      variant((c) => {
        c.ballotTemplate.contests.push({
          contestId: 'senate',
          jurisdiction: 'federal',
          title: 'Senate',
          selections: 1,
          options: [
            { optionId: 'x', label: 'X' },
            { optionId: 'y', label: 'Y' },
          ],
        });
      }),
    );
    assert.deepEqual(countyContestIds(two, 'cedar'), [
      'president',
      'senate',
      'governor-aurora',
      'sheriff-cedar',
    ]);
  });

  test('the president contest has Skip as an ordinary option and one optional option', () => {
    const president = cfg.ballotTemplate.contests.find((c) => c.contestId === 'president')!;
    assert.deepEqual(
      president.options.map((o) => o.optionId),
      ['rivers', 'summit', 'meadow', 'skip', 'vale'],
    );
    assert.equal(president.options.at(-1)!.optional, true);
  });

  test('loadJurisdictionsConfig names the path on failure', () => {
    assert.throws(
      () => loadJurisdictionsConfig('does/not/exist.json'),
      (error: unknown) => error instanceof ConfigError && error.message.includes('exist.json'),
    );
  });
});

describe('superRefine rules', () => {
  rejects('version 1', (c) => ((c as { version: number }).version = 1), /version/);
  rejects(
    'a v1 demoElection key',
    (c) => Object.assign(c, { demoElection: { electionId: 'demo-2026' } }),
    /demoElection|Unrecognized/i,
  );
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
  accepts('the longest database name', (c) => (c.federal.database = `vote_${'x'.repeat(50)}`));

  // Trustees.
  rejects(
    'duplicate trustee id',
    (c) => (c.trustees[1]!.id = 'federal'),
    /trustees\.1\.id: duplicate trustee id "federal"/,
  );
  rejects('no trustees', (c) => (c.trustees = []), /trustees/);
  rejects(
    'too many trustees',
    (c) => (c.trustees = Array.from({ length: 17 }, (_, i) => ({ id: `t${i}`, name: `T${i}` }))),
    /trustees/,
  );
  rejects('trustee id with a dot', (c) => (c.trustees[0]!.id = 'a.b'), /trustees\.0\.id/);
  rejects('trustee id with a slash', (c) => (c.trustees[0]!.id = 'a/b'), /trustees\.0\.id/);
  accepts('trustees that are not tiers', (c) => {
    c.trustees = [
      { id: 'federal', name: 'Federal election office' },
      { id: 'team-a-observer', name: 'Team A observer' },
    ];
  });

  // Ballot template.
  test('accepts: Skip is an ordinary option (contests without one)', () => {
    assert.doesNotThrow(() =>
      parseJurisdictionsConfig(
        variant((c) => {
          for (const contest of c.ballotTemplate.contests) {
            contest.options = contest.options.filter((o) => o.optionId !== 'skip');
          }
        }),
      ),
    );
  });
  rejects(
    'duplicate option id',
    (c) => (c.ballotTemplate.contests[0]!.options[1]!.optionId = 'rivers'),
    /duplicate option id "rivers"/,
  );
  rejects(
    'duplicate option id between a required and an optional option',
    (c) => (c.ballotTemplate.contests[0]!.options[4]!.optionId = 'rivers'),
    /duplicate option id "rivers"/,
  );
  rejects(
    'duplicate contest id',
    (c) => (c.ballotTemplate.contests[2]!.contestId = 'governor-aurora'),
    /duplicate contest id/,
  );
  rejects(
    'contest with unknown jurisdiction',
    (c) => (c.ballotTemplate.contests[5]!.jurisdiction = 'atlantis'),
    /unknown jurisdiction "atlantis"/,
  );
  rejects(
    'fewer than two options that are not optional',
    (c) => {
      const contest = c.ballotTemplate.contests[1]!;
      contest.options = [
        { optionId: 'frost', label: 'Dana Frost' },
        { optionId: 'glacier', label: 'Ellis Glacier', optional: true },
      ];
    },
    /contest "governor-aurora" needs at least two options that are not optional/,
  );
  accepts('optional: false counts as required', (c) => {
    c.ballotTemplate.contests[1]!.options = [
      { optionId: 'frost', label: 'Dana Frost', optional: false },
      { optionId: 'glacier', label: 'Ellis Glacier' },
    ];
  });
  rejects(
    'an unknown key on a template option',
    (c) => {
      Object.assign(c.ballotTemplate.contests[0]!.options[0]!, { extra: 1 });
    },
    /ballotTemplate/,
  );
  rejects('an empty template title', (c) => (c.ballotTemplate.title = ''), /ballotTemplate\.title/);

  // Contests per county ballot: 1 to MAX_CONTESTS_PER_STYLE.
  accepts('a county with no county contest (only federal and state contests)', (c) => {
    c.ballotTemplate.contests = c.ballotTemplate.contests.filter((x) => x.jurisdiction !== 'cedar');
  });
  rejects(
    'a county with no contest at all',
    (c) => {
      c.ballotTemplate.contests = c.ballotTemplate.contests.filter(
        (x) => !['federal', 'borealis', 'harbor'].includes(x.jurisdiction),
      );
    },
    /county "harbor" has 0 contests on its ballot/,
  );
  rejects(
    'a county with too many contests',
    (c) => {
      for (let i = 0; i < MAX_CONTESTS_PER_STYLE; i++) {
        c.ballotTemplate.contests.push({
          contestId: `extra-${i}`,
          jurisdiction: 'pine',
          title: `Extra ${i}`,
          selections: 1,
          options: [
            { optionId: 'yes', label: 'Yes' },
            { optionId: 'no', label: 'No' },
          ],
        });
      }
    },
    /county "pine" has 19 contests on its ballot \(1 to 16 allowed\)/,
  );

  // County fips and population.
  accepts('fips and population on a county', (c) => {
    c.states[0]!.counties[0]!.fips = '48113';
    c.states[0]!.counties[0]!.population = 2614000;
  });
  rejects(
    'duplicate fips',
    (c) => {
      c.states[0]!.counties[0]!.fips = '48113';
      c.states[1]!.counties[0]!.fips = '48113';
    },
    /states\.1\.counties\.0\.fips: duplicate fips "48113"/,
  );
  rejects('a four-digit fips', (c) => (c.states[0]!.counties[0]!.fips = '5091'), /fips/);
  rejects('a population of 0', (c) => (c.states[0]!.counties[0]!.population = 0), /population/);
  rejects(
    'a fractional population',
    (c) => (c.states[0]!.counties[0]!.population = 1.5),
    /population/,
  );
  rejects('fips on a state', (c) => Object.assign(c.states[0]!, { fips: '48000' }), /states\.0/);

  rejects(
    'http production origin',
    (c) => (c.web.production.origin = 'http://example.test'),
    /web\.production\.origin/,
  );
  rejects('unknown key', (c) => Object.assign(c.federal, { extra: 1 }), /federal/);
});
