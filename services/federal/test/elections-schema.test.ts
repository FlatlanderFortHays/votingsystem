// 0301_elections (Phase 3 spec 5.3, 16.2): federal's trustee keys and admin audit trail are
// append-only (app role: no UPDATE/DELETE/TRUNCATE grant, 42501; owner: trigger VS001), hold no PII,
// and their foreign keys and CHECKs refuse rows that do not belong to a known election, a known
// admin, a configured-format trustee id or a canonical key. 0303_election_ballot_options (Phase 4a):
// the create request's choice of optional ballot options, one append-only row per election.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { generateTrusteeKey } from '@vs/crypto/ballot';
import { createPool, listMigrations, pgErrorCode, runMigrations, type Pool } from '@vs/server-core';
import { testDb, underHarness } from '@vs/test-harness/env';
import { FEDERAL_MIGRATION_DIRS } from '../src/migrations.js';

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (e) => {
    assert.equal(pgErrorCode(e), code, (e as Error).message);
    return true;
  });
}

const E = 'phase3-schema';
const T0 = '2026-12-01T00:00:00.000Z';
const PII_WORDS = ['name', 'birth', 'dob', 'address', 'city', 'postal', 'licence', 'ssn'];

describe('federal schema (0301)', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let app: Pool;
  let owner: pg.Client;
  const adminId = randomUUID();

  const trusteeKey = (trusteeId: string, json: unknown, publicKey: string, electionId = E) =>
    app.query(
      `INSERT INTO election_trustee_keys (election_id, trustee_id, public_key, trustee_key, uploaded_at)
       VALUES ($1, $2, $3, $4::jsonb, $5)`,
      [electionId, trusteeId, publicKey, JSON.stringify(json), T0],
    );
  const action = (name: string, principalId = adminId, electionId = E) =>
    app.query(
      `INSERT INTO election_admin_actions (election_id, action, principal_id, detail, created_at)
       VALUES ($1, $2, $3, '{}'::jsonb, $4)`,
      [electionId, name, principalId, T0],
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
    await app.query(
      "INSERT INTO election_state (election_id, state, updated_at) VALUES ($1, 'KEY_CEREMONY', $2)",
      [E, T0],
    );
    await app.query(
      'INSERT INTO principals (id, role, county_id, user_handle, label) VALUES ($1, $2, $3, $4, $5)',
      [adminId, 'admin', 'federal', randomBytes(32), 'federal-admin-test'],
    );
  });
  after(async () => {
    await app?.end();
    await owner?.end();
  });

  it('no column of the 0301 tables can hold PII', async () => {
    const { rows } = await owner.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name IN ('election_trustee_keys', 'election_admin_actions')`,
    );
    assert.equal(rows.length, 11, 'both tables exist');
    for (const r of rows) {
      for (const word of PII_WORDS) {
        assert.ok(!r.column_name.includes(word), `${r.table_name}.${r.column_name} (${word})`);
      }
    }
  });

  it('app role: SELECT and INSERT work', async () => {
    const k = generateTrusteeKey(E, 'federal').json;
    await trusteeKey('federal', k, k.publicKey);
    await action('create');
    await action('trustee_key');
    const { rows } = await app.query<{ n: number }>(
      'SELECT (SELECT count(*) FROM election_trustee_keys)::int + (SELECT count(*) FROM election_admin_actions)::int AS n',
    );
    assert.equal(rows[0]?.n, 3);
  });

  it('app role: no UPDATE, DELETE or TRUNCATE (42501)', async () => {
    for (const sql of [
      'UPDATE election_trustee_keys SET public_key = public_key',
      'DELETE FROM election_trustee_keys',
      'TRUNCATE election_trustee_keys',
      "UPDATE election_admin_actions SET action = 'open'",
      'DELETE FROM election_admin_actions',
      'TRUNCATE election_admin_actions',
    ]) {
      await expectCode(app.query(sql), '42501');
    }
  });

  it('owner role: both tables are append-only (VS001)', async () => {
    for (const sql of [
      'UPDATE election_trustee_keys SET public_key = public_key',
      'DELETE FROM election_trustee_keys',
      'TRUNCATE election_trustee_keys',
      "UPDATE election_admin_actions SET action = 'open'",
      'DELETE FROM election_admin_actions',
      'TRUNCATE election_admin_actions',
    ]) {
      await expectCode(owner.query(sql), 'VS001');
    }
  });

  it('foreign keys: a known election and a known principal', async () => {
    const k = generateTrusteeKey('nope', 'aurora').json;
    await expectCode(trusteeKey('aurora', k, k.publicKey, 'nope'), '23503');
    await expectCode(action('create', adminId, 'nope'), '23503');
    await expectCode(action('create', randomUUID()), '23503');
  });

  it('CHECKs and keys', async () => {
    const k = generateTrusteeKey(E, 'aurora').json;
    // trustee id format, canonical key encoding, jsonb consistent with the columns
    await expectCode(trusteeKey('Aurora', { ...k, trusteeId: 'Aurora' }, k.publicKey), '23514');
    await expectCode(trusteeKey('aurora', { ...k, publicKey: 'x' }, 'x'), '23514');
    await expectCode(trusteeKey('aurora', { ...k, trusteeId: 'pine' }, k.publicKey), '23514');
    const other = generateTrusteeKey(E, 'pine').json;
    await expectCode(trusteeKey('aurora', k, other.publicKey), '23514');
    // one key per trustee; one trustee per key
    await trusteeKey('aurora', k, k.publicKey);
    const k2 = generateTrusteeKey(E, 'aurora').json;
    await expectCode(trusteeKey('aurora', k2, k2.publicKey), '23505');
    await expectCode(trusteeKey('pine', { ...k, trusteeId: 'pine' }, k.publicKey), '23505');
    // only the six lifecycle actions
    await expectCode(action('delete_everything'), '23514');
    for (const a of ['start_ceremony', 'finalize', 'open', 'close']) await action(a);
  });

  // ---- 0303_election_ballot_options ----

  const ballotOptions = (json: string, electionId = E) =>
    app.query(
      `INSERT INTO election_ballot_options (election_id, include_optional, created_at)
       VALUES ($1, $2::jsonb, $3)`,
      [electionId, json, T0],
    );

  it('the federal migrations are 0300-0303, in order', async () => {
    const files = await listMigrations(FEDERAL_MIGRATION_DIRS);
    assert.deepEqual(
      files.filter((f) => f.number >= 300).map((f) => f.version),
      ['0300_fingerprints', '0301_elections', '0302_admin_roles', '0303_election_ballot_options'],
    );
  });

  it('0303: no column can hold PII', async () => {
    const { rows } = await owner.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'election_ballot_options'`,
    );
    assert.deepEqual(rows.map((r) => r.column_name).sort(), [
      'created_at',
      'election_id',
      'include_optional',
    ]);
  });

  it('0303 app role: INSERT and SELECT work; no UPDATE, DELETE or TRUNCATE (42501)', async () => {
    await ballotOptions(JSON.stringify([{ contestId: 'president', optionId: 'vale' }]));
    const { rows } = await app.query<{ include_optional: unknown }>(
      'SELECT include_optional FROM election_ballot_options WHERE election_id = $1',
      [E],
    );
    assert.deepEqual(rows[0]?.include_optional, [{ contestId: 'president', optionId: 'vale' }]);
    for (const sql of [
      "UPDATE election_ballot_options SET include_optional = '[]'::jsonb",
      'DELETE FROM election_ballot_options',
      'TRUNCATE election_ballot_options',
    ]) {
      await expectCode(app.query(sql), '42501');
    }
  });

  it('0303 owner role: append-only (VS001)', async () => {
    for (const sql of [
      "UPDATE election_ballot_options SET include_optional = '[]'::jsonb",
      'DELETE FROM election_ballot_options',
      'TRUNCATE election_ballot_options',
    ]) {
      await expectCode(owner.query(sql), 'VS001');
    }
  });

  it('0303: one row per known election, holding a JSON array', async () => {
    await expectCode(ballotOptions('[]'), '23505'); // E already has its row
    await expectCode(ballotOptions('[]', 'nope'), '23503');
    await app.query(
      "INSERT INTO election_state (election_id, state, updated_at) VALUES ('phase4-options', 'DRAFT', $1)",
      [T0],
    );
    for (const notArray of ['{}', '"president/vale"', 'null', '1']) {
      await expectCode(ballotOptions(notArray, 'phase4-options'), '23514');
    }
    await ballotOptions('[]', 'phase4-options');
  });
});
