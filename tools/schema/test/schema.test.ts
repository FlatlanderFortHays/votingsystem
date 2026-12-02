// The committed schema files (db/schema/*.sql and docs/SCHEMA.md) must match what the migrations
// build: this runs every tier type's migrations on its test database, reads the schema back from
// the catalog and compares. When it fails, run `npm run schema:generate` and commit the result.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import pg from 'pg';
import { loadJurisdictionsConfig, REPO_ROOT, TEST_CONFIG_PATH } from '@vs/shared/node';
import { testDb } from '@vs/test-harness/env';
import { migrateAndIntrospect } from '../src/build.js';
import {
  introspectSchema,
  TIER_KINDS,
  type SchemaSnapshot,
  type TierKind,
} from '../src/introspect.js';
import { exampleRoleStatements, renderSchemaFiles } from '../src/render.js';

const cfg = loadJurisdictionsConfig(TEST_CONFIG_PATH);

async function withOwner<T>(kind: TierKind, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: testDb(kind).owner });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** Leaves the test database empty, as the bootstrap does: no migration applied. */
async function resetSchema(kind: TierKind): Promise<void> {
  await withOwner(kind, async (client) => {
    await client.query('DROP SCHEMA public CASCADE');
    await client.query('CREATE SCHEMA public');
  });
}

describe('schema files', () => {
  test('db/schema/*.sql and docs/SCHEMA.md match what the migrations build', async () => {
    const snapshots: SchemaSnapshot[] = [];
    for (const kind of TIER_KINDS) {
      await resetSchema(kind);
      snapshots.push(await migrateAndIntrospect(testDb(kind).owner, kind));
    }
    for (const [path, expected] of renderSchemaFiles(snapshots, cfg)) {
      const committed = await readFile(join(REPO_ROOT, path), 'utf8').catch(() => null);
      assert.ok(committed !== null, `${path} is missing: run npm run schema:generate`);
      assert.ok(
        committed === expected,
        `${path} no longer matches the migrations: run npm run schema:generate and commit it`,
      );
    }
  });

  test('an object the tool cannot render makes it fail instead of leaving it out', async () => {
    await resetSchema('county');
    await withOwner('county', async (client) => {
      await client.query('CREATE VIEW unrendered AS SELECT 1 AS one');
      await assert.rejects(introspectSchema(client, 'county'), /does not render.*unrendered/);
    });
    await resetSchema('county');
  });

  test('the role example never carries a password verifier', () => {
    const { cluster, perDatabase } = exampleRoleStatements(cfg);
    const sql = [...cluster, ...perDatabase].join('\n');
    assert.ok(!sql.includes('SCRAM-SHA-256$'), 'a verifier leaked into the example');
    assert.ok(!sql.includes('vote_test_'), 'the example still names a test database');
    assert.match(sql, /PASSWORD '<SCRAM-SHA-256 verifier>'/);
    assert.match(sql, /CONNECTION LIMIT 4 IN ROLE "vote_app"/);
  });
});
