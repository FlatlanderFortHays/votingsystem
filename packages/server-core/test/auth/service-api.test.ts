// The AuthService API county registration uses (contract.ts): principals, codes, revocation,
// summaries.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { concatBytes, equalBytes, lpUtf8, sha256, utf8Encode } from '@vs/crypto/ledger';
import { EnrollmentCodeSchema } from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { HASH_TAGS } from '../../src/auth/index.js';
import { withTransaction } from '../../src/index.js';
import {
  boardBodies,
  createWith,
  enroll,
  expectError,
  get,
  issueCode,
  login,
  loginOptions,
  loginVerify,
  newAuthenticator,
  newPrincipalWithCode,
  post,
  registerOptions,
  registerVerify,
  setupAuth,
  type AuthHarness,
} from './helpers.js';

describe('AuthService API', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let h: AuthHarness;
  before(async () => {
    h = await setupAuth();
  });
  after(async () => {
    await h?.close();
  });

  it('createPrincipal: random handle and label, no PII, in the caller transaction', async () => {
    const { principalId } = await withTransaction(h.pool, (client) =>
      h.auth.createPrincipal(client, { role: 'voter' }),
    );
    const { rows } = await h.pool.query<{
      role: string;
      county_id: string;
      user_handle: Buffer;
      label: string;
      status: string;
    }>('SELECT role, county_id, user_handle, label, status FROM principals WHERE id = $1', [
      principalId,
    ]);
    assert.equal(rows[0]?.role, 'voter');
    assert.equal(rows[0]?.county_id, 'pine');
    assert.equal(rows[0]?.user_handle.length, 32);
    assert.match(rows[0]?.label ?? '', /^pine-voter-[0-9a-z]{8}$/);
    assert.equal(rows[0]?.status, 'active');

    // Rolled back with the caller's transaction.
    let rolledBack = '';
    await assert.rejects(
      withTransaction(h.pool, async (client) => {
        rolledBack = (await h.auth.createPrincipal(client, { role: 'registrar' })).principalId;
        throw new Error('caller failed');
      }),
      /caller failed/,
    );
    const gone = await h.pool.query('SELECT 1 FROM principals WHERE id = $1', [rolledBack]);
    assert.equal(gone.rowCount, 0);
  });

  it('issueEnrollmentCode: display format, TTL, stored only as a keyed hash (v2)', async () => {
    const { principalId, code, expiresAt } = await newPrincipalWithCode(h);
    assert.ok(EnrollmentCodeSchema.safeParse(code).success, code);
    assert.equal(expiresAt.getTime(), h.clock.ms + 15 * 60_000);
    const { rows } = await h.pool.query<Record<string, unknown>>(
      'SELECT * FROM enrollment_codes WHERE principal_id = $1',
      [principalId],
    );
    assert.equal(rows.length, 1);
    const row = rows[0] as Record<string, unknown>;
    const canonical = code.replace(/-/g, '');
    // v2: HMAC-SHA256 under the tier's code-hash key; the unkeyed v1 hash does not match it.
    const expected = h.identity.enrollmentCodeHash(canonical);
    assert.ok(equalBytes(Uint8Array.from(row.code_hash as Buffer), expected));
    const v1 = sha256(concatBytes(lpUtf8(HASH_TAGS.enrollmentCode), utf8Encode(canonical)));
    assert.ok(!equalBytes(Uint8Array.from(row.code_hash as Buffer), v1));
    assert.equal(row.code_hash_version, 2);
    assert.equal(row.passphrase_key_id, null);
    assert.equal(row.proof_failures, 0);
    assert.equal(row.purpose, 'initial');
    assert.equal(row.attempts, 0);
    for (const value of Object.values(row)) {
      const text = Buffer.isBuffer(value) ? value.toString('latin1') : String(value);
      assert.ok(!text.includes(canonical) && !text.includes(code));
    }
  });

  it('issueEnrollmentCode supersedes the open codes and honours ENROLLMENT_CODE_TTL_MS', async () => {
    const short = await h.makeApp({ ENROLLMENT_CODE_TTL_MS: '60000' });
    const { principalId } = await newPrincipalWithCode(short);
    const second = await issueCode(short, principalId, 'initial');
    const { rows } = await h.pool.query<{ superseded_at: Date | null; expires_at: Date }>(
      'SELECT superseded_at, expires_at FROM enrollment_codes WHERE principal_id = $1 ORDER BY superseded_at NULLS LAST',
      [principalId],
    );
    assert.equal(rows.length, 2);
    assert.equal(rows[0]?.superseded_at?.getTime(), h.clock.ms);
    assert.equal(rows[1]?.superseded_at, null);
    assert.equal(rows[1]?.expires_at.getTime(), h.clock.ms + 60_000);
    await enroll(h.app, newAuthenticator(), second);
  });

  it('issueEnrollmentCode throws for a purpose/role mismatch or an unusable principal', async () => {
    const voter = await newPrincipalWithCode(h, 'voter');
    const registrar = await newPrincipalWithCode(h, 'registrar');
    const issue = (principalId: string, purpose: 'initial' | 'recovery' | 'registrar_bootstrap') =>
      withTransaction(h.pool, (client) =>
        h.auth.issueEnrollmentCode(client, { principalId, purpose }),
      );
    await assert.rejects(issue(voter.principalId, 'registrar_bootstrap'), /needs a registrar/);
    await assert.rejects(issue(registrar.principalId, 'initial'), /needs a voter/);
    await assert.rejects(issue(registrar.principalId, 'recovery'), /needs a voter/);
    await assert.rejects(issue('00000000-0000-4000-8000-000000000000', 'initial'), /unknown/);
    await assert.rejects(issue('not-a-uuid', 'initial'), /unknown/);
    const cedar = await h.makeApp({}, 'cedar');
    const cedarVoter = await newPrincipalWithCode(cedar, 'voter');
    await assert.rejects(issue(cedarVoter.principalId, 'initial'), /unknown/);
    await h.pool.query("UPDATE principals SET status = 'disabled' WHERE id = $1", [
      voter.principalId,
    ]);
    await assert.rejects(issue(voter.principalId, 'recovery'), /disabled/);
    // A recovery code is fine for an active voter.
    const other = await newPrincipalWithCode(h, 'voter');
    const issued = await issue(other.principalId, 'recovery');
    assert.equal(issued.purpose, 'recovery');
  });

  it('revokeAllPasskeys: one board entry, sessions revoked, codes superseded, recovery works', async () => {
    const { principalId, code } = await newPrincipalWithCode(h);
    const phone = newAuthenticator();
    await enroll(h.app, phone, code);
    const { token } = await login(h.app, phone);
    const laptop = newAuthenticator();
    const o = await registerOptions(h.app, { token });
    assert.equal(
      (await registerVerify(h.app, o.challengeId, createWith(laptop, o), token)).statusCode,
      200,
    );
    const pending = await issueCode(h, principalId, 'recovery');
    const revokesBefore = (await boardBodies(h.pool, 'credential_revoke')).length;

    const { revoked } = await withTransaction(h.pool, (client) =>
      h.auth.revokeAllPasskeys(client, { principalId, reason: 'recovery' }),
    );
    assert.equal(revoked, 2);
    const revokes = await boardBodies(h.pool, 'credential_revoke');
    assert.equal(revokes.length, revokesBefore + 1);
    const entry = revokes.at(-1);
    assert.deepEqual(entry?.body, {
      countyId: 'pine',
      role: 'voter',
      reason: 'recovery',
      credentials: 2,
    });
    const { rows } = await h.pool.query<{
      status: string;
      revoke_reason: string;
      revoke_board_seq: string;
      revoked_at: Date;
    }>(
      'SELECT status, revoke_reason, revoke_board_seq, revoked_at FROM passkeys WHERE principal_id = $1',
      [principalId],
    );
    assert.equal(rows.length, 2);
    for (const r of rows) {
      assert.equal(r.status, 'revoked');
      assert.equal(r.revoke_reason, 'recovery');
      assert.equal(Number(r.revoke_board_seq), entry?.seq);
      assert.equal(r.revoked_at.getTime(), h.clock.ms);
    }

    expectError(await get(h.app, '/session', token), 401, 'session_expired');
    expectError(
      await post(h.app, '/passkeys/register/options', { enrollmentCode: pending }),
      400,
      'invalid_code',
    );
    for (const va of [phone, laptop]) {
      const lo = await loginOptions(h.app);
      expectError(
        await loginVerify(h.app, lo.challengeId, va.getAssertion(lo.options)),
        401,
        'login_failed',
      );
    }

    // Recovery: a new code enrolls a new passkey (via recovery_code), which logs in.
    const recovery = await issueCode(h, principalId, 'recovery');
    const fresh = newAuthenticator();
    const enrolled = await enroll(h.app, fresh, recovery);
    assert.equal(enrolled.via, 'recovery_code');
    const last = (await boardBodies(h.pool, 'credential_enroll')).at(-1);
    assert.deepEqual(last?.body, { countyId: 'pine', role: 'voter', via: 'recovery_code' });
    const session = await login(h.app, fresh);
    assert.equal(session.session.role, 'voter');
  });

  it('revokeAllPasskeys with nothing active writes no board entry but still ends sessions', async () => {
    const { principalId } = await newPrincipalWithCode(h);
    const before = (await boardBodies(h.pool, 'credential_revoke')).length;
    const { revoked } = await withTransaction(h.pool, (client) =>
      h.auth.revokeAllPasskeys(client, { principalId, reason: 'admin' }),
    );
    assert.equal(revoked, 0);
    assert.equal((await boardBodies(h.pool, 'credential_revoke')).length, before);
    const open = await h.pool.query(
      'SELECT 1 FROM enrollment_codes WHERE principal_id = $1 AND superseded_at IS NULL',
      [principalId],
    );
    assert.equal(open.rowCount, 0);
    await assert.rejects(
      withTransaction(h.pool, (client) =>
        h.auth.revokeAllPasskeys(client, {
          principalId: '00000000-0000-4000-8000-000000000000',
          reason: 'admin',
        }),
      ),
      /unknown principal/,
    );
  });

  it('describePrincipals: passkeys and the usable code', async () => {
    const unknown = '00000000-0000-4000-8000-000000000000';
    const a = await newPrincipalWithCode(h);
    const b = await newPrincipalWithCode(h);
    await enroll(h.app, newAuthenticator(), b.code);
    const c = await newPrincipalWithCode(h);
    for (let i = 0; i < 5; i++) await registerOptions(h.app, { code: c.code }); // attempts spent

    const map = await h.auth.describePrincipals(h.pool, [
      a.principalId,
      b.principalId,
      c.principalId,
      unknown,
      'junk',
    ]);
    assert.equal(map.size, 5);
    assert.deepEqual(map.get(a.principalId), {
      activePasskeys: 0,
      activeCodeExpiresAt: a.expiresAt,
    });
    assert.deepEqual(map.get(b.principalId), { activePasskeys: 1, activeCodeExpiresAt: null });
    assert.deepEqual(map.get(c.principalId), { activePasskeys: 0, activeCodeExpiresAt: null });
    assert.deepEqual(map.get(unknown), { activePasskeys: 0, activeCodeExpiresAt: null });
    assert.deepEqual(map.get('junk'), { activePasskeys: 0, activeCodeExpiresAt: null });
    assert.equal((await h.auth.describePrincipals(h.pool, [])).size, 0);

    h.clock.advance(15 * 60_000);
    const later = await h.auth.describePrincipals(h.pool, [a.principalId]);
    assert.deepEqual(later.get(a.principalId), { activePasskeys: 0, activeCodeExpiresAt: null });
  });
});
