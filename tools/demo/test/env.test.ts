// The demo's tier environment (Phase 4a spec 4.13, 8.3): forced values, stripped variables, and
// no shell DATABASE_URL_* (or config, keys dir, K_states) surviving into any tier instance.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { planInstances } from '@vs/launcher';
import { envSuffix, listTiers, SIM_MAX_VOTERS_PER_COUNTY } from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import { parseServerEnv } from '@vs/server-core';
import {
  DEFAULT_TIER_ENV,
  FORCED_TIER_ENV,
  HOSTED_DEFAULT_TIER_ENV,
  HOSTED_FORCED_TIER_ENV,
  hostedTierEnv,
  localDatabaseUrls,
  mergedTierEnv,
  strippedEnv,
} from '../src/env.js';
import { generateDemoSecrets, passwordMap } from '../src/secrets.js';

const cfg = loadJurisdictionsConfig(TEST_CONFIG_PATH);

const shell: Record<string, string> = {
  PATH: '/usr/bin',
  DATABASE_URL_PINE: 'postgres://shell-user:shell-pw@remotedb:5432/vote_county_pine',
  MIGRATION_DATABASE_URL_PINE: 'postgres://shell-owner:shell-pw@remotedb:5432/x',
  DATABASE_URL: 'postgres://shell:pw@remotedb/x',
  TIER_SIGNING_KEY_FEDERAL: 'shell-secret',
  TEST_DATABASE_URL_COUNTY: 'postgres://t:t@remotedb/t',
  REMOTE_TEST_X: '1',
  STATES_FP_KEY: 'shell-kstates',
  VS_CONFIG_PATH: '/elsewhere/config.json',
  VS_KEYS_DIR: '/elsewhere/keys',
  VS_WEB_MODE: 'production',
  VS_PEER_MODE: 'public',
  RATE_LIMIT_MULTIPLIER: '1',
  LOG_LEVEL: 'debug',
};

