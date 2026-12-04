// 0304_registration_year_and_labels (Phase 5a) on a database that already holds fingerprints: every
// existing fingerprint becomes a 2026 fingerprint, and the app must always say which year.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { createPool, pgErrorCode, runMigrations, type Pool } from '@vs/server-core';
import { testDb, underHarness } from '@vs/test-harness/env';
import { FEDERAL_MIGRATION_DIRS } from '../src/migrations.js';

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (e) => {
    assert.equal(pgErrorCode(e), code, (e as Error).message);
    return true;
  });
}

const T0 = '2026-12-01T00:00:00.000Z';

describe(
  'federal 0304_registration_year_and_labels on legacy rows',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    let app: Pool;
    let owner: pg.Client;
    const fp = randomBytes(32);

    const migrate = async (until?: string): Promise<string[]> => {
      const ownerPool = createPool(testDb('federal').owner, 1);
      try {
        return await runMigrations(ownerPool, {
          dirs: FEDERAL_MIGRATION_DIRS,
          ...(until === undefined ? {} : { until }),
        });
      } finally {
        await ownerPool.end();
      }
    };

    before(async () => {
      owner = new pg.Client({ connectionString: testDb('federal').owner });
      await owner.connect();
      await owner.query('DROP SCHEMA public CASCADE');
      await owner.query('CREATE SCHEMA public');
      await migrate('0303_election_ballot_options');
      app = createPool(testDb('federal').app, 2);
      await app.query(
        `INSERT INTO fingerprints (state_id, statewide_id, fp, created_at, updated_at)
         VALUES ('aurora', '0000-0000-0000-0001', $1, $2, $2)`,
        [fp, T0],
      );
      // Exactly 0304 on the legacy rows (later migrations, e.g. Phase 5b's 0305, are not its test).
      assert.deepEqual(await migrate('0304_registration_year_and_labels'), [
        '0304_registration_year_and_labels',
      ]);
    });
    after(async () => {
      await app?.end();
      await owner?.end();
    });

    it('every existing fingerprint is a 2026 fingerprint', async () => {
      const { rows } = await app.query<{ year: number }>(
        'SELECT registration_year AS year FROM fingerprints',
      );
      assert.deepEqual(
        rows.map((r) => r.year),
        [2026],
      );
    });

    it('the year is required; the same fp in another year is another row', async () => {
      await expectCode(
        app.query(
          `INSERT INTO fingerprints (state_id, statewide_id, fp, created_at, updated_at)
           VALUES ('borealis', '0000-0000-0000-0002', $1, $2, $2)`,
          [fp, T0],
        ),
        '23502',
      );
      await app.query(
        `INSERT INTO fingerprints (state_id, statewide_id, fp, created_at, updated_at, registration_year)
         VALUES ('aurora', '0000-0000-0000-0003', $1, $2, $2, 2027)`,
        [fp, T0],
      );
      const { rows } = await app.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM fingerprints WHERE registration_year = 2027 AND fp = $1',
        [fp],
      );
      assert.equal(rows[0]?.n, 1);
    });
  },
);
