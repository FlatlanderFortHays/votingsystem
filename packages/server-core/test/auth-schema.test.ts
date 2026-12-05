// 0004_auth: what the app role may and may not do, and the CHECKs that keep rows consistent.
// 0010_passphrase: passphrase keys, proof challenges, and the enrollment-code columns and trigger.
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
  const passphraseKey = async (overrides: Record<string, unknown> = {}): Promise<string> => {
    const id = randomUUID();
    const row: Record<string, unknown> = {
      public_key: randomBytes(32),
      salt: randomBytes(16),
      kdf: 'argon2id',
      kdf_version: 19,
      memory_kib: 32768,
      iterations: 3,
      parallelism: 1,
      ...overrides,
    };
    await app.query(
      `INSERT INTO passphrase_keys (id, public_key, salt, kdf, kdf_version, memory_kib, iterations,
         parallelism, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        id,
        row.public_key,
        row.salt,
        row.kdf,
        row.kdf_version,
        row.memory_kib,
        row.iterations,
        row.parallelism,
        T0,
      ],
    );
    return id;
  };
  const proofChallenge = async (
    codeId: string,
    o: { expiresAt?: string; hash?: Buffer } = {},
  ): Promise<string> => {
    const id = randomUUID();
    await app.query(
      `INSERT INTO enrollment_proof_challenges (id, enrollment_code_id, challenge_hash, created_at,
         expires_at) VALUES ($1, $2, $3, $4, $5)`,
      [id, codeId, o.hash ?? randomBytes(32), T0, o.expiresAt ?? '2026-12-01T00:02:00.000Z'],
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
    for (const table of [
      'principals',
      'passkeys',
      'enrollment_codes',
      'sessions',
      'passphrase_keys',
    ]) {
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

  it('0010: CHECKs tie a passphrase key to voter codes with a version 2 hash; failures stay 0-5', async () => {
    const p = await principal();
    const key = await passphraseKey();
    const insert = (purpose: string, version: number | null, keyId: string | null) =>
      app.query(
        `INSERT INTO enrollment_codes (id, principal_id, code_hash, purpose, created_at, expires_at,
           code_hash_version, passphrase_key_id)
         VALUES ($1, $2, $3, $4, $5, $6, coalesce($7::smallint, 1::smallint), $8)`,
        [randomUUID(), p, randomBytes(32), purpose, T0, T1, version, keyId],
      );
    await insert('initial', 2, key);
    await insert('recovery', 2, key);
    await insert('initial', 2, null);
    await insert('initial', null, null); // a row that does not say is version 1
    const { rows } = await app.query<{ v: number; n: number }>(
      'SELECT code_hash_version AS v, count(*)::int AS n FROM enrollment_codes WHERE principal_id = $1 GROUP BY 1 ORDER BY 1',
      [p],
    );
    assert.deepEqual(rows, [
      { v: 1, n: 1 },
      { v: 2, n: 3 },
    ]);
    await expectCode(insert('registrar_bootstrap', 2, key), '23514'); // staff code with a key
    await expectCode(insert('admin_bootstrap', 2, key), '23514');
    await expectCode(insert('initial', 1, key), '23514'); // a key needs the keyed hash
    await expectCode(insert('initial', 3, null), '23514');
    const c = await code(p);
    await expectCode(
      app.query('UPDATE enrollment_codes SET proof_failures = 6 WHERE id = $1', [c]),
      '23514',
    );
    // Lowering it is the trigger's job (VS007, below), which fires before the CHECK.
    await expectCode(
      app.query('UPDATE enrollment_codes SET proof_failures = -1 WHERE id = $1', [c]),
      'VS007',
    );
    // passphrase_keys CHECKs: sizes and the Argon2id bounds.
    for (const [column, value] of [
      ['public_key', randomBytes(31)],
      ['salt', randomBytes(15)],
      ['kdf', 'scrypt'],
      ['kdf_version', 16],
      ['memory_kib', 19455],
      ['memory_kib', 65537],
      ['iterations', 1],
      ['iterations', 9],
      ['parallelism', 2],
    ] as const) {
      await expectCode(passphraseKey({ [column]: value }), '23514');
    }
    // A proof challenge lives at most 10 minutes and must expire after it is created.
    await expectCode(proofChallenge(c, { expiresAt: T0 }), '23514');
    await expectCode(proofChallenge(c, { expiresAt: '2026-12-01T00:10:00.001Z' }), '23514');
    await expectCode(proofChallenge(c, { hash: randomBytes(31) }), '23514');
    await proofChallenge(c, { expiresAt: '2026-12-01T00:10:00.000Z' });
  });

  it('0010: enrollment codes only move forward (VS007), for the app and the owner', async () => {
    const p = await principal();
    const c = await code(p);
    await app.query('UPDATE enrollment_codes SET attempts = 2, proof_failures = 3 WHERE id = $1', [
      c,
    ]);
    for (const q of [app, owner]) {
      await expectCode(
        q.query('UPDATE enrollment_codes SET attempts = 1 WHERE id = $1', [c]),
        'VS007',
      );
      await expectCode(
        q.query('UPDATE enrollment_codes SET proof_failures = 2 WHERE id = $1', [c]),
        'VS007',
      );
    }
    await app.query('UPDATE enrollment_codes SET used_at = $2, superseded_at = $2 WHERE id = $1', [
      c,
      T1,
    ]);
    for (const q of [app, owner]) {
      for (const sql of [
        'UPDATE enrollment_codes SET used_at = NULL WHERE id = $1',
        'UPDATE enrollment_codes SET superseded_at = NULL WHERE id = $1',
        "UPDATE enrollment_codes SET used_at = '2026-12-02T00:00:00Z' WHERE id = $1",
        "UPDATE enrollment_codes SET superseded_at = '2026-12-02T00:00:00Z' WHERE id = $1",
      ]) {
        await expectCode(q.query(sql, [c]), 'VS007');
      }
    }
    // Unchanged stamps and rising counters are still fine (the auth layer only ever does that).
    await app.query(
      'UPDATE enrollment_codes SET attempts = attempts + 1, used_at = used_at WHERE id = $1',
      [c],
    );
  });

  it('0010: passphrase keys are append-only; the app cannot repoint or rehash a code', async () => {
    const key = await passphraseKey();
    for (const sql of [
      'UPDATE passphrase_keys SET created_at = created_at',
      'DELETE FROM passphrase_keys',
      'TRUNCATE passphrase_keys',
    ]) {
      await expectCode(app.query(sql), '42501');
      await expectCode(
        owner.query(sql.replace('TRUNCATE passphrase_keys', 'TRUNCATE passphrase_keys CASCADE')),
        'VS001',
      );
    }
    const p = await principal();
    const c = await code(p);
    for (const sql of [
      'UPDATE enrollment_codes SET code_hash_version = 2',
      'UPDATE enrollment_codes SET passphrase_key_id = NULL',
    ]) {
      await expectCode(app.query(sql), '42501');
    }
    await expectCode(
      app.query('UPDATE enrollment_codes SET passphrase_key_id = $2 WHERE id = $1', [c, key]),
      '42501',
    );
  });

  it("0010: proof challenges' grants: insert, mark used, delete; nothing else", async () => {
    const p = await principal();
    const c = await code(p);
    const id = await proofChallenge(c);
    await app.query('UPDATE enrollment_proof_challenges SET used_at = $2 WHERE id = $1', [id, T1]);
    for (const sql of [
      'UPDATE enrollment_proof_challenges SET challenge_hash = challenge_hash',
      'UPDATE enrollment_proof_challenges SET expires_at = expires_at',
      'UPDATE enrollment_proof_challenges SET enrollment_code_id = enrollment_code_id',
      'TRUNCATE enrollment_proof_challenges',
    ]) {
      await expectCode(app.query(sql), '42501');
    }
    await app.query('DELETE FROM enrollment_proof_challenges WHERE id = $1', [id]);
    // One challenge hash, ever (UNIQUE).
    const hash = randomBytes(32);
    await proofChallenge(c, { hash });
    await expectCode(proofChallenge(c, { hash }), '23505');
  });

  it('owner role can still read everything (sanity)', async () => {
    const { rows } = await owner.query(
      "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('principals', 'passkeys', 'enrollment_codes', 'sessions', 'webauthn_challenges')",
    );
    assert.equal((rows[0] as { n: number }).n, 5);
  });
});
