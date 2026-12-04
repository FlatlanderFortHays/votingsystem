// 0300_fingerprints: federal holds no PII, only keyed fingerprints and append-only flags.
// 0304 (Phase 5a): every fingerprint has its registration year; matching is per year.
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
const T1 = '2026-12-01T00:15:00.000Z';
const PII_WORDS = ['name', 'birth', 'dob', 'address', 'city', 'postal', 'licence', 'ssn'];

describe('federal schema (0300)', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let app: Pool;
  let owner: pg.Client;

  const fingerprint = (
    stateId: string,
    statewideId: string,
    fp: Uint8Array = randomBytes(32),
    year: number | null = 2026,
  ) =>
    app.query(
      `INSERT INTO fingerprints (state_id, statewide_id, fp, created_at, updated_at, registration_year)
       VALUES ($1, $2, $3, $4, $4, $5)`,
      [stateId, statewideId, fp, T0, year],
    );
  const flag = (stateId: string, statewideId: string, matched: string) =>
    app.query(
      `INSERT INTO fingerprint_flags (state_id, statewide_id, matched_state_id, created_at)
       VALUES ($1, $2, $3, $4)`,
      [stateId, statewideId, matched, T0],
    );

  before(async () => {
    owner = new pg.Client({ connectionString: testDb('federal').owner });
    await owner.connect();
    await owner.query('DROP SCHEMA public CASCADE');
    await owner.query('CREATE SCHEMA public');
    const ownerPool = createPool(testDb('federal').owner, 1);
    try {
      await runMigrations(ownerPool, { dirs: FEDERAL_MIGRATION_DIRS });
    } finally {
      await ownerPool.end();
    }
    app = createPool(testDb('federal').app, 2);
  });
  after(async () => {
    await app?.end();
    await owner?.end();
  });

  it('no column of the federal tables can hold PII', async () => {
    const { rows } = await owner.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name IN ('fingerprints', 'fingerprint_flags', 'states_key_check')`,
    );
    assert.ok(rows.length >= 14, 'all three tables exist');
    for (const r of rows) {
      for (const word of PII_WORDS) {
        assert.ok(
          !r.column_name.includes(word),
          `${r.table_name}.${r.column_name} looks like PII (${word})`,
        );
      }
    }
  });

  it('app role: granted statements work', async () => {
    const fp = randomBytes(32);
    await fingerprint('aurora', '0000-0000-0000-0001', fp);
    await fingerprint('borealis', '0000-0000-0000-0002', fp);
    await app.query("UPDATE fingerprints SET status = 'duplicate', updated_at = $1 WHERE fp = $2", [
      T1,
      fp,
    ]);
    await flag('aurora', '0000-0000-0000-0001', 'borealis');
    await flag('borealis', '0000-0000-0000-0002', 'aurora');
    const { rows } = await app.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM fingerprints WHERE status = 'duplicate'",
    );
    assert.equal(rows[0]?.n, 2);
  });

  it('app role: fp and ids cannot be rewritten; nothing can be deleted', async () => {
    for (const sql of [
      'UPDATE fingerprints SET fp = fp',
      "UPDATE fingerprints SET state_id = 'x'",
      'UPDATE fingerprints SET statewide_id = statewide_id',
      'UPDATE fingerprints SET registration_year = 2027',
      "UPDATE fingerprint_flags SET matched_state_id = 'x'",
      'DELETE FROM fingerprints',
      'DELETE FROM fingerprint_flags',
      'TRUNCATE fingerprints',
      'TRUNCATE fingerprint_flags',
      'UPDATE states_key_check SET key_check = key_check',
      'DELETE FROM states_key_check',
    ]) {
      await expectCode(app.query(sql), '42501');
    }
  });

  it('owner role: fingerprint_flags is append-only (VS001)', async () => {
    await expectCode(owner.query("UPDATE fingerprint_flags SET matched_state_id = 'x'"), 'VS001');
    await expectCode(owner.query('DELETE FROM fingerprint_flags'), 'VS001');
    await expectCode(owner.query('TRUNCATE fingerprint_flags CASCADE'), 'VS001');
  });

  it('CHECKs, keys and uniqueness', async () => {
    await expectCode(fingerprint('aurora', '0000-0000-0000-0003', randomBytes(16)), '23514');
    await expectCode(fingerprint('Aurora', '0000-0000-0000-0003'), '23514');
    await expectCode(fingerprint('aurora', 'not-an-id'), '23514');
    await expectCode(
      app.query(
        `INSERT INTO fingerprints (state_id, statewide_id, fp, status, created_at, updated_at,
           registration_year) VALUES ('aurora', '0000-0000-0000-0004', $1, 'maybe', $2, $2, 2026)`,
        [randomBytes(32), T0],
      ),
      '23514',
    );
    await expectCode(fingerprint('aurora', '0000-0000-0000-0001'), '23505');
    // 0304: the year is required and bounded; the same fp in another year is another row.
    await expectCode(fingerprint('aurora', '0000-0000-0000-0005', randomBytes(32), null), '23502');
    await expectCode(fingerprint('aurora', '0000-0000-0000-0005', randomBytes(32), 1999), '23514');
    const fp = randomBytes(32);
    await fingerprint('aurora', '0000-0000-0000-0006', fp, 2026);
    await fingerprint('aurora', '0000-0000-0000-0007', fp, 2027);
    const idx = await owner.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE indexname = 'fingerprints_by_year_fp'",
    );
    assert.match(idx.rows[0]?.indexdef ?? '', /\(registration_year, fp\)/);
    await expectCode(flag('aurora', '0000-0000-0000-0009', 'borealis'), '23503');
    await expectCode(flag('aurora', '0000-0000-0000-0001', 'borealis'), '23505');
    // One pinned K_states key check, 32 bytes.
    const pin = (bytes: Buffer) =>
      app.query(
        'INSERT INTO states_key_check (key_check, pinned_by_state_id, created_at) VALUES ($1, $2, $3)',
        [bytes, 'aurora', T0],
      );
    await expectCode(pin(randomBytes(16)), '23514');
    await pin(randomBytes(32));
    await expectCode(pin(randomBytes(32)), '23505');
  });
});
