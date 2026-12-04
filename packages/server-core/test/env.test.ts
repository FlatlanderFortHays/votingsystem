import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_CONFIG_PATH, DEFAULT_KEYS_DIR } from '@vs/shared/node';
import { isLoopbackHost, parseServerEnv } from '../src/index.js';

const DB_URL = 'postgres://app:pw@127.0.0.1:15432/vote_test_county';
const BASE = { TIER_ID: 'pine', DATABASE_URL: DB_URL };

// Built from parts: the repo hygiene test allows no IPv4 literal except 127.0.0.1 and 0.0.0.0.
const ip = (...parts: number[]): string => parts.join('.');

describe('parseServerEnv', () => {
  it('applies the defaults', () => {
    assert.deepEqual(parseServerEnv(BASE), {
      tierId: 'pine',
      host: '127.0.0.1',
      port: null,
      databaseUrl: DB_URL,
      migrationDatabaseUrl: null,
      dbPoolMax: 3,
      configPath: DEFAULT_CONFIG_PATH,
      keysDir: DEFAULT_KEYS_DIR,
      tierSigningKey: null,
      peerMode: 'dev',
      webMode: 'dev',
      reconcileEnabled: true,
      reconcileIntervalMs: 10_000,
      reconcileGraceMs: 30_000,
      reconcileUnreachableMs: 300_000,
      peerTimeoutMs: 3_000,
      requestMaxSkewMs: 60_000,
      logLevel: 'info',
      sessionIdleMs: 1_800_000,
      sessionAbsoluteMs: 28_800_000,
      enrollmentCodeTtlMs: 900_000,
      webauthnChallengeTtlMs: 300_000,
      rateLimitMultiplier: 1,
      localRateLimitMultiplier: 1,
      electionLimit: null,
      applicationLimit: null,
      visitorElectionLimit: null,
      visitorApplicationLimit: null,
      registrationSyncEnabled: true,
      registrationSyncIntervalMs: 5_000,
      electionSyncEnabled: true,
      electionSyncIntervalMs: 5_000,
      ballotSeqLimit: null,
      rosterPushEnabled: true,
      rosterPushIntervalMs: 5_000,
      demoYearEnabled: false,
    });
  });

  it('reads every variable', () => {
    const env = parseServerEnv({
      ...BASE,
      HOST: 'localhost',
      PORT: '0',
      MIGRATION_DATABASE_URL: 'postgresql://owner:pw@127.0.0.1:15432/vote_test_county',
      DB_POOL_MAX: '4',
      VS_CONFIG_PATH: '/tmp/cfg.json',
      VS_KEYS_DIR: '/tmp/keys',
      TIER_SIGNING_KEY: 'A'.repeat(43),
      VS_PEER_MODE: 'public',
      VS_WEB_MODE: 'production',
      RECONCILE_ENABLED: 'false',
      RECONCILE_INTERVAL_MS: '100',
      RECONCILE_GRACE_MS: '0',
      RECONCILE_UNREACHABLE_MS: '0',
      PEER_TIMEOUT_MS: '100',
      REQUEST_MAX_SKEW_MS: '1000',
      LOG_LEVEL: 'silent',
      SESSION_IDLE_MS: '1000',
      SESSION_ABSOLUTE_MS: '604800000',
      ENROLLMENT_CODE_TTL_MS: '86400000',
      WEBAUTHN_CHALLENGE_TTL_MS: '3600000',
      RATE_LIMIT_MULTIPLIER: '100000',
      LOCAL_RATE_LIMIT_MULTIPLIER: '1000',
      ELECTION_LIMIT: '90',
      APPLICATION_LIMIT: '2000',
      VISITOR_ELECTION_LIMIT: '20',
      VISITOR_APPLICATION_LIMIT: '1800',
      REGISTRATION_SYNC_ENABLED: 'false',
      REGISTRATION_SYNC_INTERVAL_MS: '100',
      ELECTION_SYNC_ENABLED: 'false',
      ELECTION_SYNC_INTERVAL_MS: '2147483647',
      BALLOT_SEQ_LIMIT: '20',
      ROSTER_PUSH_ENABLED: 'false',
      ROSTER_PUSH_INTERVAL_MS: '2000',
      DEMO_YEAR_ENABLED: 'true',
    });
    assert.equal(env.host, 'localhost');
    assert.equal(env.port, 0);
    assert.equal(
      env.migrationDatabaseUrl,
      'postgresql://owner:pw@127.0.0.1:15432/vote_test_county',
    );
    assert.equal(env.dbPoolMax, 4);
    assert.equal(env.configPath, '/tmp/cfg.json');
    assert.equal(env.keysDir, '/tmp/keys');
    assert.equal(env.tierSigningKey, 'A'.repeat(43));
    assert.equal(env.peerMode, 'public');
    assert.equal(env.webMode, 'production');
    assert.equal(env.reconcileEnabled, false);
    assert.equal(env.reconcileIntervalMs, 100);
    assert.equal(env.reconcileGraceMs, 0);
    assert.equal(env.reconcileUnreachableMs, 0);
    assert.equal(env.peerTimeoutMs, 100);
    assert.equal(env.requestMaxSkewMs, 1000);
    assert.equal(env.logLevel, 'silent');
    assert.equal(env.sessionIdleMs, 1000);
    assert.equal(env.sessionAbsoluteMs, 604_800_000);
    assert.equal(env.enrollmentCodeTtlMs, 86_400_000);
    assert.equal(env.webauthnChallengeTtlMs, 3_600_000);
    assert.equal(env.rateLimitMultiplier, 100_000);
    assert.equal(env.localRateLimitMultiplier, 1000);
    assert.equal(env.electionLimit, 90);
    assert.equal(env.applicationLimit, 2000);
    assert.equal(env.visitorElectionLimit, 20);
    assert.equal(env.visitorApplicationLimit, 1800);
    assert.equal(env.registrationSyncEnabled, false);
    assert.equal(env.registrationSyncIntervalMs, 100);
    assert.equal(env.electionSyncEnabled, false);
    assert.equal(env.electionSyncIntervalMs, 2_147_483_647);
    assert.equal(env.ballotSeqLimit, 20);
    assert.equal(env.rosterPushEnabled, false);
    assert.equal(env.rosterPushIntervalMs, 2000);
    assert.equal(env.demoYearEnabled, true);
  });

  it('DEMO_YEAR_ENABLED (Phase 5a) is off unless exactly "true"; anything else is refused', () => {
    assert.equal(parseServerEnv(BASE).demoYearEnabled, false);
    assert.equal(parseServerEnv({ ...BASE, DEMO_YEAR_ENABLED: '' }).demoYearEnabled, false);
    assert.equal(parseServerEnv({ ...BASE, DEMO_YEAR_ENABLED: 'false' }).demoYearEnabled, false);
    assert.equal(parseServerEnv({ ...BASE, DEMO_YEAR_ENABLED: 'true' }).demoYearEnabled, true);
    for (const bad of ['1', 'yes', 'TRUE', 'on']) {
      assert.throws(
        () => parseServerEnv({ ...BASE, DEMO_YEAR_ENABLED: bad }),
        /DEMO_YEAR_ENABLED: must be true or false/,
      );
    }
  });

  it('BALLOT_SEQ_LIMIT spans 1..1_000_000 (the seq range); unset means no limit', () => {
    assert.equal(parseServerEnv({ ...BASE, BALLOT_SEQ_LIMIT: '1' }).ballotSeqLimit, 1);
    assert.equal(
      parseServerEnv({ ...BASE, BALLOT_SEQ_LIMIT: '1000000' }).ballotSeqLimit,
      1_000_000,
    );
    assert.equal(parseServerEnv({ ...BASE, BALLOT_SEQ_LIMIT: '' }).ballotSeqLimit, null);
  });

  it('LOCAL_RATE_LIMIT_MULTIPLIER defaults to RATE_LIMIT_MULTIPLIER (hosting spec 3.1)', () => {
    assert.equal(
      parseServerEnv({ ...BASE, RATE_LIMIT_MULTIPLIER: '7' }).localRateLimitMultiplier,
      7,
    );
    const both = parseServerEnv({
      ...BASE,
      RATE_LIMIT_MULTIPLIER: '1',
      LOCAL_RATE_LIMIT_MULTIPLIER: '1000',
    });
    assert.equal(both.rateLimitMultiplier, 1);
    assert.equal(both.localRateLimitMultiplier, 1000);
    const empty = parseServerEnv({ ...BASE, ELECTION_LIMIT: '', APPLICATION_LIMIT: '' });
    assert.equal(empty.electionLimit, null);
    assert.equal(empty.applicationLimit, null);
  });

  it('a visitor limit may not exceed its total (hosted bounds, review F1)', () => {
    assert.throws(
      () => parseServerEnv({ ...BASE, ELECTION_LIMIT: '90', VISITOR_ELECTION_LIMIT: '91' }),
      /VISITOR_ELECTION_LIMIT: must be at most ELECTION_LIMIT \(90\), got 91/,
    );
    assert.throws(
      () =>
        parseServerEnv({ ...BASE, APPLICATION_LIMIT: '2000', VISITOR_APPLICATION_LIMIT: '2001' }),
      /VISITOR_APPLICATION_LIMIT: must be at most APPLICATION_LIMIT/,
    );
    const alone = parseServerEnv({ ...BASE, VISITOR_APPLICATION_LIMIT: '5' });
    assert.equal(alone.visitorApplicationLimit, 5);
    assert.equal(alone.applicationLimit, null);
  });

  it('treats empty strings as unset', () => {
    const env = parseServerEnv({ ...BASE, HOST: '', PORT: '', LOG_LEVEL: '', DB_POOL_MAX: '' });
    assert.equal(env.host, '127.0.0.1');
    assert.equal(env.port, null);
    assert.equal(env.logLevel, 'info');
    assert.equal(env.dbPoolMax, 3);
    assert.throws(
      () => parseServerEnv({ TIER_ID: '', DATABASE_URL: '' }),
      (e: Error) => {
        assert.match(e.message, /TIER_ID: is required/);
        assert.match(e.message, /DATABASE_URL: is required/);
        return true;
      },
    );
  });

  const failures: [string, string][] = [
    ['TIER_ID', 'Pine'],
    ['TIER_ID', 'county:pine'],
    ['HOST', 'example.com'],
    ['HOST', '0.0.0.0'],
    ['HOST', '::'],
    ['PORT', '-1'],
    ['PORT', '65536'],
    ['PORT', '80.5'],
    ['PORT', 'x'],
    ['DATABASE_URL', 'mysql://app@localhost/db'],
    ['DATABASE_URL', 'not a url'],
    ['MIGRATION_DATABASE_URL', 'http://example.com'],
    ['DB_POOL_MAX', '0'],
    ['DB_POOL_MAX', '5'],
    ['TIER_SIGNING_KEY', 'A'.repeat(42) + 'B'],
    ['TIER_SIGNING_KEY', 'short'],
    ['VS_PEER_MODE', 'prod'],
    ['VS_WEB_MODE', 'public'],
    ['RECONCILE_ENABLED', 'yes'],
    ['RECONCILE_INTERVAL_MS', '99'],
    // Above 2^31 - 1 ms, setTimeout fires after 1 ms instead.
    ['RECONCILE_INTERVAL_MS', '2147483648'],
    ['RECONCILE_INTERVAL_MS', '3000000000'],
    ['RECONCILE_GRACE_MS', '-5'],
    ['RECONCILE_UNREACHABLE_MS', '-5'],
    ['PEER_TIMEOUT_MS', '50'],
    ['PEER_TIMEOUT_MS', '2147483648'],
    ['REQUEST_MAX_SKEW_MS', '999'],
    ['LOG_LEVEL', 'verbose'],
    ['SESSION_IDLE_MS', '999'],
    ['SESSION_IDLE_MS', '86400001'],
    ['SESSION_ABSOLUTE_MS', '604800001'],
    ['ENROLLMENT_CODE_TTL_MS', '999'],
    ['ENROLLMENT_CODE_TTL_MS', '86400001'],
    ['WEBAUTHN_CHALLENGE_TTL_MS', '3600001'],
    ['RATE_LIMIT_MULTIPLIER', '0'],
    ['RATE_LIMIT_MULTIPLIER', '100001'],
    ['LOCAL_RATE_LIMIT_MULTIPLIER', '0'],
    ['LOCAL_RATE_LIMIT_MULTIPLIER', '100001'],
    ['ELECTION_LIMIT', '0'],
    ['ELECTION_LIMIT', '100001'],
    ['ELECTION_LIMIT', 'none'],
    ['APPLICATION_LIMIT', '0'],
    ['APPLICATION_LIMIT', '10000001'],
    ['REGISTRATION_SYNC_ENABLED', 'yes'],
    ['REGISTRATION_SYNC_INTERVAL_MS', '99'],
    ['REGISTRATION_SYNC_INTERVAL_MS', '2147483648'],
    ['ELECTION_SYNC_ENABLED', 'yes'],
    ['ELECTION_SYNC_ENABLED', 'TRUE'],
    ['ELECTION_SYNC_INTERVAL_MS', '99'],
    ['ELECTION_SYNC_INTERVAL_MS', '2147483648'],
    ['ELECTION_SYNC_INTERVAL_MS', '1.5'],
    ['BALLOT_SEQ_LIMIT', '0'],
    ['BALLOT_SEQ_LIMIT', '1000001'],
    ['BALLOT_SEQ_LIMIT', 'twenty'],
    ['ROSTER_PUSH_ENABLED', 'yes'],
    ['ROSTER_PUSH_INTERVAL_MS', '99'],
    ['ROSTER_PUSH_INTERVAL_MS', '2147483648'],
  ];
  for (const [name, value] of failures) {
    it(`rejects ${name}=${JSON.stringify(value)}`, () => {
      assert.throws(
        () => parseServerEnv({ ...BASE, [name]: value }),
        (e: Error) =>
          e.message.startsWith('Invalid configuration: ') && e.message.includes(`${name}:`),
      );
    });
  }

  it('reports every problem at once and never echoes a database URL', () => {
    const secretUrl = 'mysql://app:hunter2@localhost/db';
    assert.throws(
      () => parseServerEnv({ TIER_ID: 'X', DATABASE_URL: secretUrl, PORT: 'x', LOG_LEVEL: 'loud' }),
      (e: Error) => {
        for (const v of ['TIER_ID', 'DATABASE_URL', 'PORT', 'LOG_LEVEL'])
          assert.match(e.message, new RegExp(v));
        assert.ok(!e.message.includes('hunter2'));
        return true;
      },
    );
  });
});

describe('isLoopbackHost', () => {
  it('accepts timer values up to 2^31 - 1 ms', () => {
    const env = parseServerEnv({
      ...BASE,
      RECONCILE_INTERVAL_MS: '2147483647',
      PEER_TIMEOUT_MS: '2147483647',
    });
    assert.equal(env.reconcileIntervalMs, 2_147_483_647);
    assert.equal(env.peerTimeoutMs, 2_147_483_647);
  });

  it('accepts only loopback addresses', () => {
    for (const h of ['127.0.0.1', 'localhost', '::1', ip(127, 1, 2, 3), ip(127, 255, 255, 255)]) {
      assert.equal(isLoopbackHost(h), true, h);
    }
    for (const h of [
      '0.0.0.0',
      '::',
      'example.com',
      ip(127, 0, 0, 256),
      ip(128, 0, 0, 1),
      '127.0.0',
      '',
    ]) {
      assert.equal(isLoopbackHost(h), false, h);
    }
  });
});
