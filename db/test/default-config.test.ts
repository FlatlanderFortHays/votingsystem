// The default config (DESIGN 3): the 19-tier Dallas topology every dev and demo run uses, and its
// database plan. One of the few tests allowed to load DEFAULT_CONFIG_PATH (its subject is the
// default config); every other test loads the six-tier fixture at TEST_CONFIG_PATH.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { listCounties, listTiers, listTrustees, simVoterTarget } from '@vs/shared';
import { DEFAULT_CONFIG_PATH, loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import { buildBootstrapPlan, generatePassword, listDatabaseSpecs } from '../plan.js';

const cfg = loadJurisdictionsConfig(DEFAULT_CONFIG_PATH);

// id, name, database, port, fips, population (DESIGN 3; Phase 4a spec 3.3).
const COUNTIES: [string, string, string, number, string, number][] = [
  ['dallas', 'Dallas County', 'vote_county_dallas', 8611, '48113', 2614000],
  ['tarrant', 'Tarrant County', 'vote_county_tarrant', 8612, '48439', 2111000],
  ['collin', 'Collin County', 'vote_county_collin', 8613, '48085', 1064000],
  ['denton', 'Denton County', 'vote_county_denton', 8614, '48121', 906000],
  ['rockwall', 'Rockwall County', 'vote_county_rockwall', 8615, '48397', 108000],
  ['love', 'Love County', 'vote_county_love', 8621, '40085', 10000],
  ['carter', 'Carter County', 'vote_county_carter', 8622, '40019', 48000],
  ['marshall', 'Marshall County', 'vote_county_marshall', 8623, '40095', 15000],
  ['bryan', 'Bryan County', 'vote_county_bryan', 8624, '40013', 46000],
  ['choctaw', 'Choctaw County', 'vote_county_choctaw', 8625, '40023', 14000],
  ['miller', 'Miller County', 'vote_county_miller', 8631, '05091', 43000],
  ['little-river', 'Little River County', 'vote_county_little_river', 8632, '05081', 12000],
  ['sevier', 'Sevier County', 'vote_county_sevier', 8633, '05133', 16000],
  ['hempstead', 'Hempstead County', 'vote_county_hempstead', 8634, '05057', 20000],
  ['lafayette', 'Lafayette County', 'vote_county_lafayette', 8635, '05073', 6000],
];
const STATES: [string, string, string, number][] = [
  ['texas', 'State of Texas', 'vote_state_texas', 8610],
  ['oklahoma', 'State of Oklahoma', 'vote_state_oklahoma', 8620],
  ['arkansas', 'State of Arkansas', 'vote_state_arkansas', 8630],
];

describe('the default config (19 tiers)', () => {
  test('version 2', () => {
    assert.equal(cfg.version, 2);
  });

  test('listTiers order', () => {
    assert.deepEqual(
      listTiers(cfg).map((t) => t.id),
      [
        'federal',
        'texas',
        'dallas',
        'tarrant',
        'collin',
        'denton',
        'rockwall',
        'oklahoma',
        'love',
        'carter',
        'marshall',
        'bryan',
        'choctaw',
        'arkansas',
        'miller',
        'little-river',
        'sevier',
        'hempstead',
        'lafayette',
      ],
    );
  });

  test('federal, states and counties: names, databases, ports, fips, population', () => {
    assert.deepEqual(
      { ...cfg.federal, publicKey: null },
      {
        id: 'federal',
        name: 'Federal',
        database: 'vote_federal',
        devPort: 8600,
        publicUrl: null,
        publicKey: null,
      },
    );
    assert.deepEqual(
      cfg.states.map((s) => [s.id, s.name, s.database, s.devPort]),
      STATES,
    );
    assert.deepEqual(
      cfg.states.map((s) => s.counties.length),
      [5, 5, 5],
    );
    assert.deepEqual(
      cfg.states.flatMap((s) =>
        s.counties.map((c) => [c.id, c.name, c.database, c.devPort, c.fips, c.population]),
      ),
      COUNTIES,
    );
    // FIPS state prefixes: Texas 48, Oklahoma 40, Arkansas 05.
    const prefix: Record<string, string> = { texas: '48', oklahoma: '40', arkansas: '05' };
    for (const county of listCounties(cfg)) {
      assert.equal(county.fips?.slice(0, 2), prefix[county.stateId], county.id);
    }
  });

  test('ids, ports, databases and FIPS codes are unique', () => {
    const tiers = listTiers(cfg);
    const unique = (values: unknown[]): void => assert.equal(new Set(values).size, values.length);
    unique(tiers.map((t) => t.id));
    unique(tiers.map((t) => t.devPort));
    unique(tiers.map((t) => t.database));
    unique(listCounties(cfg).map((c) => c.fips));
    for (const t of tiers) assert.ok(t.devPort >= 8600 && t.devPort <= 8635, t.id);
  });

  test('every publicUrl is null and every publicKey is set (npm run keys:generate)', () => {
    for (const t of listTiers(cfg)) {
      assert.equal(t.publicUrl, null, t.id);
      assert.notEqual(t.publicKey, null, t.id);
    }
    assert.equal(cfg.federal.publicKey, 'vgePbCNjOy_MLqFZPoRYmzrHIPY4iZk1GbqHEeKOxhI');
  });

  test('the four trustees, in order', () => {
    assert.deepEqual(listTrustees(cfg), [
      { id: 'federal', name: 'Federal election office' },
      { id: 'team-a-observer', name: 'Team A observer' },
      { id: 'team-b-observer', name: 'Team B observer' },
      { id: 'auditor', name: 'Independent auditor' },
    ]);
  });

  test('the ballot template: one President contest with an optional Team C', () => {
    assert.deepEqual(cfg.ballotTemplate, {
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
    });
    assert.equal('demoElection' in cfg, false);
  });

  test('the database plan: 19 demo databases, 22 with the test databases', () => {
    const demo = listDatabaseSpecs(cfg, 'demo');
    assert.equal(demo.length, 19);
    assert.ok(demo.some((s) => s.database === 'vote_county_little_river'));
    assert.equal(listDatabaseSpecs(cfg, 'all').length, 22);
    const passwords = new Map<string, string>();
    for (const s of demo) {
      passwords.set(s.ownerRole, generatePassword());
      passwords.set(s.appRole, generatePassword());
    }
    const plan = buildBootstrapPlan(cfg, 'demo', passwords, { iterations: 64 });
    assert.equal(plan.perDatabase.length, 19);
  });

  test('simulated voters over the 15 counties: 554', () => {
    const counties = listCounties(cfg);
    assert.equal(counties.length, 15);
    assert.equal(
      counties.reduce((n, c) => n + simVoterTarget(c.population), 0),
      554,
    );
  });
});

describe('the test fixture', () => {
  test('has the six tiers and its trustees equal its tier ids', () => {
    const fixture = loadJurisdictionsConfig(TEST_CONFIG_PATH);
    const ids = listTiers(fixture).map((t) => t.id);
    assert.deepEqual(ids, ['federal', 'aurora', 'pine', 'cedar', 'borealis', 'harbor']);
    assert.deepEqual(
      listTrustees(fixture).map((t) => t.id),
      ids,
    );
  });
});
