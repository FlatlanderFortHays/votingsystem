// 0004_auth: what the app role may and may not do, and the CHECKs that keep rows consistent.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { testDb, underHarness } from '@vs/test-harness/env';
import { createBoardStore, pgErrorCode, withTransaction, type Pool } from '../src/index.js';
import { resetTestDatabase } from './helpers/db.js';
import { randomIdentity } from './helpers/fixtures.js';

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (e) => {
    assert.equal(pgErrorCode(e), code, (e as Error).message);
    return true;
  });
}

const T0 = '2026-12-01T00:00:00.000Z';
const T1 = '2026-12-01T00:15:00.000Z';

describe('0004_auth schema', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let app: Pool;
  let owner: pg.Client;
  const board = createBoardStore(randomIdentity('pine', 'county'));

  const principal = async (role = 'voter'): Promise<string> => {
    const id = randomUUID();
    await app.query(
      'INSERT INTO principals (id, role, county_id, user_handle, label) VALUES ($1, $2, $3, $4, $5)',
      [id, role, 'pine', randomBytes(32), `pine-${role}-${id.slice(0, 8)}`],
    );
    return id;
  };
  const enrollSeq = async (): Promise<number> =>
    withTransaction(app, async (client) => {
      const e = await board.append(client, 'credential_enroll', {
        countyId: 'pine',
        role: 'voter',
        via: 'enrollment_code',
      });
      return e.seq;
    });
  const passkey = async (principalId: string): Promise<string> => {
    const credentialId = randomBytes(16).toString('base64url');
    await app.query(
      `INSERT INTO passkeys (credential_id, principal_id, public_key, algorithm, device_type,
         backed_up, aaguid, created_at, enroll_board_seq)
       VALUES ($1, $2, $3, -7, 'singleDevice', false, $4, $5, $6)`,
      [
        credentialId,
        principalId,
        randomBytes(77),
        '00000000-0000-0000-0000-000000000000',
        T0,
        await enrollSeq(),
      ],
    );
    return credentialId;
  };
  const code = async (principalId: string): Promise<string> => {
    const id = randomUUID();
    await app.query(
      `INSERT INTO enrollment_codes (id, principal_id, code_hash, purpose, created_at, expires_at)
       VALUES ($1, $2, $3, 'initial', $4, $5)`,
      [id, principalId, randomBytes(32), T0, T1],
    );
    return id;
  };
  const session = async (principalId: string): Promise<string> => {
    const id = randomUUID();
    await app.query(
      `INSERT INTO sessions (token_hash, id, principal_id, role, county_id, created_at,
         last_seen_at, expires_at)
       VALUES ($1, $2, $3, 'voter', 'pine', $4, $4, $5)`,
      [randomBytes(32), id, principalId, T0, T1],
    );
    return id;
  };
  const challenge = (
    flow: string,
    refs: { principalId?: string; codeId?: string; sessionId?: string } = {},
  ): Promise<unknown> =>
    app.query(
      `INSERT INTO webauthn_challenges (id, flow, challenge, principal_id, enrollment_code_id,
         session_id, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        randomUUID(),
        flow,
        randomBytes(32),
        refs.principalId ?? null,
        refs.codeId ?? null,
        refs.sessionId ?? null,
        T0,
        T1,
      ],
    );

  before(async () => {
    app = await resetTestDatabase('county');
    owner = new pg.Client({ connectionString: testDb('county').owner });
    await owner.connect();
  });
  after(async () => {
    await owner?.end();
    await app?.end();
  });

  it('app role: every granted INSERT and UPDATE works', async () => {
    const p = await principal();
    const cred = await passkey(p);
    const c = await code(p);
    const s = await session(p);
    await challenge('register', { principalId: p, codeId: c });
    await challenge('register', { principalId: p, sessionId: s });
    await challenge('login');

    await app.query("UPDATE principals SET status = 'disabled' WHERE id = $1", [p]);
    await app.query(
      'UPDATE passkeys SET sign_count = 5, last_used_at = $2 WHERE credential_id = $1',
      [cred, T1],
    );
    const revokeSeq = await withTransaction(app, async (client) => {
      const e = await board.append(client, 'credential_revoke', {
        countyId: 'pine',
        role: 'voter',
        reason: 'recovery',
        credentials: 1,
      });
      return e.seq;
    });
    await app.query(
      `UPDATE passkeys SET status = 'revoked', revoked_at = $2, revoke_reason = 'recovery',
         revoke_board_seq = $3 WHERE credential_id = $1`,
      [cred, T1, revokeSeq],
    );
    await app.query(
      'UPDATE enrollment_codes SET attempts = attempts + 1, used_at = $2, superseded_at = $2 WHERE id = $1',
      [c, T1],
    );
    await app.query('UPDATE sessions SET last_seen_at = $2, revoked_at = $2 WHERE id = $1', [
      s,
      T1,
    ]);
    await app.query('UPDATE webauthn_challenges SET used_at = $1', [T1]);
    await app.query('DELETE FROM webauthn_challenges WHERE expires_at <= $1', [T1]);
    const { rows } = await app.query('SELECT count(*)::int AS n FROM webauthn_challenges');
    assert.equal((rows[0] as { n: number }).n, 0);
  });

  it('app role: UPDATE of a non-granted column -> 42501', async () => {
    const p = await principal();
    await passkey(p);
    await code(p);
    await session(p);
    await challenge('login');
    for (const sql of [
      "UPDATE principals SET role = 'registrar'",
      'UPDATE principals SET user_handle = user_handle',
      "UPDATE principals SET county_id = 'cedar'",
      'UPDATE passkeys SET public_key = public_key',
      'UPDATE passkeys SET principal_id = principal_id',
      'UPDATE passkeys SET enroll_board_seq = enroll_board_seq',
      'UPDATE enrollment_codes SET code_hash = code_hash',
      'UPDATE enrollment_codes SET expires_at = expires_at',
      'UPDATE sessions SET expires_at = expires_at',
      'UPDATE sessions SET principal_id = principal_id',
      'UPDATE webauthn_challenges SET challenge = challenge',
      'UPDATE webauthn_challenges SET expires_at = expires_at',
    ]) {
      await expectCode(app.query(sql), '42501');
    }
  });

  it('app role: DELETE/TRUNCATE only on webauthn_challenges', async () => {
    for (const table of ['principals', 'passkeys', 'enrollment_codes', 'sessions']) {
      await expectCode(app.query(`DELETE FROM ${table}`), '42501');
      await expectCode(app.query(`TRUNCATE ${table}`), '42501');
    }
    await expectCode(app.query('TRUNCATE webauthn_challenges'), '42501');
  });

  it('CHECKs reject inconsistent rows', async () => {
    const p = await principal();
    const c = await code(p);
    const s = await session(p);
    // principals
    await expectCode(
      app.query(
        'INSERT INTO principals (id, role, county_id, user_handle, label) VALUES ($1, $2, $3, $4, $5)',
        [randomUUID(), 'root', 'pine', randomBytes(32), 'x'],
      ),
      '23514',
    );
    await expectCode(
      app.query(
        'INSERT INTO principals (id, role, county_id, user_handle, label) VALUES ($1, $2, $3, $4, $5)',
        [randomUUID(), 'voter', 'pine', randomBytes(31), 'x'],
      ),
      '23514',
    );
    await expectCode(
      app.query(
        'INSERT INTO principals (id, role, county_id, user_handle, label) VALUES ($1, $2, $3, $4, $5)',
        [randomUUID(), 'voter', 'pine', randomBytes(32), 'Ada Lovelace'],
      ),
      '23514',
    );
    // passkeys: revoked needs revoked_at, reason and the revoke entry together
    const seq = await enrollSeq();
    await expectCode(
      app.query(
        `INSERT INTO passkeys (credential_id, principal_id, public_key, algorithm, device_type,
           backed_up, aaguid, status, created_at, enroll_board_seq)
         VALUES ($1, $2, $3, -7, 'singleDevice', false, 'x', 'revoked', $4, $5)`,
        [randomBytes(16).toString('base64url'), p, randomBytes(10), T0, seq],
      ),
      '23514',
    );
    await expectCode(
      app.query(
        `INSERT INTO passkeys (credential_id, principal_id, public_key, algorithm, device_type,
           backed_up, aaguid, created_at, enroll_board_seq)
         VALUES ('short', $1, $2, -7, 'singleDevice', false, 'x', $3, $4)`,
        [p, randomBytes(10), T0, seq],
      ),
      '23514',
    );
    // webauthn_challenges: a registration is bound to exactly one of code / session
    await expectCode(challenge('register'), '23514');
    await expectCode(challenge('register', { principalId: p }), '23514');
    await expectCode(challenge('register', { principalId: p, codeId: c, sessionId: s }), '23514');
    await expectCode(challenge('login', { principalId: p }), '23514');
    await expectCode(challenge('other'), '23514');
    // 0007: a voting_key ceremony needs a session and an election, and nothing else may name one.
    await expectCode(challenge('voting_key', { principalId: p, sessionId: s }), '23514');
    await expectCode(
      app.query(
        `INSERT INTO webauthn_challenges (id, flow, challenge, principal_id, enrollment_code_id,
           session_id, created_at, expires_at, election_id)
         VALUES ($1, 'voting_key', $2, $3, $4, NULL, $5, $6, 'e1')`,
        [randomUUID(), randomBytes(32), p, c, T0, T1],
      ),
      '23514',
    );
    await expectCode(
      app.query(
        `INSERT INTO webauthn_challenges (id, flow, challenge, principal_id, enrollment_code_id,
           session_id, created_at, expires_at, election_id)
         VALUES ($1, 'register', $2, $3, NULL, $4, $5, $6, 'e1')`,
        [randomUUID(), randomBytes(32), p, s, T0, T1],
      ),
      '23514',
    );
    await app.query(
      `INSERT INTO webauthn_challenges (id, flow, challenge, principal_id, enrollment_code_id,
         session_id, created_at, expires_at, election_id)
       VALUES ($1, 'voting_key', $2, $3, NULL, $4, $5, $6, 'e1')`,
      [randomUUID(), randomBytes(32), p, s, T0, T1],
    );
    // enrollment codes and sessions
    await expectCode(
      app.query(
        `INSERT INTO enrollment_codes (id, principal_id, code_hash, purpose, created_at, expires_at)
         VALUES ($1, $2, $3, 'whatever', $4, $5)`,
        [randomUUID(), p, randomBytes(32), T0, T1],
      ),
      '23514',
    );
    await expectCode(
      app.query(
        `INSERT INTO sessions (token_hash, id, principal_id, role, county_id, created_at,
           last_seen_at, expires_at) VALUES ($1, $2, $3, 'voter', 'pine', $4, $4, $5)`,
        [randomBytes(16), randomUUID(), p, T0, T1],
      ),
      '23514',
    );
  });

  it('0005: the common tables accept admin principals, sessions and admin_bootstrap codes', async () => {
    // The common CHECKs allow every role and purpose; each tier type narrows them (county 0101,
    // federal 0302), and those migrations are not applied here.
    const p = await principal('admin');
    await app.query(
      `INSERT INTO enrollment_codes (id, principal_id, code_hash, purpose, created_at, expires_at)
       VALUES ($1, $2, $3, 'admin_bootstrap', $4, $5)`,
      [randomUUID(), p, randomBytes(32), T0, T1],
    );
    await app.query(
      `INSERT INTO sessions (token_hash, id, principal_id, role, county_id, created_at,
         last_seen_at, expires_at)
       VALUES ($1, $2, $3, 'admin', 'pine', $4, $4, $5)`,
      [randomBytes(32), randomUUID(), p, T0, T1],
    );
    // Unknown roles are still refused by the widened CHECKs.
    await expectCode(
      app.query(
        `INSERT INTO sessions (token_hash, id, principal_id, role, county_id, created_at,
           last_seen_at, expires_at) VALUES ($1, $2, $3, 'root', 'pine', $4, $4, $5)`,
        [randomBytes(32), randomUUID(), p, T0, T1],
      ),
      '23514',
    );
  });

  it('a board entry backs at most one passkey enrollment', async () => {
    const p = await principal();
    const seq = await enrollSeq();
    const insert = () =>
      app.query(
        `INSERT INTO passkeys (credential_id, principal_id, public_key, algorithm, device_type,
           backed_up, aaguid, created_at, enroll_board_seq)
         VALUES ($1, $2, $3, -7, 'singleDevice', false, 'x', $4, $5)`,
        [randomBytes(16).toString('base64url'), p, randomBytes(10), T0, seq],
      );
    await insert();
    await expectCode(insert(), '23505');
  });

  it('owner role can still read everything (sanity)', async () => {
    const { rows } = await owner.query(
      "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('principals', 'passkeys', 'enrollment_codes', 'sessions', 'webauthn_challenges')",
    );
    assert.equal((rows[0] as { n: number }).n, 5);
  });
});
