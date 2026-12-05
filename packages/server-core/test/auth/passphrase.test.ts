// The enrollment passphrase (DESIGN 6; passphrase spec 5.4, 5.5): the challenge route, the proof
// check inside the code flow of /passkeys/register/options, wrong-passphrase counting and
// cancellation, concurrency, long codes, and logs without secrets.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { b64uToBytes, bytesToB64u, ed25519PublicKey, equalBytes } from '@vs/crypto/ledger';
import { passphraseKeyFor, provePassphrase } from '@vs/crypto/passphrase';
import {
  PASSPHRASE_CHALLENGE_FORMAT,
  PASSPHRASE_KDF,
  PASSPHRASE_MISMATCH_MESSAGE,
  PasskeyRegisterOptionsResponseSchema,
  PassphraseChallengeResponseSchema,
  parseEnrollmentCode,
  type PassphraseKdf,
} from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import {
  hashProofChallenge,
  insertPassphraseKey,
  MAILED_CODE_TTL_MS,
  type EnrollmentCodeCancelled,
} from '../../src/auth/index.js';
import { withTransaction } from '../../src/index.js';
import {
  boardBodies,
  createWith,
  enrollWithPassphrase,
  expectError,
  login,
  newAuthenticator,
  newPassphraseKey,
  newPrincipalWithCode,
  newPrincipalWithPassphraseCode,
  optionsWithProof,
  passphraseChallenge,
  passphraseChallengeRequest,
  post,
  proveWith,
  registerOptions,
  registerVerify,
  requiredChallenge,
  setupAuth,
  type AuthHarness,
} from './helpers.js';

const LONG_CODE_RE =
  /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

