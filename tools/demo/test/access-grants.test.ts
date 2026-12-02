// demoAccessGrants (hosting spec 2.9, 4.4): the demo's "Become a registrar / election admin" grant
// callback against real tier-bound databases (the harness's throwaway county and federal test
// databases). Each call creates a NEW principal with a one-time bootstrap code that expires in 15
// minutes; a tier without a database URL is refused, and no error text carries a database URL.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import {
  bindDatabaseToTier,
  COMMON_MIGRATIONS_DIR,
  createPool,
  runMigrations,
} from '@vs/server-core';
import { EnrollmentCodeSchema, UuidSchema, envSuffix } from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import { testDb, underHarness, type TestDbKind } from '@vs/test-harness/env';
import { demoAccessGrants } from '../src/database.js';

const cfg = loadJurisdictionsConfig(TEST_CONFIG_PATH);
const FIFTEEN_MIN = 15 * 60_000;

async function freshBound(kind: TestDbKind, tierId: string): Promise<void> {
  const client = new pg.Client({ connectionString: testDb(kind).owner });
  await client.connect();
  try {
    await client.query('DROP SCHEMA public CASCADE');
    await client.query('CREATE SCHEMA public');
  } finally {
    await client.end();
  }
  const owner = createPool(testDb(kind).owner, 1);
  try {
    await runMigrations(owner, { dirs: [COMMON_MIGRATIONS_DIR] });
  } finally {
    await owner.end();
  }
  const app = createPool(testDb(kind).app, 1);
  try {
    await bindDatabaseToTier(app, tierId, kind);
  } finally {
    await app.end();
  }
}

describe('demoAccessGrants', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let roles: (kind: TestDbKind) => Promise<string[]>;

  before(async () => {
    await freshBound('county', 'pine');
    await freshBound('federal', cfg.federal.id);
    roles = async (kind) => {
      const client = new pg.Client({ connectionString: testDb(kind).owner });
      await client.connect();
      try {
        const { rows } = await client.query<{ role: string }>(
          'SELECT role FROM principals ORDER BY created_at',
        );
        return rows.map((r) => r.role);
      } finally {
        await client.end();
      }
    };
  });
  after(async () => {
    // Leave the shared test databases empty for the next file.
    await freshBound('county', 'pine');
    await freshBound('federal', cfg.federal.id);
  });

  const urls = (): Record<string, string> => ({
    [`DATABASE_URL_${envSuffix('pine')}`]: testDb('county').app,
    [`DATABASE_URL_${envSuffix(cfg.federal.id)}`]: testDb('federal').app,
  });

  it('every registrar grant is a new principal with its own one-time code', async () => {
    const access = demoAccessGrants(cfg, urls());
    const t0 = Date.now();
    const a = await access.registrar('pine');
    const b = await access.registrar('pine');
    for (const g of [a, b]) {
      assert.ok(UuidSchema.safeParse(g.principalId).success, g.principalId);
      assert.ok(EnrollmentCodeSchema.safeParse(g.code).success);
      const left = g.expiresAt.getTime() - t0;
      assert.ok(left > FIFTEEN_MIN - 60_000 && left <= FIFTEEN_MIN + 60_000, String(left));
    }
    assert.notEqual(a.principalId, b.principalId);
    assert.notEqual(a.code, b.code);
    assert.deepEqual(await roles('county'), ['registrar', 'registrar']);
  });

  it('an admin grant is a new federal admin', async () => {
    const access = demoAccessGrants(cfg, urls());
    const g = await access.admin();
    assert.ok(UuidSchema.safeParse(g.principalId).success);
    assert.ok(EnrollmentCodeSchema.safeParse(g.code).success);
    assert.deepEqual(await roles('federal'), ['admin']);
  });

  it('a county without a database URL is refused; no error names a URL', async () => {
    const access = demoAccessGrants(cfg, urls());
    await assert.rejects(access.registrar('cedar'), /no database for tier cedar/);
    const broken = demoAccessGrants(cfg, {
      [`DATABASE_URL_${envSuffix('pine')}`]: 'postgres://nobody:pw@127.0.0.1:1/nowhere',
    });
    await assert.rejects(access.registrar('cedar'), (e: Error) => !e.message.includes('postgres'));
    await assert.rejects(broken.admin(), /no database for tier/);
  });
});