describe('demo tier environment', () => {
  it('strips every inherited credential, config and keys-dir variable', () => {
    const s = strippedEnv(shell);
    assert.deepEqual(Object.keys(s).sort(), [
      'LOG_LEVEL',
      'PATH',
      'RATE_LIMIT_MULTIPLIER',
      'VS_PEER_MODE',
      'VS_WEB_MODE',
    ]);
  });

  it('forces the dev modes and multiplier, keeps shell overrides of the defaults', () => {
    const urls = localDatabaseUrls(cfg, passwordMap(generateDemoSecrets(cfg)), 8690);
    const merged = mergedTierEnv(shell, urls);
    for (const [k, v] of Object.entries(FORCED_TIER_ENV)) assert.equal(merged[k], v, k);
    assert.equal(merged.VS_WEB_MODE, 'dev');
    assert.equal(merged.VS_PEER_MODE, 'dev');
    assert.equal(merged.RATE_LIMIT_MULTIPLIER, '1000');
    // Phase 5a: Start next year is on in the demo, whatever the shell says.
    assert.equal(merged.DEMO_YEAR_ENABLED, 'true');
    assert.equal(
      mergedTierEnv({ ...shell, DEMO_YEAR_ENABLED: 'false' }, urls).DEMO_YEAR_ENABLED,
      'true',
    );
    assert.equal(merged.LOG_LEVEL, 'debug'); // the shell may override a default
    assert.equal(
      merged.REGISTRATION_SYNC_INTERVAL_MS,
      DEFAULT_TIER_ENV.REGISTRATION_SYNC_INTERVAL_MS,
    );
    assert.equal(merged.ELECTION_SYNC_INTERVAL_MS, '2000');
    assert.equal(merged.ROSTER_PUSH_INTERVAL_MS, '2000');
    assert.equal('BALLOT_SEQ_LIMIT' in merged, false, 'no re-vote cap in the local demo');
    assert.equal(mergedTierEnv({}, urls).LOG_LEVEL, 'warn');
    for (const k of [
      'VS_CONFIG_PATH',
      'VS_KEYS_DIR',
      'STATES_FP_KEY',
      'DATABASE_URL',
      'REMOTE_TEST_X',
    ]) {
      assert.equal(k in merged, false, k);
    }
  });

  it('every tier gets only its own local database URLs (no shell URL survives)', () => {
    const secrets = generateDemoSecrets(cfg);
    const urls = localDatabaseUrls(cfg, passwordMap(secrets), 8690);
    const merged = mergedTierEnv(shell, urls);
    const { instances, missing } = planInstances(cfg, merged, {
      configPath: TEST_CONFIG_PATH,
      keysDir: '/repo/keys',
    });
    assert.deepEqual(missing, []);
    assert.deepEqual(
      instances.map((i) => i.tierId),
      listTiers(cfg).map((t) => t.id),
    );
    for (const inst of instances) {
      const suffix = envSuffix(inst.tierId);
      const tier = listTiers(cfg).find((t) => t.id === inst.tierId);
      assert.ok(tier);
      assert.equal(inst.env.DATABASE_URL, urls[`DATABASE_URL_${suffix}`]);
      assert.equal(inst.env.MIGRATION_DATABASE_URL, urls[`MIGRATION_DATABASE_URL_${suffix}`]);
      assert.match(
        inst.env.DATABASE_URL ?? '',
        new RegExp(`@127\\.0\\.0\\.1:8690/${tier.database}$`),
      );
      assert.equal(inst.env.VS_CONFIG_PATH, TEST_CONFIG_PATH);
      assert.equal(inst.env.VS_KEYS_DIR, '/repo/keys');
      assert.equal(inst.env.VS_WEB_MODE, 'dev');
      assert.equal(inst.env.RATE_LIMIT_MULTIPLIER, '1000');
      assert.equal('STATES_FP_KEY' in inst.env, false);
      assert.equal('TIER_SIGNING_KEY' in inst.env, false);
      // No other tier's URL and nothing from the shell.
      const text = JSON.stringify(inst.env);
      assert.equal(text.includes('remotedb'), false);
      assert.equal(text.includes('shell-pw'), false);
      for (const key of Object.keys(inst.env)) {
        assert.equal(/^(MIGRATION_)?DATABASE_URL_/.test(key), false, `${inst.tierId}: ${key}`);
      }
    }
  });

  it('local URLs use each database role with its own generated password', () => {
    const secrets = generateDemoSecrets(cfg);
    const urls = localDatabaseUrls(cfg, passwordMap(secrets), 9999);
    const pine = urls.DATABASE_URL_PINE ?? '';
    const pw = secrets.roles['vote_county_pine_app'] ?? 'missing';
    assert.ok(
      pine.startsWith(`postgres://vote_county_pine_app:${encodeURIComponent(pw)}@127.0.0.1:9999/`),
    );
    assert.equal(Object.keys(urls).length, 2 * listTiers(cfg).length);
    assert.throws(() => localDatabaseUrls(cfg, new Map(), 1), /no password/);
  });
});

