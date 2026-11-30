// Sessions (spec 1.4, 10.3): bearer tokens stored only as tagged hashes, idle and absolute expiry,
// logout, role and county scope.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { b64uToBytes, concatBytes, equalBytes, lpUtf8, sha256 } from '@vs/crypto/ledger';
import { SessionViewSchema } from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { HASH_TAGS, SESSION_TOUCH_MS } from '../../src/auth/index.js';
import { buildTierApp } from '../../src/index.js';
import {
  enroll,
  expectError,
  get,
  login,
  newAuthenticator,
  newPrincipalWithCode,
  post,
  setupAuth,
  type AuthHarness,
} from './helpers.js';

const MIN = 60_000;

describe('sessions', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let h: AuthHarness;
  let probe: FastifyInstance;

  before(async () => {
    h = await setupAuth();
    // A registrar-only and a voter-only route, as county registration will add them.
    probe = buildTierApp({
      tier: h.ctx.tier,
      jurisdictions: h.cfg,
      identity: h.identity,
      pool: h.pool,
      board: h.board,
      reconciler: null,
      logger: false,
      extensions: [
        h.auth.extension,
        {
          name: 'probe',
          register(app) {
            app.get('/registrar-only', async (request) => {
              const s = await h.auth.requireSession(request, ['registrar']);
              return { role: s.role, principalId: s.principalId };
            });
            app.get('/voter-only', async (request) => {
              const s = await h.auth.requireSession(request, ['voter']);
              return { role: s.role, principalId: s.principalId };
            });
          },
        },
      ],
    });
    await probe.ready();
  });
  after(async () => {
    await probe?.close();
    await h?.close();
  });

  const loggedIn = async (role: 'voter' | 'registrar' = 'voter') => {
    const { principalId, code } = await newPrincipalWithCode(h, role);
    const va = newAuthenticator();
    await enroll(h.app, va, code);
    const { token, session } = await login(h.app, va);
    return { principalId, token, session, va };
  };

  it('idle expiry: 30 minutes after the last request', async () => {
    const { token } = await loggedIn();
    h.clock.advance(29 * MIN);
    assert.equal((await get(h.app, '/session', token)).statusCode, 200);
    h.clock.advance(29 * MIN);
    assert.equal((await get(h.app, '/session', token)).statusCode, 200);
    h.clock.advance(30 * MIN);
    expectError(await get(h.app, '/session', token), 401, 'session_expired');
  });

  it('last_seen_at is refreshed at most once a minute', async () => {
    const { token, session } = await loggedIn();
    const start = h.clock.ms;
    h.clock.advance(SESSION_TOUCH_MS - 1);
    const early = SessionViewSchema.parse((await get(h.app, '/session', token)).json());
    assert.equal(early.idleExpiresAt, session.idleExpiresAt);
    h.clock.advance(1);
    const touched = SessionViewSchema.parse((await get(h.app, '/session', token)).json());
    assert.equal(
      touched.idleExpiresAt,
      new Date(start + SESSION_TOUCH_MS + 30 * MIN).toISOString(),
    );
    assert.equal(touched.expiresAt, session.expiresAt);
  });

  it('absolute expiry: 8 hours, however active the session is', async () => {
    const { token, session } = await loggedIn();
    const end = Date.parse(session.expiresAt);
    assert.equal(end - h.clock.ms, 8 * 60 * MIN);
    while (h.clock.ms + 20 * MIN < end) {
      h.clock.advance(20 * MIN);
      assert.equal((await get(h.app, '/session', token)).statusCode, 200);
    }
    h.clock.ms = end;
    expectError(await get(h.app, '/session', token), 401, 'session_expired');
  });

  it('logout ends the session', async () => {
    const { token } = await loggedIn();
    expectError(await post(h.app, '/logout', { now: true }, token), 400, 'bad_request');
    const res = await post(h.app, '/logout', {}, token);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { ok: true });
    expectError(await get(h.app, '/session', token), 401, 'session_expired');
    expectError(await get(h.app, '/passkeys', token), 401, 'session_expired');
    expectError(await post(h.app, '/logout', {}, token), 401, 'session_expired');
  });

  it('a malformed or unknown token is unauthenticated', async () => {
    const { token } = await loggedIn();
    const bad = [
      undefined,
      '',
      'Bearer',
      `Bearer  ${token}`,
      `bearer ${token}`,
      `Basic ${token}`,
      `Bearer ${token}A`,
      `Bearer ${token.slice(1)}`,
      `Bearer ${'A'.repeat(42)}B`, // non-canonical base64url (stray low bits)
      `Bearer ${'A'.repeat(43)}`, // well formed, unknown
    ];
    for (const authorization of bad) {
      const res = await h.app.inject({
        method: 'GET',
        url: '/session',
        headers: authorization === undefined ? {} : { authorization },
      });
      expectError(res, 401, 'unauthenticated');
    }
  });

  it('a disabled principal is unauthenticated', async () => {
    const { token, principalId } = await loggedIn();
    await h.pool.query("UPDATE principals SET status = 'disabled' WHERE id = $1", [principalId]);
    expectError(await get(h.app, '/session', token), 401, 'unauthenticated');
  });

  it('the wrong role is forbidden', async () => {
    const voter = await loggedIn('voter');
    const registrar = await loggedIn('registrar');
    expectError(await get(probe, '/registrar-only', voter.token), 403, 'forbidden');
    expectError(await get(probe, '/voter-only', registrar.token), 403, 'forbidden');
    const ok = await get(probe, '/registrar-only', registrar.token);
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(ok.json(), { role: 'registrar', principalId: registrar.principalId });
    assert.equal((await get(probe, '/voter-only', voter.token)).statusCode, 200);
  });

  it('a session of another county is forbidden', async () => {
    // Same database, but a tier that is not the session's county (in production each county
    // has its own database, so the token is simply unknown there).
    const { token } = await loggedIn();
    const cedar = await h.makeApp({}, 'cedar');
    expectError(await get(cedar.app, '/session', token), 403, 'forbidden');
  });

  it('the token is never stored, only its tagged hash', async () => {
    const { token, principalId } = await loggedIn();
    const { rows } = await h.pool.query<Record<string, unknown>>(
      'SELECT * FROM sessions WHERE principal_id = $1',
      [principalId],
    );
    assert.equal(rows.length, 1);
    const row = rows[0] as Record<string, unknown>;
    const tokenBytes = b64uToBytes(token, 32);
    const expected = sha256(concatBytes(lpUtf8(HASH_TAGS.session), tokenBytes));
    assert.ok(equalBytes(Uint8Array.from(row.token_hash as Buffer), expected));
    for (const value of Object.values(row)) {
      if (Buffer.isBuffer(value)) {
        assert.ok(!equalBytes(Uint8Array.from(value), tokenBytes));
        assert.ok(!value.toString('latin1').includes(token));
      } else {
        assert.ok(!String(value).includes(token));
      }
    }
  });
});
