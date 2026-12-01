// 0101_roles (Phase 3 spec 5.6, DESIGN 6): a county database holds voters and registrars only.
// 0005 widened the common CHECKs for federal's election admins; 0101 narrows them again here, so no
// admin principal, admin session or admin bootstrap code can ever exist at a county.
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

const T0 = new Date('2026-12-01T00:00:00.000Z');
const T1 = new Date('2026-12-01T01:00:00.000Z');

describe('county roles (0101)', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let app: Pool;

  const principal = (role: string, id: string = randomUUID()) =>
    app.query(
      'INSERT INTO principals (id, role, county_id, user_handle, label) VALUES ($1, $2, $3, $4, $5)',
      [id, role, 'pine', randomBytes(32), `pine-${role}-x`],
    );
  const session = (principalId: string, role: string) =>
    app.query(
      `INSERT INTO sessions (token_hash, id, principal_id, role, county_id, created_at, last_seen_at, expires_at)
       VALUES ($1, $2, $3, $4, 'pine', $5, $5, $6)`,
      [randomBytes(32), randomUUID(), principalId, role, T0, T1],
    );
  const code = (principalId: string, purpose: string) =>
    app.query(
      `INSERT INTO enrollment_codes (id, principal_id, code_hash, purpose, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), principalId, randomBytes(32), purpose, T0, T1],
    );

  before(async () => {
    const owner = new pg.Client({ connectionString: testDb('county').owner });
    await owner.connect();
    try {
      await owner.query('DROP SCHEMA public CASCADE');
      await owner.query('CREATE SCHEMA public');
    } finally {
      await owner.end();
    }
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
  });

  it('refuses admin principals; voters and registrars are still accepted', async () => {
    await expectCode(principal('admin'), '23514');
    const voter = randomUUID();
    const registrar = randomUUID();
    await principal('voter', voter);
    await principal('registrar', registrar);
    const { rows } = await app.query<{ role: string }>('SELECT role FROM principals ORDER BY role');
    assert.deepEqual(
      rows.map((r) => r.role),
      ['registrar', 'voter'],
    );
  });

  it('refuses admin sessions; voter and registrar sessions are still accepted', async () => {
    const voter = randomUUID();
    const registrar = randomUUID();
    await principal('voter', voter);
    await principal('registrar', registrar);
    await expectCode(session(registrar, 'admin'), '23514');
    await session(voter, 'voter');
    await session(registrar, 'registrar');
  });

  it('refuses admin_bootstrap codes; the county purposes are still accepted', async () => {
    const voter = randomUUID();
    const registrar = randomUUID();
    await principal('voter', voter);
    await principal('registrar', registrar);
    await expectCode(code(registrar, 'admin_bootstrap'), '23514');
    await code(voter, 'initial');
    await code(voter, 'recovery');
    await code(registrar, 'registrar_bootstrap');
  });

  it('the narrowing constraints are the 0101 ones (not only the common CHECKs)', async () => {
    const { rows } = await app.query<{ conname: string }>(
      `SELECT conname FROM pg_constraint
        WHERE conname IN ('principals_county_roles', 'sessions_county_roles',
                          'enrollment_codes_county_purposes')
        ORDER BY conname`,
    );
    assert.deepEqual(
      rows.map((r) => r.conname),
      ['enrollment_codes_county_purposes', 'principals_county_roles', 'sessions_county_roles'],
    );
  });
});