describe('enrollment passphrase', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let h: AuthHarness;
  const cancelled: EnrollmentCodeCancelled[] = [];
  /** 'sql': the hook's statement fails (the transaction is aborted), then it throws (review PP-4). */
  let hookMode: 'ok' | 'sql' = 'ok';
  const afterCommits: string[] = [];

  before(async () => {
    h = await setupAuth({
      hooks: {
        async onEnrollmentCodeCancelled(client, event) {
          // Runs inside the cancelling transaction: the code is already superseded there.
          const { rows } = await client.query<{ superseded: boolean }>(
            'SELECT superseded_at IS NOT NULL AS superseded FROM enrollment_codes WHERE id = $1',
            [event.codeId],
          );
          assert.equal(rows[0]?.superseded, true);
          if (hookMode === 'sql') await client.query('SELECT 1 / 0');
          cancelled.push(event);
          return () => afterCommits.push(event.codeId);
        },
      },
    });
  });
  after(async () => {
    await h?.close();
  });

  const codeRow = async (
    principalId: string,
  ): Promise<{
    id: string;
    attempts: number;
    proof_failures: number;
    superseded_at: Date | null;
    used_at: Date | null;
  }> => {
    const { rows } = await h.pool.query<{
      id: string;
      attempts: number;
      proof_failures: number;
      superseded_at: Date | null;
      used_at: Date | null;
    }>(
      `SELECT id, attempts, proof_failures, superseded_at, used_at FROM enrollment_codes
        WHERE principal_id = $1 ORDER BY created_at DESC, id LIMIT 1`,
      [principalId],
    );
    const row = rows[0];
    assert.ok(row);
    return row;
  };
  const proofRows = async (
    codeId: string,
  ): Promise<{ id: string; challenge_hash: Buffer; used_at: Date | null; ttl: number }[]> => {
    const { rows } = await h.pool.query<{
      id: string;
      challenge_hash: Buffer;
      used_at: Date | null;
      ttl: number;
    }>(
      `SELECT id, challenge_hash, used_at,
              (extract(epoch FROM expires_at - created_at) * 1000)::int AS ttl
         FROM enrollment_proof_challenges WHERE enrollment_code_id = $1 ORDER BY created_at, id`,
      [codeId],
    );
    return rows;
  };
  const registerChallenges = async (codeId: string): Promise<number> => {
    const { rows } = await h.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM webauthn_challenges WHERE enrollment_code_id = $1',
      [codeId],
    );
    return rows[0]?.n ?? 0;
  };

  // ---- the challenge route ----

  it('challenge: an invalid code is refused without releasing anything', async () => {
    for (const enrollmentCode of [
      'ABCD-EFGH-JKMN-PQRS', // well-formed, unknown
      'ABCD-EFGH-JKMN', // well-formed, unknown
      'ABCD-EFGH-JKMN-P', // 13 characters
      'not a code',
    ]) {
      const res = await passphraseChallengeRequest(h.app, enrollmentCode);
      expectError(res, 400, 'invalid_code');
      assert.deepEqual(Object.keys(res.json() as object).sort(), ['error', 'message']);
    }
    expectError(
      await post(h.app, '/passkeys/register/passphrase-challenge', { code: 'x' }),
      400,
      'bad_request',
    );
    expectError(
      await post(h.app, '/passkeys/register/passphrase-challenge', {
        enrollmentCode: 'ABCD-EFGH-JKMN',
        extra: true,
      }),
      400,
      'bad_request',
    );
  });

  it('challenge: a code without a key answers passphraseRequired false and writes nothing', async () => {
    const { principalId, code } = await newPrincipalWithCode(h);
    const answer = await passphraseChallenge(h.app, code);
    assert.deepEqual(answer, {
      format: PASSPHRASE_CHALLENGE_FORMAT,
      countyId: 'pine',
      passphraseRequired: false,
    });
    const row = await codeRow(principalId);
    assert.deepEqual(await proofRows(row.id), []);
    assert.equal(row.attempts, 0);
  });

  it('challenge: a keyed code gets the salt and a fresh challenge, stored only as its hash', async () => {
    const { principalId, code, salt } = await newPrincipalWithPassphraseCode(h);
    const first = await requiredChallenge(h.app, code);
    assert.equal(first.format, PASSPHRASE_CHALLENGE_FORMAT);
    assert.equal(first.countyId, 'pine');
    assert.deepEqual(first.kdf, { ...PASSPHRASE_KDF, salt });
    assert.equal(Date.parse(first.expiresAt), h.clock.ms + 120_000);
    const row = await codeRow(principalId);
    const stored = await proofRows(row.id);
    assert.equal(stored.length, 1);
    assert.equal(stored[0]?.id, first.challengeId);
    assert.equal(stored[0]?.ttl, 120_000);
    const bytes = b64uToBytes(first.challenge, 32);
    assert.ok(
      equalBytes(Uint8Array.from(stored[0]?.challenge_hash ?? []), hashProofChallenge(bytes)),
    );
    assert.ok(!equalBytes(Uint8Array.from(stored[0]?.challenge_hash ?? []), bytes));
    // A second request replaces the open one: at most one open challenge per code.
    const second = await requiredChallenge(h.app, code);
    assert.notEqual(second.challengeId, first.challengeId);
    assert.deepEqual(
      (await proofRows(row.id)).map((r) => r.id),
      [second.challengeId],
    );
    // The challenge route never counts an attempt.
    assert.equal((await codeRow(principalId)).attempts, 0);
  });

  it('challenge: expired, used, superseded and out-of-attempts codes release no salt', async () => {
    const expired = await newPrincipalWithPassphraseCode(h);
    const used = await newPrincipalWithPassphraseCode(h);
    const superseded = await newPrincipalWithPassphraseCode(h);
    const tired = await newPrincipalWithPassphraseCode(h);
    await enrollWithPassphrase(h.app, newAuthenticator(), used.code, used.seed);
    await withTransaction(h.pool, (client) =>
      h.auth.supersedeEnrollmentCodes(client, { principalId: superseded.principalId }),
    );
    await h.pool.query('UPDATE enrollment_codes SET attempts = 5 WHERE principal_id = $1', [
      tired.principalId,
    ]);
    const before = h.clock.ms;
    h.clock.ms = expired.expiresAt.getTime();
    const res = await passphraseChallengeRequest(h.app, expired.code);
    h.clock.ms = before;
    expectError(res, 400, 'invalid_code');
    assert.ok(!res.body.includes(expired.salt));
    for (const c of [used, superseded, tired]) {
      const r = await passphraseChallengeRequest(h.app, c.code);
      expectError(r, 400, 'invalid_code');
      assert.ok(!r.body.includes(c.salt));
    }
  });

  // ---- options with a proof ----

  it('options: a keyed code without a proof -> passphrase_required, nothing written', async () => {
    const { principalId, code } = await newPrincipalWithPassphraseCode(h);
    await requiredChallenge(h.app, code);
    const res = await optionsWithProof(h.app, code);
    expectError(res, 400, 'passphrase_required');
    assert.equal(
      (res.json() as { message: string }).message,
      'this code needs the passphrase chosen at registration',
    );
    const row = await codeRow(principalId);
    assert.equal(row.attempts, 0);
    assert.equal(row.proof_failures, 0);
    assert.equal(await registerChallenges(row.id), 0);
    // The open proof challenge is untouched and still works.
    const stored = await proofRows(row.id);
    assert.equal(stored[0]?.used_at, null);
  });

  it('options: the right proof starts the ceremony; verify enrolls; login works', async () => {
    const { principalId, code, seed } = await newPrincipalWithPassphraseCode(h);
    const va = newAuthenticator();
    const challenge = await requiredChallenge(h.app, code);
    const res = await optionsWithProof(h.app, code, proveWith(seed, challenge, code));
    assert.equal(res.statusCode, 200, res.body);
    const options = PasskeyRegisterOptionsResponseSchema.parse(res.json());
    assert.equal(options.role, 'voter');
    assert.equal(options.via, 'enrollment_code');
    const row = await codeRow(principalId);
    assert.equal(row.attempts, 1);
    assert.equal(row.proof_failures, 0);
    assert.equal((await proofRows(row.id))[0]?.used_at?.getTime(), h.clock.ms);
    const verified = await registerVerify(h.app, options.challengeId, createWith(va, options));
    assert.equal(verified.statusCode, 200, verified.body);
    const last = (await boardBodies(h.pool, 'credential_enroll')).at(-1);
    assert.deepEqual(last?.body, { countyId: 'pine', role: 'voter', via: 'enrollment_code' });
    assert.notEqual((await codeRow(principalId)).used_at, null);
    assert.equal((await login(h.app, va)).session.role, 'voter');
  });

  it('options: a replayed proof -> passphrase_challenge_invalid (the challenge is spent)', async () => {
    const { principalId, code, seed } = await newPrincipalWithPassphraseCode(h);
    const challenge = await requiredChallenge(h.app, code);
    const proof = proveWith(seed, challenge, code);
    assert.equal((await optionsWithProof(h.app, code, proof)).statusCode, 200);
    const replay = await optionsWithProof(h.app, code, proof);
    expectError(replay, 400, 'passphrase_challenge_invalid');
    const row = await codeRow(principalId);
    assert.equal(row.proof_failures, 0); // not a wrong passphrase
    assert.equal(row.attempts, 1);
  });

  it("options: code A's challenge sent with code B -> passphrase_challenge_invalid, A untouched", async () => {
    const a = await newPrincipalWithPassphraseCode(h);
    const b = await newPrincipalWithPassphraseCode(h);
    const challengeA = await requiredChallenge(h.app, a.code);
    await requiredChallenge(h.app, b.code);
    // Signed by B's key for B's code, but over A's challenge.
    const res = await optionsWithProof(h.app, b.code, proveWith(b.seed, challengeA, b.code));
    expectError(res, 400, 'passphrase_challenge_invalid');
    const rowA = await codeRow(a.principalId);
    assert.equal((await proofRows(rowA.id))[0]?.used_at, null);
    assert.equal((await codeRow(b.principalId)).proof_failures, 0);
    // A's challenge still enrolls A.
    const ok = await optionsWithProof(h.app, a.code, proveWith(a.seed, challengeA, a.code));
    assert.equal(ok.statusCode, 200, ok.body);
  });

  it("options: a signature made for code A on B's challenge -> passphrase_mismatch, counted", async () => {
    const a = await newPrincipalWithPassphraseCode(h);
    const b = await newPrincipalWithPassphraseCode(h);
    const challengeB = await requiredChallenge(h.app, b.code);
    // B's own key, B's challenge, but the payload binds code A.
    const res = await optionsWithProof(h.app, b.code, proveWith(b.seed, challengeB, a.code));
    expectError(res, 400, 'passphrase_mismatch');
    assert.equal((res.json() as { message: string }).message, PASSPHRASE_MISMATCH_MESSAGE);
    assert.equal((await codeRow(b.principalId)).proof_failures, 1);
    assert.equal((await codeRow(a.principalId)).proof_failures, 0);
  });

  it('options: tampered challenge bytes or an expired challenge -> passphrase_challenge_invalid', async () => {
    const { principalId, code, seed } = await newPrincipalWithPassphraseCode(h);
    const challenge = await requiredChallenge(h.app, code);
    const proof = proveWith(seed, challenge, code);
    const bytes = b64uToBytes(challenge.challenge, 32);
    bytes[0] = (bytes[0] ?? 0) ^ 1;
    const tampered = await optionsWithProof(h.app, code, {
      ...proof,
      challenge: bytesToB64u(bytes),
    });
    expectError(tampered, 400, 'passphrase_challenge_invalid');
    // The presented challenge of this code is spent: the honest proof now fails too.
    expectError(await optionsWithProof(h.app, code, proof), 400, 'passphrase_challenge_invalid');

    const fresh = await requiredChallenge(h.app, code);
    h.clock.advance(120_000);
    expectError(
      await optionsWithProof(h.app, code, proveWith(seed, fresh, code)),
      400,
      'passphrase_challenge_invalid',
    );
    const row = await codeRow(principalId);
    assert.equal(row.proof_failures, 0);
    assert.equal(row.attempts, 0);
    assert.equal(await registerChallenges(row.id), 0);
  });

  it('options: a code without a key ignores any proof it is sent', async () => {
    const { code } = await newPrincipalWithCode(h);
    const res = await optionsWithProof(h.app, code, {
      challengeId: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b',
      challenge: bytesToB64u(new Uint8Array(32)),
      signature: bytesToB64u(new Uint8Array(64)),
    });
    assert.equal(res.statusCode, 200, res.body);
    // And the plain body still works exactly as before.
    const again = await newPrincipalWithCode(h);
    assert.equal((await registerOptions(h.app, { code: again.code })).role, 'voter');
  });

  it('five wrong proofs cancel the code: same answer each time, hook once, then invalid_code', async () => {
    cancelled.length = 0;
    const { principalId, code, keyId, salt } = await newPrincipalWithPassphraseCode(h);
    const wrongSeed = new Uint8Array(32).fill(7); // another "passphrase"
    const answers: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const challenge = await requiredChallenge(h.app, code);
      const res = await optionsWithProof(h.app, code, proveWith(wrongSeed, challenge, code));
      expectError(res, 400, 'passphrase_mismatch');
      answers.push(res.body);
      const row = await codeRow(principalId);
      assert.equal(row.proof_failures, i);
      assert.equal(row.attempts, 0); // wrong proofs never spend a ceremony
      assert.equal(row.superseded_at === null, i < 5);
      assert.equal(await registerChallenges(row.id), 0);
    }
    assert.equal(new Set(answers).size, 1, 'every wrong proof gets the same answer');
    assert.equal(cancelled.length, 1);
    const row = await codeRow(principalId);
    assert.deepEqual(cancelled[0], {
      codeId: row.id,
      principalId,
      passphraseKeyId: keyId,
      reason: 'passphrase_failures',
      at: new Date(h.clock.ms),
    });
    const sixth = await passphraseChallengeRequest(h.app, code);
    expectError(sixth, 400, 'invalid_code');
    assert.ok(!sixth.body.includes(salt));
    expectError(await optionsWithProof(h.app, code), 400, 'invalid_code');
    assert.equal((await codeRow(principalId)).proof_failures, 5);
    // A new code for the same key works with the right passphrase.
    const renewed = await withTransaction(h.pool, (client) =>
      h.auth.issueEnrollmentCode(client, {
        principalId,
        purpose: 'initial',
        passphraseKeyId: keyId,
      }),
    );
    assert.match(renewed.code, LONG_CODE_RE);
    assert.deepEqual(afterCommits.slice(-1), [row.id], "the hook's after-commit step ran");
  });

  it('a failing hook never undoes the fifth count or the cancellation (review PP-4)', async () => {
    cancelled.length = 0;
    afterCommits.length = 0;
    const logStart = h.logs.length;
    hookMode = 'sql';
    try {
      const { principalId, code } = await newPrincipalWithPassphraseCode(h);
      const wrongSeed = new Uint8Array(32).fill(8);
      for (let i = 1; i <= 5; i++) {
        const challenge = await requiredChallenge(h.app, code);
        const res = await optionsWithProof(h.app, code, proveWith(wrongSeed, challenge, code));
        expectError(res, 400, 'passphrase_mismatch'); // never a 500
      }
      const row = await codeRow(principalId);
      assert.equal(row.proof_failures, 5);
      assert.ok(row.superseded_at !== null, 'the code is cancelled');
      assert.equal(cancelled.length, 0, "the hook's own work was rolled back");
      assert.deepEqual(afterCommits, [], 'no after-commit step for a rolled-back hook');
      expectError(await passphraseChallengeRequest(h.app, code), 400, 'invalid_code');
      const lines = h.logs.slice(logStart).map((l) => [l.level, l.message, l.data]);
      assert.deepEqual(
        lines.filter(([level]) => level !== 'info'),
        [
          ['warn', 'enrollment code cancelled after wrong passphrases', { role: 'voter' }],
          ['error', 'enrollment code cancelled, but its record hook failed', { role: 'voter' }],
        ],
      );
    } finally {
      hookMode = 'ok';
    }
  });

  it('a register challenge for a passphrase code exists only after a verified proof', async () => {
    const { principalId, code, seed } = await newPrincipalWithPassphraseCode(h);
    const row = await codeRow(principalId);
    await optionsWithProof(h.app, code); // passphrase_required
    const c1 = await requiredChallenge(h.app, code);
    await optionsWithProof(h.app, code, proveWith(new Uint8Array(32).fill(9), c1, code));
    await optionsWithProof(h.app, code, proveWith(seed, c1, code)); // spent challenge
    assert.equal(await registerChallenges(row.id), 0);
    const c2 = await requiredChallenge(h.app, code);
    assert.equal((await optionsWithProof(h.app, code, proveWith(seed, c2, code))).statusCode, 200);
    assert.equal(await registerChallenges(row.id), 1);
  });

  // ---- concurrency ----

  it('concurrency: parallel wrong proofs are counted exactly and never pass 5', async () => {
    const { principalId, code } = await newPrincipalWithPassphraseCode(h);
    const wrongSeed = new Uint8Array(32).fill(3);
    const results = await Promise.all(
      Array.from({ length: 8 }, async () => {
        const res = await passphraseChallengeRequest(h.app, code);
        if (res.statusCode !== 200) return (res.json() as { error: string }).error;
        const challenge = PassphraseChallengeResponseSchema.parse(res.json());
        if (!challenge.passphraseRequired) return 'not_required';
        const opt = await optionsWithProof(h.app, code, proveWith(wrongSeed, challenge, code));
        return (opt.json() as { error: string }).error;
      }),
    );
    const mismatches = results.filter((e) => e === 'passphrase_mismatch').length;
    for (const e of results) {
      assert.ok(
        ['passphrase_mismatch', 'passphrase_challenge_invalid', 'invalid_code'].includes(e),
        e,
      );
    }
    const row = await codeRow(principalId);
    assert.equal(row.proof_failures, mismatches);
    assert.ok(row.proof_failures <= 5);
    assert.equal(row.attempts, 0);
  });

  it('concurrency: two parallel options with one valid proof -> exactly one WebAuthn challenge', async () => {
    const { principalId, code, seed } = await newPrincipalWithPassphraseCode(h);
    const challenge = await requiredChallenge(h.app, code);
    const proof = proveWith(seed, challenge, code);
    const [r1, r2] = await Promise.all([
      optionsWithProof(h.app, code, proof),
      optionsWithProof(h.app, code, proof),
    ]);
    const codes = [r1.statusCode, r2.statusCode].sort();
    assert.deepEqual(codes, [200, 400]);
    const failed = r1.statusCode === 400 ? r1 : r2;
    expectError(failed, 400, 'passphrase_challenge_invalid');
    const row = await codeRow(principalId);
    assert.equal(await registerChallenges(row.id), 1);
    assert.equal(row.attempts, 1);
  });

  // ---- long codes ----

  it('a code bound to a key has 16 characters and lives 14 days; staff purposes refuse a key', async () => {
    const { code, expiresAt } = await newPrincipalWithPassphraseCode(h);
    assert.match(code, LONG_CODE_RE);
    assert.equal(MAILED_CODE_TTL_MS, 14 * 86_400_000);
    assert.equal(expiresAt.getTime(), h.clock.ms + MAILED_CODE_TTL_MS);
    const recovery = await newPrincipalWithPassphraseCode(h, 'recovery');
    assert.match(recovery.code, LONG_CODE_RE);
    // Without a key: 12 characters and the env TTL (15 minutes), as before.
    const plain = await newPrincipalWithCode(h);
    assert.equal(parseEnrollmentCode(plain.code)?.length, 12);
    assert.equal(plain.expiresAt.getTime(), h.clock.ms + 15 * 60_000);

    const { keyId } = await newPassphraseKey(h);
    await assert.rejects(
      withTransaction(h.pool, async (client) => {
        const { principalId } = await h.auth.createPrincipal(client, { role: 'registrar' });
        return h.auth.issueEnrollmentCode(client, {
          principalId,
          purpose: 'registrar_bootstrap',
          passphraseKeyId: keyId,
        });
      }),
      /cannot need a passphrase/,
    );
  });

  it('the real KDF: a key derived from a passphrase enrolls with it, and only with it', async () => {
    // Minimum parameters to keep the test quick; the website always uses PASSPHRASE_KDF.
    const params = { ...PASSPHRASE_KDF, memoryKiB: 19456, iterations: 2 };
    const saltBytes = new Uint8Array(16).fill(5);
    const kdf: PassphraseKdf = { ...params, salt: bytesToB64u(saltBytes) };
    const publicKey = await passphraseKeyFor('correct horse battery staple', saltBytes, params);
    const keyId = await withTransaction(h.pool, (client) =>
      insertPassphraseKey(client, { publicKey, kdf, now: h.clock.now() }),
    );
    const { principalId, code } = await withTransaction(h.pool, async (client) => {
      const p = await h.auth.createPrincipal(client, { role: 'voter' });
      const issued = await h.auth.issueEnrollmentCode(client, {
        principalId: p.principalId,
        purpose: 'initial',
        passphraseKeyId: keyId,
      });
      return { principalId: p.principalId, code: issued.code };
    });
    const prove = async (passphrase: string) => {
      const challenge = await requiredChallenge(h.app, code);
      assert.deepEqual(challenge.kdf, kdf);
      const { salt: s, ...p } = challenge.kdf;
      const signature = await provePassphrase(passphrase, b64uToBytes(s, 16), p, {
        countyId: challenge.countyId,
        challengeId: challenge.challengeId,
        challenge: b64uToBytes(challenge.challenge, 32),
        expiresAtMs: Date.parse(challenge.expiresAt),
        canonicalCode: parseEnrollmentCode(code) ?? '',
      });
      return optionsWithProof(h.app, code, {
        challengeId: challenge.challengeId,
        challenge: challenge.challenge,
        signature: bytesToB64u(signature),
      });
    };
    expectError(await prove('Correct horse battery staple'), 400, 'passphrase_mismatch');
    // Normalization: extra spaces don't matter.
    const ok = await prove('  correct   horse battery staple ');
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal((await codeRow(principalId)).proof_failures, 1);
  });

  // ---- rate limit and logs ----

  it('rate limit: the challenge shares the enrollment-code budget with options', async () => {
    const limited = await h.makeApp({ RATE_LIMIT_MULTIPLIER: '1' });
    for (let i = 0; i < 5; i++) {
      expectError(
        await passphraseChallengeRequest(limited.app, 'ABCD-EFGH-JKMN'),
        400,
        'invalid_code',
      );
      expectError(
        await post(limited.app, '/passkeys/register/options', { enrollmentCode: 'ABCD-EFGH-JKMN' }),
        400,
        'invalid_code',
      );
    }
    expectError(
      await passphraseChallengeRequest(limited.app, 'ABCD-EFGH-JKMN'),
      429,
      'rate_limited',
    );
    expectError(
      await post(limited.app, '/passkeys/register/options', { enrollmentCode: 'ABCD-EFGH-JKMN' }),
      429,
      'rate_limited',
    );
    h.clock.advance(600_000);
  });

  it('logs carry no code, challenge, salt, key or signature', async () => {
    h.logs.length = 0;
    cancelled.length = 0;
    const c = await newPrincipalWithPassphraseCode(h);
    const secrets: string[] = [c.code, parseEnrollmentCode(c.code) ?? '', c.salt, c.keyId];
    secrets.push(bytesToB64u(ed25519PublicKey(c.seed)), bytesToB64u(c.seed));
    const wrongSeed = new Uint8Array(32).fill(11);
    for (let i = 0; i < 5; i++) {
      const challenge = await requiredChallenge(h.app, c.code);
      const proof = proveWith(wrongSeed, challenge, c.code);
      secrets.push(challenge.challenge, challenge.challengeId, proof.signature);
      await optionsWithProof(h.app, c.code, proof);
    }
    const ok = await newPrincipalWithPassphraseCode(h);
    secrets.push(ok.code, ok.salt);
    await enrollWithPassphrase(h.app, newAuthenticator(), ok.code, ok.seed);
    assert.ok(h.logs.some((l) => l.message === 'passphrase proof refused'));
    assert.deepEqual(
      h.logs.filter((l) => l.message === 'passphrase proof refused').map((l) => l.data),
      [1, 2, 3, 4, 5].map((failures) => ({ failures })),
    );
    assert.deepEqual(
      h.logs.filter((l) => l.level === 'warn').map((l) => [l.message, l.data]),
      [['enrollment code cancelled after wrong passphrases', { role: 'voter' }]],
    );
    const text = JSON.stringify(h.logs);
    for (const secret of secrets) assert.ok(!text.includes(secret), 'a secret was logged');
  });
});
