import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import pg from 'pg';
import { listTiers } from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import {
  demoDb,
  superuserUrl,
  superuserUrlFor,
  testDb,
  underHarness,
  type TestDbKind,
} from '../src/env.js';

describe(
  'test harness environment',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    const cfg = loadJurisdictionsConfig(TEST_CONFIG_PATH);

    test('every variable of the contract is set and parses as a URL', () => {
      assert.equal(process.env.VS_TEST, '1');
      assert.equal(process.env.NODE_ENV, 'test');
      const urls: string[] = [superuserUrl()];
      for (const kind of ['county', 'state', 'federal'] as TestDbKind[]) {
        const db = testDb(kind);
        assert.equal(db.database, cfg.testDatabases[kind]);
        urls.push(db.app, db.owner);
      }
      for (const tier of listTiers(cfg)) {
        const db = demoDb(tier.id);
        assert.equal(db.database, tier.database);
        urls.push(db.app, db.owner);
      }
      for (const url of urls) {
        const u = new URL(url);
        assert.equal(u.protocol, 'postgres:');
        assert.equal(u.hostname, '127.0.0.1');
      }
      assert.equal(new URL(superuserUrlFor('vote_test_state')).pathname, '/vote_test_state');
    });

    test('no outside database credentials or keys leak into tests', () => {
      for (const key of Object.keys(process.env)) {
        assert.doesNotMatch(
          key,
          /^(MIGRATION_)?DATABASE_URL|^TIER_SIGNING_KEY|^REMOTE_TEST_|^STATES_FP_KEY$/,
        );
      }
    });

    test('the superuser sees the 9 vote_* databases', async () => {
      const client = new pg.Client({ connectionString: superuserUrl() });
      await client.connect();
      try {
        const r = await client.query<{ datname: string }>(
          "SELECT datname FROM pg_database WHERE datname LIKE 'vote\\_%' ORDER BY datname",
        );
        assert.equal(r.rows.length, 9);
      } finally {
        await client.end();
      }
    });
  },
);
