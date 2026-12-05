// 0104_registration_year (Phase 5a) on a database that already holds applications: every existing
// application becomes a 2026 application, the account keeps its principal, the next year's
// application of the same account is allowed and a second one in the same year refused, and the
// app must always say which year (no default).
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { createPool, pgErrorCode, runMigrations, type Pool } from '@vs/server-core';
import { testDb, underHarness } from '@vs/test-harness/env';
import { COUNTY_MIGRATION_DIRS } from '../src/migrations.js';

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (e) => {
    assert.equal(pgErrorCode(e), code, (e as Error).message);
    return true;
  });
}

const T0 = '2026-12-01T00:00:00.000Z';
const T1 = '2026-12-01T00:15:00.000Z';
const SWID = '0123-4567-89AB-CDEF';

describe(
  'county 0104_registration_year on legacy rows',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    let app: Pool;
    let owner: pg.Client;
    const voter = randomUUID();
    const legacyId = randomUUID();

    const insert = (over: Record<string, unknown>): Promise<unknown> => {
      const row: Record<string, unknown> = {
        id: randomUUID(),
        county_id: 'pine',
        given_name: 'Avery',
        family_name: 'Ashdown',
        date_of_birth: '1970-01-01',
        address_line1: '1 Maple St',
        city: 'Pine Falls',
        postal_code: '12345',
        licence_number: 'AU01000001',
        ssn4: '1234',
        status_token_hash: randomBytes(32),
        submitted_at: T0,
        updated_at: T0,
        ...over,
      };
      const cols = Object.keys(row);
      return app.query(
        `INSERT INTO applications (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
        Object.values(row),
      );
    };
    const migrate = async (until?: string): Promise<string[]> => {
      const ownerPool = createPool(testDb('county').owner, 1);
      try {
        return await runMigrations(ownerPool, {
          dirs: COUNTY_MIGRATION_DIRS,
          ...(until === undefined ? {} : { until }),
        });
      } finally {
        await ownerPool.end();
      }
    };

    before(async () => {
      owner = new pg.Client({ connectionString: testDb('county').owner });
      await owner.connect();
      await owner.query('DROP SCHEMA public CASCADE');
      await owner.query('CREATE SCHEMA public');
      const done = await migrate('0103_close_coarsen');
      assert.ok(!done.includes('0104_registration_year'));
      app = createPool(testDb('county').app, 2);
      // Legacy rows: a registered voter with an account, and a rejected application.
      await app.query(
        'INSERT INTO principals (id, role, county_id, user_handle, label) VALUES ($1, $2, $3, $4, $5)',
        [voter, 'voter', 'pine', randomBytes(32), 'pine-voter-legacy'],
      );
      await insert({
        id: legacyId,
        status: 'registered',
        decided_at: T1,
        statewide_id: SWID,
        principal_id: voter,
      });
      await insert({
        licence_number: 'AU01000002',
        status: 'rejected',
        reason: 'dmv_no_match',
        decided_at: T1,
      });
      // Up to 0104 only (later migrations, e.g. 0105_passphrase, are not this test's subject).
      assert.deepEqual(await migrate('0104_registration_year'), ['0104_registration_year']);
    });
    after(async () => {
      await app?.end();
      await owner?.end();
    });

    it('every existing application is a 2026 application; the account is kept', async () => {
      const { rows } = await app.query<{ year: number; principal_id: string | null; id: string }>(
        'SELECT id, registration_year AS year, principal_id FROM applications ORDER BY licence_number',
      );
      assert.deepEqual(
        rows.map((r) => r.year),
        [2026, 2026],
      );
      assert.equal(rows[0]?.id, legacyId);
      assert.equal(rows[0]?.principal_id, voter);
    });

    it('the same account renews in 2027, but holds one application per year', async () => {
      const renewal = {
        status: 'registered',
        decided_at: T1,
        statewide_id: SWID,
        principal_id: voter,
      };
      await insert({ ...renewal, registration_year: 2027 });
      await expectCode(insert({ ...renewal, registration_year: 2026 }), '23505');
      await expectCode(insert({ ...renewal, registration_year: 2027 }), '23505');
    });

    it('an insert without a year is refused (no default)', async () => {
      await expectCode(insert({ licence_number: 'AU01000003' }), '23502');
      await insert({ licence_number: 'AU01000003', registration_year: 2027 });
    });
  },
);
