// 0100_registration: grants, constraints and the append-only audit trail (THREAT_MODEL R-1).
// 0104_registration_year (Phase 5a): registration is per year; one account holds at most one
// application per year; the app role can never change an application's year.
// 0105_passphrase: an application's passphrase key (set at insert only, one per application) and
// the county's own `enrollment_code_cancelled` event.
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

describe('county schema (0100)', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let app: Pool;
  let owner: pg.Client;

  const apply = async (over: Record<string, unknown> = {}): Promise<string> => {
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
      registration_year: 2026,
      ...over,
    };
    const cols = Object.keys(row);
    await app.query(
      `INSERT INTO applications (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
      Object.values(row),
    );
    return row.id as string;
  };
  const principal = async (role: string): Promise<string> => {
    const id = randomUUID();
    await app.query(
      'INSERT INTO principals (id, role, county_id, user_handle, label) VALUES ($1, $2, $3, $4, $5)',
      [id, role, 'pine', randomBytes(32), `pine-${role}-x`],
    );
    return id;
  };
  const event = (applicationId: string, actor: string, registrarId: string | null) =>
    app.query(
      `INSERT INTO application_events (application_id, status, reason, actor, registrar_id, created_at)
       VALUES ($1, 'submitted', NULL, $2, $3, $4)`,
      [applicationId, actor, registrarId, T0],
    );

  before(async () => {
    owner = new pg.Client({ connectionString: testDb('county').owner });
    await owner.connect();
    await owner.query('DROP SCHEMA public CASCADE');
    await owner.query('CREATE SCHEMA public');
    const ownerPool = createPool(testDb('county').owner, 1);
    try {
      await runMigrations(ownerPool, { dirs: COUNTY_MIGRATION_DIRS });
    } finally {
      await ownerPool.end();
    }
    app = createPool(testDb('county').app, 2);
  });
  after(async () => {
    await app?.end();
    await owner?.end();
  });

  it('app role: the registration lifecycle uses only granted statements', async () => {
    const registrar = await principal('registrar');
    const voter = await principal('voter');
    const id = await apply();
    await event(id, 'applicant', null);
    await app.query(
      "UPDATE applications SET status = 'approved', updated_at = $2, decided_at = $2, decided_by = $3 WHERE id = $1",
      [id, T1, registrar],
    );
    await event(id, 'registrar', registrar);
    await app.query(
      "UPDATE applications SET status = 'registered', statewide_id = $2, principal_id = $3, updated_at = $4 WHERE id = $1",
      [id, SWID, voter, T1],
    );
    await app.query(
      "UPDATE applications SET status = 'pending_review', reason = 'cross_state_match' WHERE id = $1",
      [id],
    );
    const { rows } = await app.query<{ dob: string }>(
      'SELECT date_of_birth::text AS dob FROM applications WHERE id = $1',
      [id],
    );
    assert.equal(rows[0]?.dob, '1970-01-01');
    await app.query("INSERT INTO sync_cursors (peer_tier_id, cursor) VALUES ('aurora', 0)");
    await app.query(
      "UPDATE sync_cursors SET cursor = 7, updated_at = $1 WHERE peer_tier_id = 'aurora'",
      [T1],
    );
  });

  it('app role: PII and audit columns cannot be rewritten; nothing can be deleted', async () => {
    await apply({ licence_number: 'AU01000002', status_token_hash: randomBytes(32) });
    for (const sql of [
      "UPDATE applications SET given_name = 'X'",
      "UPDATE applications SET date_of_birth = '1971-01-01'",
      "UPDATE applications SET licence_number = 'AU01000003'",
      "UPDATE applications SET ssn4 = '0000'",
      'UPDATE applications SET status_token_hash = status_token_hash',
      'UPDATE applications SET submitted_at = submitted_at',
      "UPDATE applications SET county_id = 'cedar'",
      'UPDATE applications SET registration_year = 2027',
      "UPDATE application_events SET actor = 'state'",
      'DELETE FROM applications',
      'DELETE FROM application_events',
      'DELETE FROM sync_cursors',
      'TRUNCATE applications',
      'TRUNCATE application_events',
    ]) {
      await expectCode(app.query(sql), '42501');
    }
  });

  it('owner role: application_events is append-only (VS001)', async () => {
    const id = await apply({ licence_number: 'AU01000004', status_token_hash: randomBytes(32) });
    await event(id, 'applicant', null);
    await expectCode(owner.query("UPDATE application_events SET actor = 'state'"), 'VS001');
    await expectCode(owner.query('DELETE FROM application_events'), 'VS001');
    await expectCode(owner.query('TRUNCATE application_events'), 'VS001');
  });

  it('CHECKs reject an inconsistent status / reason / statewide id / principal', async () => {
    const voter = await principal('voter');
    const fresh = () => ({ status_token_hash: randomBytes(32) });
    // reason only with rejected / pending_review, and from the right set
    await expectCode(apply({ ...fresh(), reason: 'other' }), '23514');
    await expectCode(
      apply({ ...fresh(), status: 'rejected', reason: null, decided_at: T1 }),
      '23514',
    );
    await expectCode(
      apply({ ...fresh(), status: 'rejected', reason: 'cross_state_match', decided_at: T1 }),
      '23514',
    );
    await expectCode(
      apply({
        ...fresh(),
        status: 'pending_review',
        reason: 'dmv_no_match',
        statewide_id: SWID,
        decided_at: T1,
      }),
      '23514',
    );
    // statewide id required from pending_federal on
    await expectCode(apply({ ...fresh(), status: 'registered', decided_at: T1 }), '23514');
    // principal only once registered / pending_review
    await expectCode(
      apply({ ...fresh(), status: 'approved', decided_at: T1, principal_id: voter }),
      '23514',
    );
    // decided_at iff not submitted
    await expectCode(apply({ ...fresh(), decided_at: T1 }), '23514');
    await expectCode(apply({ ...fresh(), status: 'approved' }), '23514');
    // field formats
    await expectCode(apply({ ...fresh(), postal_code: '1234' }), '23514');
    await expectCode(apply({ ...fresh(), licence_number: 'au01000001' }), '23514');
    await expectCode(apply({ ...fresh(), ssn4: '12345' }), '23514');
    await expectCode(apply({ ...fresh(), status_token_hash: randomBytes(16) }), '23514');
    await expectCode(
      apply({ ...fresh(), status: 'registered', decided_at: T1, statewide_id: 'nope' }),
      '23514',
    );
    // events: a registrar action names the registrar, nothing else does
    const id = await apply({ licence_number: 'AU01000009', status_token_hash: randomBytes(32) });
    await expectCode(event(id, 'registrar', null), '23514');
    await expectCode(event(id, 'state', voter), '23514');
    await expectCode(event(id, 'robot', null), '23514');
    // credential actions (R-1): only a registrar, named, with no reason
    const action = (name: string, actor: string, registrarId: string | null, reason = null) =>
      app.query(
        `INSERT INTO application_events (application_id, action, status, reason, actor,
           registrar_id, created_at)
         VALUES ($1, $2, 'registered', $3, $4, $5, $6)`,
        [id, name, reason, actor, registrarId, T0],
      );
    const registrar = await principal('registrar');
    await action('enrollment_code_issued', 'registrar', registrar);
    await action('passkey_recovery', 'registrar', registrar);
    await expectCode(action('passkey_recovery', 'state', null), '23514');
    await expectCode(action('enrollment_code_issued', 'registrar', null), '23514');
    await expectCode(action('password_reset', 'registrar', registrar), '23514');
    await expectCode(
      app.query("INSERT INTO sync_cursors (peer_tier_id, cursor) VALUES ('x', -1)"),
      '23514',
    );
  });

  it('0102: roster_pushes acknowledges each receiver once; alias_links needs an OPEN election', async () => {
    // A board entry and an election for the foreign keys (the trigger checks no body).
    await app.query(
      "INSERT INTO election_state (election_id, state) VALUES ('schema-vote', 'DRAFT')",
    );
    await owner.query(
      `INSERT INTO board_entries (seq, prev_hash, entry_type, body, entry_hash, sig)
       VALUES (1, $1, 'roster_entry', '{}', $2, $3)`,
      [Buffer.alloc(32), randomBytes(32), Buffer.alloc(64)],
    );
    await app.query(
      "INSERT INTO roster_pushes (county_board_seq, election_id, created_at) VALUES (1, 'schema-vote', $1)",
      [T0],
    );
    await app.query('UPDATE roster_pushes SET state_acked_at = $1 WHERE county_board_seq = 1', [
      T1,
    ]);
    await expectCode(
      app.query('UPDATE roster_pushes SET state_acked_at = $1 WHERE county_board_seq = 1', [T0]),
      'VS001',
    );
    await expectCode(app.query('UPDATE roster_pushes SET created_at = $1', [T1]), '42501');
    await expectCode(owner.query('UPDATE roster_pushes SET created_at = $1', [T1]), 'VS001');
    await app.query('UPDATE roster_pushes SET federal_acked_at = $1 WHERE county_board_seq = 1', [
      T1,
    ]);
    await expectCode(app.query('DELETE FROM roster_pushes'), '42501');
    await expectCode(owner.query('DELETE FROM roster_pushes'), 'VS001');
    await expectCode(owner.query('TRUNCATE roster_pushes'), 'VS001');
    // No alias is issued unless the election is OPEN here (VS005), for the owner role too.
    const voter = await principal('voter');
    for (const q of [app, owner]) {
      await expectCode(
        q.query(
          "INSERT INTO alias_links (election_id, alias, principal_id) VALUES ('schema-vote', $1, $2)",
          ['AAAAAAAAAAAAAAAAAAAAAA', voter],
        ),
        'VS005',
      );
    }
  });

  it('one application per principal and year (0104)', async () => {
    const voter = await principal('voter');
    const row = (n: string, year: number) => ({
      status: 'registered',
      decided_at: T1,
      statewide_id: SWID,
      principal_id: voter,
      licence_number: `AU0100${n}`,
      status_token_hash: randomBytes(32),
      registration_year: year,
    });
    await apply(row('0100', 2026));
    await expectCode(apply(row('0101', 2026)), '23505');
    await apply(row('0102', 2027)); // a renewal: the same account, the next year
    await expectCode(apply(row('0103', 2027)), '23505');
  });

  it('0104: the year is required and bounded; the new reason registration_year_passed', async () => {
    const fresh = () => ({ status_token_hash: randomBytes(32) });
    await expectCode(apply({ ...fresh(), registration_year: null }), '23502');
    await expectCode(apply({ ...fresh(), registration_year: 1999 }), '23514');
    await expectCode(apply({ ...fresh(), registration_year: 2101 }), '23514');
    await apply({
      ...fresh(),
      status: 'rejected',
      reason: 'registration_year_passed',
      decided_at: T1,
      registration_year: 2026,
    });
    await expectCode(
      apply({
        ...fresh(),
        status: 'pending_review',
        reason: 'registration_year_passed',
        statewide_id: SWID,
        decided_at: T1,
      }),
      '23514',
    );
    const { rows } = await owner.query<{ column_default: string | null; is_nullable: string }>(
      `SELECT column_default, is_nullable FROM information_schema.columns
       WHERE table_name = 'applications' AND column_name = 'registration_year'`,
    );
    assert.deepEqual(rows, [{ column_default: null, is_nullable: 'NO' }]);
    // The column UPDATE grant is unchanged: no UPDATE of the year.
    const grants = await owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM information_schema.column_privileges
       WHERE table_name = 'applications' AND column_name = 'registration_year'
         AND grantee = 'vote_app' AND privilege_type = 'UPDATE'`,
    );
    assert.equal(grants.rows[0]?.n, 0);
  });

  it('0105: the passphrase key is set at insert only, once per application', async () => {
    const key = async (): Promise<string> => {
      const id = randomUUID();
      await app.query(
        `INSERT INTO passphrase_keys (id, public_key, salt, kdf, kdf_version, memory_kib,
           iterations, parallelism, created_at)
         VALUES ($1, $2, $3, 'argon2id', 19, 32768, 3, 1, $4)`,
        [id, randomBytes(32), randomBytes(16), T0],
      );
      return id;
    };
    const k1 = await key();
    const id = await apply({
      licence_number: 'AU01000105',
      status_token_hash: randomBytes(32),
      passphrase_key_id: k1,
    });
    // One application per key (UNIQUE), and only a stored key (FK).
    await expectCode(
      apply({
        licence_number: 'AU01000106',
        status_token_hash: randomBytes(32),
        passphrase_key_id: k1,
      }),
      '23505',
    );
    await expectCode(
      apply({
        licence_number: 'AU01000107',
        status_token_hash: randomBytes(32),
        passphrase_key_id: randomUUID(),
      }),
      '23503',
    );
    // No UPDATE of the key by the app role.
    const k2 = await key();
    await expectCode(
      app.query('UPDATE applications SET passphrase_key_id = $2 WHERE id = $1', [id, k2]),
      '42501',
    );
    await expectCode(app.query('UPDATE applications SET passphrase_key_id = NULL'), '42501');
  });

  it("0105: enrollment_code_cancelled is the county's own event, with its one reason", async () => {
    const registrar = await principal('registrar');
    const id = await apply({ licence_number: 'AU01000108', status_token_hash: randomBytes(32) });
    const cancelled = (actor: string, registrarId: string | null, reason: string | null) =>
      app.query(
        `INSERT INTO application_events (application_id, action, status, reason, actor,
           registrar_id, created_at)
         VALUES ($1, 'enrollment_code_cancelled', 'registered', $2, $3, $4, $5)`,
        [id, reason, actor, registrarId, T0],
      );
    await cancelled('county', null, 'passphrase_failures');
    await expectCode(cancelled('registrar', registrar, 'passphrase_failures'), '23514');
    await expectCode(cancelled('county', null, null), '23514');
    await expectCode(cancelled('county', null, 'other'), '23514');
    await expectCode(cancelled('state', null, 'passphrase_failures'), '23514');
    // 'county' is no registrar: it never names one.
    await expectCode(cancelled('county', registrar, 'passphrase_failures'), '23514');
    // The registrar actions keep their rules; 'county' cannot take them.
    const action = (a: string, actor: string, registrarId: string | null, reason: string | null) =>
      app.query(
        `INSERT INTO application_events (application_id, action, status, reason, actor,
           registrar_id, created_at)
         VALUES ($1, $2, 'registered', $3, $4, $5, $6)`,
        [id, a, reason, actor, registrarId, T0],
      );
    await action('enrollment_code_issued', 'registrar', registrar, null);
    await action('passkey_recovery', 'registrar', registrar, null);
    await expectCode(action('enrollment_code_issued', 'county', null, null), '23514');
    await expectCode(action('passkey_recovery', 'registrar', registrar, 'other'), '23514');
    await expectCode(action('something_else', 'county', null, null), '23514');
    await action('status_change', 'state', null, null); // unchanged
    // Append-only as before.
    await expectCode(
      owner.query(
        "UPDATE application_events SET reason = NULL WHERE action = 'enrollment_code_cancelled'",
      ),
      'VS001',
    );
  });
});
