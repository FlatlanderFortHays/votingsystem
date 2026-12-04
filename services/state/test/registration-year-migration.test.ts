// 0201_registration_year (Phase 5a) on a database that already holds registrations: every existing
// registration becomes a 2026 registration, the same licence registers again in 2027 (a new
// statewide id) but not twice in one year, and the app must always say which year.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { createPool, pgErrorCode, runMigrations, type Pool } from '@vs/server-core';
import { testDb, underHarness } from '@vs/test-harness/env';
import { STATE_MIGRATION_DIRS } from '../src/migrations.js';

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (e) => {
    assert.equal(pgErrorCode(e), code, (e as Error).message);
    return true;
  });
}

const T0 = '2026-12-01T00:00:00.000Z';

describe(
  'state 0201_registration_year on legacy rows',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    let app: Pool;
    let owner: pg.Client;
    let n = 0;

    const register = (over: Record<string, unknown> = {}): Promise<unknown> => {
      n += 1;
      const row: Record<string, unknown> = {
        statewide_id: `0000-0000-0000-${String(n).padStart(4, '0')}`,
        county_id: 'pine',
        application_id: randomUUID(),
        given_name: 'Avery',
        family_name: 'Ashdown',
        date_of_birth: '1970-01-01',
        address_line1: '1 Maple St',
        city: 'Pine Falls',
        postal_code: '12345',
        licence_number: 'AU01000001',
        ssn4: '1234',
        name_key: 'avery ashdown',
        fp: randomBytes(32),
        status: 'registered',
        created_at: T0,
        updated_at: T0,
        ...over,
      };
      const cols = Object.keys(row);
      return app.query(
        `INSERT INTO registrations (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
        Object.values(row),
      );
    };
    const migrate = async (until?: string): Promise<string[]> => {
      const ownerPool = createPool(testDb('state').owner, 1);
      try {
        return await runMigrations(ownerPool, {
          dirs: STATE_MIGRATION_DIRS,
          ...(until === undefined ? {} : { until }),
        });
      } finally {
        await ownerPool.end();
      }
    };

    before(async () => {
      owner = new pg.Client({ connectionString: testDb('state').owner });
      await owner.connect();
      await owner.query('DROP SCHEMA public CASCADE');
      await owner.query('CREATE SCHEMA public');
      await migrate('0200_registry');
      app = createPool(testDb('state').app, 2);
      await register(); // legacy: AU01000001, statewide id ...0001
      assert.deepEqual(await migrate(), ['0201_registration_year']);
    });
    after(async () => {
      await app?.end();
      await owner?.end();
    });

    it('every existing registration is a 2026 registration', async () => {
      const { rows } = await app.query<{ year: number }>(
        'SELECT registration_year AS year FROM registrations',
      );
      assert.deepEqual(
        rows.map((r) => r.year),
        [2026],
      );
    });

    it('a licence is unique per year: again in 2027 with a new statewide id, not twice', async () => {
      await expectCode(register({ registration_year: 2026 }), '23505');
      await register({ registration_year: 2027 });
      await expectCode(register({ registration_year: 2027 }), '23505');
      const { rows } = await app.query<{ n: number }>(
        "SELECT count(DISTINCT statewide_id)::int AS n FROM registrations WHERE licence_number = 'AU01000001'",
      );
      assert.equal(rows[0]?.n, 2);
    });

    it('an insert without a year is refused (no default)', async () => {
      await expectCode(register({ licence_number: 'AU01000002' }), '23502');
    });
  },
);
