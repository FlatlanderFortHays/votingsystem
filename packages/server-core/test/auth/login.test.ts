// Discoverable passkey login (spec 10.3, 10.6).
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { PasskeyListSchema, SessionViewSchema, type LoginVerifyResponse } from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { withTransaction } from '../../src/index.js';
import {
  enroll,
  expectError,
  get,
  login,
  loginOptions,
  loginVerify,
  newAuthenticator,
  newPrincipalWithCode,
  post,
  registerOptions,
  RP_ID,
  setupAuth,
  type AuthHarness,
} from './helpers.js';

describe('passkey login', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let h: AuthHarness;
  before(async () => {
    h = await setupAuth();
  });
  after(async () => {
    await h?.close();
  });

  const enrolledVoter = async (signCount: 'zero' | 'increment' = 'zero') => {
    const { principalId, code } = await newPrincipalWithCode(h);
    const va = newAuthenticator({ signCount });
    const { credentialId } = await enroll(h.app, va, code);
    return { principalId, va, credentialId };
  };

  const signCount = async (credentialId: string): Promise<number> => {
    const { rows } = await h.pool.query<{ sign_count: string }>(
      'SELECT sign_count FROM passkeys WHERE credential_id = $1',
      [credentialId],
    );
    return Number(rows[0]?.sign_count);
  };

  it('logs in with no username and the session works on GET /session', async () => {
    const { va, credentialId } = await enrolledVoter();
    const { challengeId, options } = await loginOptions(h.app);
    assert.deepEqual(options.allowCredentials, []);
    assert.equal(options.userVerification, 'required');
    assert.equal(options.rpId, RP_ID);
    assert.equal(options.timeout, 120_000);
    assert.equal(Buffer.from(options.challenge, 'base64url').length, 32);

    const res = await loginVerify(h.app, challengeId, va.getAssertion(options));
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as LoginVerifyResponse;
    assert.match(body.token, /^[A-Za-z0-9_-]{43}$/);
    const t = h.clock.ms;
    assert.deepEqual(body.session, {
      role: 'voter',
      countyId: 'pine',
      label: body.session.label,
      createdAt: new Date(t).toISOString(),
      expiresAt: new Date(t + 8 * 3_600_000).toISOString(),
      idleExpiresAt: new Date(t + 30 * 60_000).toISOString(),
    });
    assert.match(body.session.label, /^pine-voter-[0-9a-z]{8}$/);

    const view = await get(h.app, '/session', body.token);
    assert.equal(view.statusCode, 200);
    assert.deepEqual(SessionViewSchema.parse(view.json()), body.session);

    const list = await get(h.app, '/passkeys', body.token);
    assert.equal(list.statusCode, 200);
    const { passkeys } = PasskeyListSchema.parse(list.json());
    assert.equal(passkeys.length, 1);
    assert.equal(passkeys[0]?.credentialId, credentialId);
    assert.equal(passkeys[0]?.lastUsedAt, new Date(t).toISOString());
    assert.deepEqual(passkeys[0]?.transports, ['internal', 'hybrid']);
  });

  it('a missing or mismatched userHandle fails', async () => {
    const { va } = await enrolledVoter();
    const other = await enrolledVoter();
    const o1 = await loginOptions(h.app);
    const a1 = va.getAssertion(o1.options);
    delete a1.response.userHandle;
    expectError(await loginVerify(h.app, o1.challengeId, a1), 401, 'login_failed');

    const o2 = await loginOptions(h.app);
    const a2 = va.getAssertion(o2.options);
    a2.response.userHandle = other.va.credentials[0]?.userHandle as string;
    expectError(await loginVerify(h.app, o2.challengeId, a2), 401, 'login_failed');
  });

  it('an unknown credential fails', async () => {
    // A credential created on the device but never verified by the server.
    const { code } = await newPrincipalWithCode(h);
    const options = await registerOptions(h.app, { code });
    const va = newAuthenticator();
    va.createCredential(options.options as never);
    const { challengeId, options: lo } = await loginOptions(h.app);
    expectError(await loginVerify(h.app, challengeId, va.getAssertion(lo)), 401, 'login_failed');
  });

  it('a revoked credential or a disabled principal fails', async () => {
    const revoked = await enrolledVoter();
    await withTransaction(h.pool, (client) =>
      h.auth.revokeAllPasskeys(client, { principalId: revoked.principalId, reason: 'admin' }),
    );
    const o1 = await loginOptions(h.app);
    expectError(
      await loginVerify(h.app, o1.challengeId, revoked.va.getAssertion(o1.options)),
      401,
      'login_failed',
    );

    const disabled = await enrolledVoter();
    await h.pool.query("UPDATE principals SET status = 'disabled' WHERE id = $1", [
      disabled.principalId,
    ]);
    const o2 = await loginOptions(h.app);
    expectError(
      await loginVerify(h.app, o2.challengeId, disabled.va.getAssertion(o2.options)),
      401,
      'login_failed',
    );
  });

  for (const [name, overrides] of [
    ['wrong origin', { origin: 'https://evil.example' }],
    ['wrong RP ID', { rpId: 'evil.example' }],
    ['UV off', { flags: { uv: false } }],
    ['UP off', { flags: { up: false } }],
    ['wrong ceremony type', { type: 'webauthn.create' }],
    ['another challenge', { challenge: 'A'.repeat(43) }],
    ['made in a cross-origin iframe', { crossOrigin: true }],
    ['with a topOrigin (framed)', { topOrigin: 'https://evil.example' }],
  ] as const) {
    it(`login_failed: ${name}`, async () => {
      const { va } = await enrolledVoter();
      const { challengeId, options } = await loginOptions(h.app);
      expectError(
        await loginVerify(h.app, challengeId, va.getAssertion(options, overrides)),
        401,
        'login_failed',
      );
    });
  }

  it('a tampered signature fails', async () => {
    const { va } = await enrolledVoter();
    const { challengeId, options } = await loginOptions(h.app);
    const a = va.getAssertion(options);
    const other = va.getAssertion(await loginOptions(h.app).then((o) => o.options));
    a.response.signature = other.response.signature;
    expectError(await loginVerify(h.app, challengeId, a), 401, 'login_failed');
  });

  it('counters are stored, not enforced: repeated 0 and a decreasing counter both log in', async () => {
    const zero = await enrolledVoter('zero');
    await login(h.app, zero.va);
    await login(h.app, zero.va);
    assert.equal(await signCount(zero.credentialId), 0);

    const inc = await enrolledVoter('increment');
    await login(h.app, inc.va);
    await login(h.app, inc.va);
    assert.equal(await signCount(inc.credentialId), 2);
    // A cloned authenticator would report a lower counter; it is accepted (synced passkeys).
    await h.pool.query('UPDATE passkeys SET sign_count = 100 WHERE credential_id = $1', [
      inc.credentialId,
    ]);
    await login(h.app, inc.va);
    assert.equal(await signCount(inc.credentialId), 3);
  });

  it('a login cannot be replayed (challenge_invalid), even after a failure', async () => {
    const { va } = await enrolledVoter();
    const { challengeId, options } = await loginOptions(h.app);
    const assertion = va.getAssertion(options);
    assert.equal((await loginVerify(h.app, challengeId, assertion)).statusCode, 200);
    expectError(await loginVerify(h.app, challengeId, assertion), 400, 'challenge_invalid');

    const o2 = await loginOptions(h.app);
    const bad = va.getAssertion(o2.options, { flags: { uv: false } });
    expectError(await loginVerify(h.app, o2.challengeId, bad), 401, 'login_failed');
    expectError(
      await loginVerify(h.app, o2.challengeId, va.getAssertion(o2.options)),
      400,
      'challenge_invalid',
    );
  });

  it('an expired login challenge or a register challenge is challenge_invalid', async () => {
    const { va } = await enrolledVoter();
    const { challengeId, options } = await loginOptions(h.app);
    h.clock.advance(5 * 60_000);
    expectError(
      await loginVerify(h.app, challengeId, va.getAssertion(options)),
      400,
      'challenge_invalid',
    );

    const { code } = await newPrincipalWithCode(h);
    const reg = await registerOptions(h.app, { code });
    const a = va.getAssertion({ challenge: reg.options.challenge, rpId: RP_ID });
    expectError(await loginVerify(h.app, reg.challengeId, a), 400, 'challenge_invalid');
  });

  it('a passkey of another county cannot log in here', async () => {
    const { va } = await enrolledVoter();
    const cedar = await h.makeApp({}, 'cedar');
    const { challengeId, options } = await loginOptions(cedar.app);
    expectError(
      await loginVerify(cedar.app, challengeId, va.getAssertion(options)),
      401,
      'login_failed',
    );
  });

  it('malformed bodies are bad_request', async () => {
    expectError(await post(h.app, '/login/options', { user: 'x' }), 400, 'bad_request');
    expectError(
      await post(h.app, '/login/verify', { challengeId: 'nope', response: {} }),
      400,
      'bad_request',
    );
  });

  it('rate limit: login options per client address (429 + retry-after)', async () => {
    const limited = await h.makeApp({ RATE_LIMIT_MULTIPLIER: '1' });
    for (let i = 0; i < 20; i++) {
      assert.equal((await post(limited.app, '/login/options', {})).statusCode, 200);
    }
    const res = await post(limited.app, '/login/options', {});
    expectError(res, 429, 'rate_limited');
    assert.equal(res.headers['retry-after'], '60');
    // Another client address has its own window.
    const other = await limited.app.inject({
      method: 'POST',
      url: '/login/options',
      payload: '{}',
      headers: { 'content-type': 'application/json' },
      remoteAddress: '::2',
    });
    assert.equal(other.statusCode, 200);
    h.clock.advance(60_000);
    assert.equal((await post(limited.app, '/login/options', {})).statusCode, 200);
  });

  it('expired challenges are cleaned up', async () => {
    await loginOptions(h.app);
    h.clock.advance(2 * 3_600_000);
    await loginOptions(h.app);
    const { rows } = await h.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM webauthn_challenges WHERE expires_at < $1',
      [new Date(h.clock.ms - 3_600_000)],
    );
    assert.equal(rows[0]?.n, 0);
  });
});
