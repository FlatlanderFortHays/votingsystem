// Passkey enrollment (spec 10.3, 10.6): enrollment-code and session flows, and every rejection.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { parseEnrollmentCode } from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { MAX_ACTIVE_PASSKEYS } from '../../src/auth/index.js';
import { withTransaction, type Pool } from '../../src/index.js';
import {
  boardBodies,
  createWith,
  enroll,
  expectError,
  issueCode,
  login,
  loginOptions,
  loginVerify,
  newAuthenticator,
  newPrincipalWithCode,
  post,
  registerOptions,
  registerVerify,
  RP_ID,
  setupAuth,
  type AuthHarness,
} from './helpers.js';

describe('passkey enrollment', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let h: AuthHarness;
  before(async () => {
    h = await setupAuth();
  });
  after(async () => {
    await h?.close();
  });

  const codeAttempts = async (principalId: string): Promise<number[]> => {
    const { rows } = await h.pool.query<{ attempts: number }>(
      'SELECT attempts FROM enrollment_codes WHERE principal_id = $1 ORDER BY created_at, id',
      [principalId],
    );
    return rows.map((r) => r.attempts);
  };

  it('code flow: options follow the policy, verify stores the passkey and a board entry', async () => {
    const { principalId, code } = await newPrincipalWithCode(h);
    const va = newAuthenticator();
    const options = await registerOptions(h.app, { code });
    assert.equal(options.role, 'voter');
    assert.equal(options.via, 'enrollment_code');
    const o = options.options as Record<string, unknown> & {
      rp: { id: string; name: string };
      user: { id: string; name: string; displayName: string };
    };
    assert.equal(o.rp.id, RP_ID);
    assert.equal(o.rp.name, 'VotingSystem');
    assert.match(o.user.name, /^pine-voter-[0-9a-z]{8}$/);
    assert.equal(o.user.displayName, 'Pine County voter');
    assert.equal(Buffer.from(o.user.id, 'base64url').length, 32);
    assert.equal(o.timeout, 120_000);
    assert.equal(o.attestation, 'none');
    assert.deepEqual(o.authenticatorSelection, {
      residentKey: 'required',
      userVerification: 'required',
      requireResidentKey: true,
    });
    assert.deepEqual(
      (o.pubKeyCredParams as { alg: number }[]).map((p) => p.alg),
      [-8, -7, -257],
    );
    assert.deepEqual(o.excludeCredentials, []);

    const before = await boardBodies(h.pool, 'credential_enroll');
    const res = await registerVerify(h.app, options.challengeId, createWith(va, options));
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as {
      credentialId: string;
      role: string;
      via: string;
      boardSeq: number;
    };
    assert.deepEqual(Object.keys(body).sort(), ['boardSeq', 'credentialId', 'role', 'via']);
    assert.equal(body.credentialId, va.credentials[0]?.credentialId);
    assert.equal(body.role, 'voter');
    assert.equal(body.via, 'enrollment_code');

    const entries = await boardBodies(h.pool, 'credential_enroll');
    assert.equal(entries.length, before.length + 1);
    const entry = entries.at(-1);
    assert.equal(entry?.seq, body.boardSeq);
    // Exactly the three non-PII keys: no credential id, alias or principal.
    assert.deepEqual(entry?.body, { countyId: 'pine', role: 'voter', via: 'enrollment_code' });

    const { rows } = await h.pool.query<{
      principal_id: string;
      algorithm: number;
      status: string;
      enroll_board_seq: string;
      device_type: string;
      backed_up: boolean;
      transports: string[];
    }>(
      'SELECT principal_id, algorithm, status, enroll_board_seq, device_type, backed_up, transports FROM passkeys WHERE credential_id = $1',
      [body.credentialId],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.principal_id, principalId);
    assert.equal(rows[0]?.algorithm, -7);
    assert.equal(rows[0]?.status, 'active');
    assert.equal(Number(rows[0]?.enroll_board_seq), body.boardSeq);
    assert.equal(rows[0]?.device_type, 'multiDevice');
    assert.equal(rows[0]?.backed_up, true);
    assert.deepEqual(rows[0]?.transports, ['internal', 'hybrid']);

    // Enrollment does not log in: no session exists.
    const sessions = await h.pool.query('SELECT 1 FROM sessions WHERE principal_id = $1', [
      principalId,
    ]);
    assert.equal(sessions.rowCount, 0);
  });

  it('accepts the code case-insensitively, without hyphens and with O/I/L look-alikes', async () => {
    const { code } = await newPrincipalWithCode(h);
    const sloppy = ` ${code.toLowerCase().replace(/-/g, '').replace(/0/g, 'o').replace(/1/g, 'l')} `;
    assert.equal(parseEnrollmentCode(sloppy), code.replace(/-/g, ''));
    await enroll(h.app, newAuthenticator(), sloppy);
  });

  it('a code works once', async () => {
    const { code } = await newPrincipalWithCode(h);
    await enroll(h.app, newAuthenticator(), code);
    expectError(
      await post(h.app, '/passkeys/register/options', { enrollmentCode: code }),
      400,
      'invalid_code',
    );
  });

  it('an expired code is rejected (15 minutes)', async () => {
    const { code, expiresAt } = await newPrincipalWithCode(h);
    assert.equal(expiresAt.getTime() - h.clock.ms, 15 * 60_000);
    h.clock.advance(16 * 60_000);
    expectError(
      await post(h.app, '/passkeys/register/options', { enrollmentCode: code }),
      400,
      'invalid_code',
    );
  });

  it('a code that expires between options and verify is rejected at verify', async () => {
    const { code } = await newPrincipalWithCode(h);
    const options = await registerOptions(h.app, { code });
    h.clock.advance(15 * 60_000);
    // The challenge (5 min) has expired as well; either way the ceremony fails.
    const res = await registerVerify(
      h.app,
      options.challengeId,
      createWith(newAuthenticator(), options),
    );
    assert.equal(res.statusCode, 400);
  });

  it('a code allows 5 ceremonies, then it is spent (brute force on one code)', async () => {
    const { principalId, code } = await newPrincipalWithCode(h);
    for (let i = 0; i < 5; i++) await registerOptions(h.app, { code });
    assert.deepEqual(await codeAttempts(principalId), [5]);
    expectError(
      await post(h.app, '/passkeys/register/options', { enrollmentCode: code }),
      400,
      'invalid_code',
    );
  });

  it('a failed verification counts as an attempt', async () => {
    const { principalId, code } = await newPrincipalWithCode(h);
    const options = await registerOptions(h.app, { code });
    const bad = createWith(newAuthenticator(), options, { flags: { uv: false } });
    expectError(await registerVerify(h.app, options.challengeId, bad), 400, 'registration_failed');
    assert.deepEqual(await codeAttempts(principalId), [2]);
  });

  it('a superseded code is rejected; the new one works', async () => {
    const { principalId, code: first } = await newPrincipalWithCode(h);
    const second = await issueCode(h, principalId, 'initial');
    assert.notEqual(first, second);
    expectError(
      await post(h.app, '/passkeys/register/options', { enrollmentCode: first }),
      400,
      'invalid_code',
    );
    await enroll(h.app, newAuthenticator(), second);
  });

  it('a superseded code cannot finish a ceremony it started', async () => {
    const { principalId, code } = await newPrincipalWithCode(h);
    const options = await registerOptions(h.app, { code });
    await issueCode(h, principalId, 'initial');
    expectError(
      await registerVerify(h.app, options.challengeId, createWith(newAuthenticator(), options)),
      400,
      'invalid_code',
    );
  });

  it('malformed and unknown codes are invalid_code; a bad body is bad_request', async () => {
    for (const enrollmentCode of ['nope', 'ABCD-EFGH-JKM', 'ABCD-EFGH-JKMN-P', 'UUUU-UUUU-UUUU']) {
      expectError(
        await post(h.app, '/passkeys/register/options', { enrollmentCode }),
        400,
        'invalid_code',
      );
    }
    expectError(
      await post(h.app, '/passkeys/register/options', { enrollmentCode: 'ABCD-EFGH-JKMN' }),
      400,
      'invalid_code',
    );
    expectError(
      await post(h.app, '/passkeys/register/options', { enrollmentCode: 5 }),
      400,
      'bad_request',
    );
    expectError(await post(h.app, '/passkeys/register/options', { foo: 1 }), 400, 'bad_request');
  });

  it('a code of another county is invalid here', async () => {
    const cedar = await h.makeApp({}, 'cedar');
    const { code } = await newPrincipalWithCode(h); // a pine principal
    expectError(
      await post(cedar.app, '/passkeys/register/options', { enrollmentCode: code }),
      400,
      'invalid_code',
    );
  });

  for (const [name, overrides] of [
    ['wrong origin', { origin: 'https://evil.example' }],
    ['wrong RP ID', { rpId: 'evil.example' }],
    ['UV off', { flags: { uv: false } }],
    ['UP off', { flags: { up: false } }],
    ['wrong ceremony type', { type: 'webauthn.get' }],
    ['another challenge', { challenge: 'A'.repeat(43) }],
    ['made in a cross-origin iframe', { crossOrigin: true }],
    ['with a topOrigin (framed)', { topOrigin: 'https://evil.example' }],
  ] as const) {
    it(`registration_failed: ${name} (S08-style binding)`, async () => {
      const { code } = await newPrincipalWithCode(h);
      const options = await registerOptions(h.app, { code });
      const response = createWith(newAuthenticator(), options, overrides);
      expectError(
        await registerVerify(h.app, options.challengeId, response),
        400,
        'registration_failed',
      );
      const { rows } = await h.pool.query('SELECT 1 FROM passkeys WHERE credential_id = $1', [
        response.id,
      ]);
      assert.equal(rows.length, 0);
    });
  }

  it('a verify cannot be replayed (S07-style), even after a failure', async () => {
    const { code } = await newPrincipalWithCode(h);
    const va = newAuthenticator();
    const options = await registerOptions(h.app, { code });
    const response = createWith(va, options);
    assert.equal((await registerVerify(h.app, options.challengeId, response)).statusCode, 200);
    expectError(
      await registerVerify(h.app, options.challengeId, response),
      400,
      'challenge_invalid',
    );

    const second = await newPrincipalWithCode(h);
    const o2 = await registerOptions(h.app, { code: second.code });
    const bad = createWith(newAuthenticator(), o2, { flags: { uv: false } });
    expectError(await registerVerify(h.app, o2.challengeId, bad), 400, 'registration_failed');
    const good = createWith(newAuthenticator(), o2);
    expectError(await registerVerify(h.app, o2.challengeId, good), 400, 'challenge_invalid');
  });

  it('an expired challenge is rejected (5 minutes)', async () => {
    const { code } = await newPrincipalWithCode(h);
    const options = await registerOptions(h.app, { code });
    h.clock.advance(5 * 60_000);
    expectError(
      await registerVerify(h.app, options.challengeId, createWith(newAuthenticator(), options)),
      400,
      'challenge_invalid',
    );
  });

  it('a login challenge or an unknown id cannot be used to register', async () => {
    const { code } = await newPrincipalWithCode(h);
    const options = await registerOptions(h.app, { code });
    const response = createWith(newAuthenticator(), options);
    const { challengeId } = await loginOptions(h.app);
    expectError(await registerVerify(h.app, challengeId, response), 400, 'challenge_invalid');
    expectError(
      await registerVerify(h.app, '00000000-0000-4000-8000-000000000000', response),
      400,
      'challenge_invalid',
    );
  });

  it('the same credential cannot be registered twice (credential_exists)', async () => {
    const va = newAuthenticator();
    const first = await newPrincipalWithCode(h);
    const enrolled = await enroll(h.app, va, first.code);
    const entriesBefore = (await boardBodies(h.pool, 'credential_enroll')).length;

    const other = await newPrincipalWithCode(h);
    const options = await registerOptions(h.app, { code: other.code });
    const response = createWith(va, options, { reuseCredentialId: enrolled.credentialId });
    expectError(
      await registerVerify(h.app, options.challengeId, response),
      409,
      'credential_exists',
    );
    // Rolled back with its board entry, and the code is still unused.
    assert.equal((await boardBodies(h.pool, 'credential_enroll')).length, entriesBefore);
    const { rows } = await h.pool.query<{ used_at: Date | null }>(
      'SELECT used_at FROM enrollment_codes WHERE principal_id = $1',
      [other.principalId],
    );
    assert.equal(rows[0]?.used_at, null);
  });

  it('session flow: a logged-in voter adds a passkey from another device', async () => {
    const { principalId, code } = await newPrincipalWithCode(h);
    const phone = newAuthenticator();
    const first = await enroll(h.app, phone, code);
    const { token } = await login(h.app, phone);

    const options = await registerOptions(h.app, { token });
    assert.equal(options.via, 'session');
    assert.equal(options.role, 'voter');
    assert.deepEqual(
      (options.options.excludeCredentials as { id: string }[]).map((c) => c.id),
      [first.credentialId],
    );
    // The same device refuses (its credential is excluded), like a browser would.
    assert.throws(() => createWith(phone, options), { name: 'InvalidStateError' });

    const laptop = newAuthenticator();
    const response = createWith(laptop, options);
    // The verify must come from the session that started it.
    expectError(await registerVerify(h.app, options.challengeId, response), 401, 'unauthenticated');

    const o2 = await registerOptions(h.app, { token });
    const other = await newPrincipalWithCode(h);
    const otherVa = newAuthenticator();
    await enroll(h.app, otherVa, other.code);
    const otherToken = (await login(h.app, otherVa)).token;
    expectError(
      await registerVerify(h.app, o2.challengeId, createWith(laptop, o2), otherToken),
      401,
      'unauthenticated',
    );

    const o3 = await registerOptions(h.app, { token });
    const res = await registerVerify(h.app, o3.challengeId, createWith(laptop, o3), token);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal((res.json() as { via: string }).via, 'session');
    const last = (await boardBodies(h.pool, 'credential_enroll')).at(-1);
    assert.deepEqual(last?.body, { countyId: 'pine', role: 'voter', via: 'session' });

    const count = await h.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM passkeys WHERE principal_id = $1 AND status = 'active'",
      [principalId],
    );
    assert.equal(count.rows[0]?.n, 2);
    // Both passkeys log in.
    await login(h.app, phone);
    await login(h.app, laptop);
  });

  it('a recovery that commits during a session-flow verify wins: no passkey is added', async () => {
    const { principalId, code } = await newPrincipalWithCode(h);
    const phone = newAuthenticator();
    await enroll(h.app, phone, code);
    const { token } = await login(h.app, phone); // e.g. a stolen session

    // An app whose next pooled transaction (verify's transaction 2, after the session check)
    // waits until the registrar's recovery has committed.
    let beforeConnect: (() => Promise<void>) | null = null;
    const gated = new Proxy(h.pool, {
      get(target, prop) {
        if (prop === 'connect') {
          return async () => {
            const hook = beforeConnect;
            beforeConnect = null;
            if (hook !== null) await hook();
            return target.connect();
          };
        }
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as Pool;
    const thief = await h.makeApp({}, 'pine', gated);
    const options = await registerOptions(thief.app, { token });
    let recovered = false;
    beforeConnect = async () => {
      await withTransaction(h.pool, (client) =>
        h.auth.revokeAllPasskeys(client, { principalId, reason: 'recovery' }),
      );
      recovered = true;
    };
    const laptop = newAuthenticator();
    expectError(
      await registerVerify(thief.app, options.challengeId, createWith(laptop, options), token),
      401,
      'session_expired',
    );
    assert.equal(recovered, true);
    const active = await h.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM passkeys WHERE principal_id = $1 AND status = 'active'",
      [principalId],
    );
    assert.equal(active.rows[0]?.n, 0);
    const { challengeId, options: lo } = await loginOptions(h.app);
    expectError(
      await loginVerify(h.app, challengeId, laptop.getAssertion(lo)),
      401,
      'login_failed',
    );
  });

  it('one outstanding register challenge per session and per code (no stockpiling)', async () => {
    const { principalId, code } = await newPrincipalWithCode(h);
    const phone = newAuthenticator();
    await enroll(h.app, phone, code);
    const { token } = await login(h.app, phone);
    const open = async (): Promise<number> => {
      const { rows } = await h.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM webauthn_challenges
          WHERE principal_id = $1 AND flow = 'register' AND used_at IS NULL`,
        [principalId],
      );
      return rows[0]?.n ?? -1;
    };
    const first = await registerOptions(h.app, { token });
    for (let i = 0; i < 20; i++) await registerOptions(h.app, { token });
    const last = await registerOptions(h.app, { token });
    assert.equal(await open(), 1);
    const laptop = newAuthenticator();
    expectError(
      await registerVerify(h.app, first.challengeId, createWith(laptop, first), token),
      400,
      'challenge_invalid',
    );
    const res = await registerVerify(h.app, last.challengeId, createWith(laptop, last), token);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(await open(), 0);

    // The code flow likewise keeps only the newest challenge of a code.
    const recovery = await issueCode(h, principalId, 'recovery');
    const c1 = await registerOptions(h.app, { code: recovery });
    const c2 = await registerOptions(h.app, { code: recovery });
    assert.equal(await open(), 1);
    const tablet = newAuthenticator();
    expectError(
      await registerVerify(h.app, c1.challengeId, createWith(tablet, c1)),
      400,
      'challenge_invalid',
    );
    const ok = await registerVerify(h.app, c2.challengeId, createWith(tablet, c2));
    assert.equal(ok.statusCode, 200, ok.body);
  });

  it('the session flow needs a session', async () => {
    expectError(await post(h.app, '/passkeys/register/options', {}), 401, 'unauthenticated');
    expectError(
      await post(h.app, '/passkeys/register/options', {}, 'A'.repeat(43)),
      401,
      'unauthenticated',
    );
  });

  it(`at most ${MAX_ACTIVE_PASSKEYS} active passkeys per principal`, async () => {
    const { principalId, code } = await newPrincipalWithCode(h);
    const first = newAuthenticator();
    await enroll(h.app, first, code);
    const { token } = await login(h.app, first);
    for (let i = 1; i < MAX_ACTIVE_PASSKEYS; i++) {
      const options = await registerOptions(h.app, { token });
      const res = await registerVerify(
        h.app,
        options.challengeId,
        createWith(newAuthenticator(), options),
        token,
      );
      assert.equal(res.statusCode, 200, res.body);
    }
    expectError(
      await post(h.app, '/passkeys/register/options', {}, token),
      409,
      'too_many_passkeys',
    );
    const recovery = await issueCode(h, principalId, 'recovery');
    expectError(
      await post(h.app, '/passkeys/register/options', { enrollmentCode: recovery }),
      409,
      'too_many_passkeys',
    );
  });

  it('registrars enroll with a bootstrap code (via bootstrap_code)', async () => {
    const { code } = await newPrincipalWithCode(h, 'registrar');
    const options = await registerOptions(h.app, { code });
    assert.equal(options.role, 'registrar');
    assert.equal(options.via, 'bootstrap_code');
    assert.match((options.options.user as { name: string }).name, /^pine-registrar-[0-9a-z]{8}$/);
    const res = await registerVerify(
      h.app,
      options.challengeId,
      createWith(newAuthenticator(), options),
    );
    assert.equal(res.statusCode, 200, res.body);
    const last = (await boardBodies(h.pool, 'credential_enroll')).at(-1);
    assert.deepEqual(last?.body, { countyId: 'pine', role: 'registrar', via: 'bootstrap_code' });
  });

  it('rate limit: enrollment-code options per client address (429 + retry-after)', async () => {
    const limited = await h.makeApp({ RATE_LIMIT_MULTIPLIER: '1' });
    for (let i = 0; i < 10; i++) {
      expectError(
        await post(limited.app, '/passkeys/register/options', { enrollmentCode: 'ABCD-EFGH-JKMN' }),
        400,
        'invalid_code',
      );
    }
    const res = await post(limited.app, '/passkeys/register/options', {
      enrollmentCode: 'ABCD-EFGH-JKMN',
    });
    expectError(res, 429, 'rate_limited');
    assert.equal(res.headers['retry-after'], '600');
    h.clock.advance(60_000);
    const later = await post(limited.app, '/passkeys/register/options', {
      enrollmentCode: 'ABCD-EFGH-JKMN',
    });
    expectError(later, 429, 'rate_limited');
    assert.equal(later.headers['retry-after'], '540');
    h.clock.advance(540_000);
    expectError(
      await post(limited.app, '/passkeys/register/options', { enrollmentCode: 'ABCD-EFGH-JKMN' }),
      400,
      'invalid_code',
    );
  });
});
