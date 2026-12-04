// 0200_registry: the DMV is read-only for the app role, registrations keep their PII fixed, and
// registry_events is append-only. 0201_registration_year (Phase 5a): a licence number is unique per
// year, not forever; the app role can never change a registration's year.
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
const T1 = '2026-12-01T00:15:00.000Z';

describe('state schema (0200)', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let app: Pool;
  let owner: pg.Client;
  let n = 0;

  const swid = (): string => {
    n += 1;
    return `0000-0000-0000-${String(n).padStart(4, '0')}`;
  };
  const register = async (over: Record<string, unknown> = {}): Promise<string> => {
    const statewideId = swid();
    const row: Record<string, unknown> = {
      statewide_id: statewideId,
      county_id: 'pine',
      application_id: randomUUID(),
      given_name: 'Avery',
      family_name: 'Ashdown',
      date_of_birth: '1970-01-01',
      address_line1: '1 Maple St',
      city: 'Pine Falls',
      postal_code: '12345',
      licence_number: `AU01${String(n).padStart(6, '0')}`,
      ssn4: '1234',
      name_key: 'avery ashdown',
      fp: randomBytes(32),
      status: 'pending_federal',
      created_at: T0,
      updated_at: T0,
      registration_year: 2026,
      ...over,
    };
    const cols = Object.keys(row);
    await app.query(
      `INSERT INTO registrations (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
      Object.values(row),
    );
    return row.statewide_id as string;
  };
  const event = (statewideId: string, status: string, reason: string | null) =>
    app.query(
      `INSERT INTO registry_events (county_id, application_id, statewide_id, status, review_reason, created_at)
       VALUES ('pine', $1, $2, $3, $4, $5)`,
      [randomUUID(), statewideId, status, reason, T0],
    );

  before(async () => {
    owner = new pg.Client({ connectionString: testDb('state').owner });
    await owner.connect();
    await owner.query('DROP SCHEMA public CASCADE');
    await owner.query('CREATE SCHEMA public');
    const ownerPool = createPool(testDb('state').owner, 1);
    try {
      await runMigrations(ownerPool, { dirs: STATE_MIGRATION_DIRS });
    } finally {
      await ownerPool.end();
    }
    app = createPool(testDb('state').app, 2);
  });
  after(async () => {
    await app?.end();
    await owner?.end();
  });

  it('dmv_records: the owner seeds, the app role only reads', async () => {
    await owner.query(
      `INSERT INTO dmv_records (licence_number, county_id, given_name, family_name, date_of_birth,
         address_line1, city, postal_code, ssn4)
       VALUES ('AU01000000', 'pine', 'Avery', 'Ashdown', '1970-01-01', '1 Maple St', 'Pine Falls', '12345', '1234')`,
    );
    const { rows } = await app.query<{ dob: string }>(
      "SELECT date_of_birth::text AS dob FROM dmv_records WHERE licence_number = 'AU01000000'",
    );
    assert.equal(rows[0]?.dob, '1970-01-01');
    await expectCode(
      app.query(
        `INSERT INTO dmv_records (licence_number, county_id, given_name, family_name, date_of_birth,
           address_line1, city, postal_code, ssn4)
         VALUES ('AU01000001', 'pine', 'A', 'B', '1970-01-01', '1 Maple St', 'Pine Falls', '12345', '1234')`,
      ),
      '42501',
    );
    await expectCode(app.query("UPDATE dmv_records SET given_name = 'X'"), '42501');
    await expectCode(app.query('DELETE FROM dmv_records'), '42501');
    await expectCode(
      owner.query(
        `INSERT INTO dmv_records (licence_number, county_id, given_name, family_name, date_of_birth,
           address_line1, city, postal_code, ssn4)
         VALUES ('bad', 'pine', 'A', 'B', '1970-01-01', '1 Maple St', 'Pine Falls', '12345', '1234')`,
      ),
      '23514',
    );
  });

  it('app role: registrations and events use only granted statements', async () => {
    const id = await register();
    await event(id, 'pending_federal', null);
    await app.query(
      "UPDATE registrations SET status = 'pending_review', review_reason = 'cross_state_match', updated_at = $2 WHERE statewide_id = $1",
      [id, T1],
    );
    await event(id, 'pending_review', 'cross_state_match');
    await app.query("INSERT INTO sync_cursors (peer_tier_id, cursor) VALUES ('federal', 0)");
    await app.query("UPDATE sync_cursors SET cursor = 3 WHERE peer_tier_id = 'federal'");
  });

  it('app role: PII, fingerprint and ids cannot be rewritten; nothing can be deleted', async () => {
    await register();
    for (const sql of [
      "UPDATE registrations SET licence_number = 'AU01999999'",
      "UPDATE registrations SET given_name = 'X'",
      'UPDATE registrations SET fp = fp',
      'UPDATE registrations SET name_key = name_key',
      "UPDATE registrations SET county_id = 'cedar'",
      'UPDATE registrations SET registration_year = 2027',
      'UPDATE registrations SET statewide_id = statewide_id',
      "UPDATE registry_events SET status = 'registered'",
      'DELETE FROM registrations',
      'DELETE FROM registry_events',
      'DELETE FROM sync_cursors',
      'TRUNCATE registry_events',
    ]) {
      await expectCode(app.query(sql), '42501');
    }
  });

  it('owner role: registry_events is append-only (VS001)', async () => {
    const id = await register();
    await event(id, 'pending_federal', null);
    await expectCode(owner.query("UPDATE registry_events SET status = 'registered'"), 'VS001');
    await expectCode(owner.query('DELETE FROM registry_events'), 'VS001');
    await expectCode(owner.query('TRUNCATE registry_events'), 'VS001');
  });

  it('CHECKs and uniqueness', async () => {
    await expectCode(register({ status: 'pending_review' }), '23514');
    await expectCode(
      register({ status: 'registered', review_reason: 'same_name_and_dob' }),
      '23514',
    );
    await expectCode(register({ status: 'rejected' }), '23514');
    await expectCode(register({ fp: randomBytes(31) }), '23514');
    await expectCode(register({ statewide_id: 'nope' }), '23514');
    const id = await register();
    await expectCode(event(id, 'pending_review', null), '23514');
    await expectCode(event(id, 'registered', 'cross_state_match'), '23514');
    await expectCode(event('ZZZZ-ZZZZ-ZZZZ-ZZZZ', 'registered', null), '23503');
    const appId = randomUUID();
    await register({ application_id: appId, licence_number: 'AU02000001' });
    await expectCode(register({ application_id: appId, licence_number: 'AU02000002' }), '23505');
    await register({ licence_number: 'AU02000003' });
    await expectCode(register({ licence_number: 'AU02000003' }), '23505');
    // 0201: unique per year; the next year the same licence registers again (a new statewide id).
    await register({ licence_number: 'AU02000003', registration_year: 2027 });
    await expectCode(register({ licence_number: 'AU02000003', registration_year: 2027 }), '23505');
    await expectCode(register({ registration_year: null }), '23502');
    await expectCode(register({ registration_year: 1999 }), '23514');
    const { rows } = await owner.query<{ column_default: string | null }>(
      `SELECT column_default FROM information_schema.columns
       WHERE table_name = 'registrations' AND column_name = 'registration_year'`,
    );
    assert.deepEqual(rows, [{ column_default: null }]);
    const idx = await owner.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE indexname = 'registrations_by_name_dob'",
    );
    assert.match(idx.rows[0]?.indexdef ?? '', /\(registration_year, name_key, date_of_birth\)/);
  });
});