describe('hosted tier environment (hosting spec 2.4)', () => {
  it('has exactly the specified forced values and defaults', () => {
    assert.deepEqual(HOSTED_FORCED_TIER_ENV, {
      VS_WEB_MODE: 'production',
      VS_PEER_MODE: 'dev',
      LOCAL_RATE_LIMIT_MULTIPLIER: '1000',
      ELECTION_LIMIT: '90',
      APPLICATION_LIMIT: '2000',
      VISITOR_ELECTION_LIMIT: '20',
      VISITOR_APPLICATION_LIMIT: '1800',
      BALLOT_SEQ_LIMIT: '20',
      DEMO_YEAR_ENABLED: 'true',
    });
    // Visitors never fill what the simulator needs (review F1): its voters per county, and most
    // of the elections for Randomize.
    const n = (k: string): number => Number(HOSTED_FORCED_TIER_ENV[k]);
    assert.ok(n('APPLICATION_LIMIT') - n('VISITOR_APPLICATION_LIMIT') >= SIM_MAX_VOTERS_PER_COUNTY);
    assert.ok(n('ELECTION_LIMIT') - n('VISITOR_ELECTION_LIMIT') >= 50);
    assert.deepEqual(HOSTED_DEFAULT_TIER_ENV, {
      LOG_LEVEL: 'warn',
      REGISTRATION_SYNC_INTERVAL_MS: '1000',
      ELECTION_SYNC_INTERVAL_MS: '5000',
      ROSTER_PUSH_INTERVAL_MS: '2000',
    });
  });

  it('defaults < shell (stripped) < forced < RATE_LIMIT_MULTIPLIER from the flag < DB URLs', () => {
    const urls = localDatabaseUrls(cfg, passwordMap(generateDemoSecrets(cfg)), 8690);
    const hostile = {
      ...shell,
      VS_WEB_MODE: 'dev',
      VS_PEER_MODE: 'public',
      LOCAL_RATE_LIMIT_MULTIPLIER: '1',
      ELECTION_LIMIT: '100000',
      APPLICATION_LIMIT: '10000000',
      RATE_LIMIT_MULTIPLIER: '100000',
      ELECTION_SYNC_INTERVAL_MS: '7000',
      DEMO_YEAR_ENABLED: 'false',
    };
    const env = hostedTierEnv(hostile, urls, { visitorRateMultiplier: 3 });
    assert.equal(env.DEMO_YEAR_ENABLED, 'true', 'Phase 5a: forced on in hosted mode');
    for (const [k, v] of Object.entries(HOSTED_FORCED_TIER_ENV)) assert.equal(env[k], v, k);
    assert.equal(env.RATE_LIMIT_MULTIPLIER, '3', 'the flag, never the shell');
    assert.equal(hostedTierEnv({}, urls, { visitorRateMultiplier: 1 }).RATE_LIMIT_MULTIPLIER, '1');
    assert.equal(env.LOG_LEVEL, 'debug', 'the shell may override a default');
    assert.equal(env.ELECTION_SYNC_INTERVAL_MS, '7000');
    const quiet = hostedTierEnv({}, urls, { visitorRateMultiplier: 1 });
    assert.equal(quiet.LOG_LEVEL, 'warn');
    assert.equal(quiet.ELECTION_SYNC_INTERVAL_MS, '5000');
    assert.equal(quiet.ROSTER_PUSH_INTERVAL_MS, '2000');
    assert.equal(
      hostedTierEnv({ BALLOT_SEQ_LIMIT: '1000000' }, urls, { visitorRateMultiplier: 1 })
        .BALLOT_SEQ_LIMIT,
      '20',
      'the re-vote cap is forced',
    );
    for (const k of [
      'VS_CONFIG_PATH',
      'VS_KEYS_DIR',
      'STATES_FP_KEY',
      'DATABASE_URL',
      'REMOTE_TEST_X',
      'TEST_DATABASE_URL_COUNTY',
      'TIER_SIGNING_KEY_FEDERAL',
    ]) {
      assert.equal(k in env, false, k);
    }
    assert.equal(env.DATABASE_URL_PINE, urls.DATABASE_URL_PINE);
    assert.equal(JSON.stringify(env).includes('remotedb'), false);
  });

  it('every tier instance parses in production mode with the hosted bounds', () => {
    const urls = localDatabaseUrls(cfg, passwordMap(generateDemoSecrets(cfg)), 8690);
    const { instances, missing } = planInstances(
      cfg,
      hostedTierEnv(shell, urls, { visitorRateMultiplier: 1 }),
      { configPath: TEST_CONFIG_PATH, keysDir: '/repo/keys' },
    );
    assert.deepEqual(missing, []);
    for (const inst of instances) {
      assert.equal(inst.env.HOST, '127.0.0.1');
      const parsed = parseServerEnv(inst.env);
      assert.equal(parsed.webMode, 'production', inst.tierId);
      assert.equal(parsed.peerMode, 'dev', inst.tierId);
      assert.equal(parsed.rateLimitMultiplier, 1);
      assert.equal(parsed.localRateLimitMultiplier, 1000);
      assert.equal(parsed.electionLimit, 90);
      assert.equal(parsed.applicationLimit, 2000);
      assert.equal(parsed.visitorElectionLimit, 20);
      assert.equal(parsed.visitorApplicationLimit, 1800);
      assert.equal(JSON.stringify(inst.env).includes('shell-pw'), false);
    }
  });
});
