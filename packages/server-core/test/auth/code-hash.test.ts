// Keyed enrollment-code hashes (DESIGN 6, 9; passphrase spec 2.6, 5.2): every new code is stored as
// HMAC-SHA256 under a key the tier derives from its signing seed (code_hash_version 2), legacy
// unkeyed rows (version 1) keep working until used or expired, and a stolen copy of the code table
// cannot be used to check a guessed code without the tier key.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import {
  bytesToHex,
  concatBytes,
  deriveTierSubkey,
  ed25519Keygen,
  equalBytes,
  KEY_TAGS,
  keyedEnrollmentCodeHash,
  lpUtf8,
  randomBytes,
  sha256,
  utf8Encode,
} from '@vs/crypto/ledger';
import { crockfordFromRandomBytes, formatEnrollmentCode, parseEnrollmentCode } from '@vs/shared';
import { testDb, underHarness } from '@vs/test-harness/env';
import { bootstrapRegistrar, hashEnrollmentCode, HASH_TAGS } from '../../src/auth/index.js';
import { bindDatabaseToTier, withTransaction } from '../../src/index.js';
import {
  enroll,
  enrollWithPassphrase,
  expectError,
  newAuthenticator,
  newPrincipalWithCode,
  newPrincipalWithPassphraseCode,
  post,
  setupAuth,
  type AuthHarness,
} from './helpers.js';

describe(
  'keyed enrollment-code hashes',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    let h: AuthHarness;
    const seed = ed25519Keygen().secretKey;

    before(async () => {
      h = await setupAuth({ secretKey: seed });
    });
    after(async () => {
      await h?.close();
    });

    /** The rows exactly as a database thief (the superuser) would read them. */
    const stolenRows = async (
      principalId: string,
    ): Promise<{ code_hash: Buffer; code_hash_version: number }[]> => {
      const client = new pg.Client({ connectionString: testDb('county').owner });
      await client.connect();
      try {
        return (
          await client.query<{ code_hash: Buffer; code_hash_version: number }>(
            'SELECT code_hash, code_hash_version FROM enrollment_codes WHERE principal_id = $1',
            [principalId],
          )
        ).rows;
      } finally {
        await client.end();
      }
    };

    /** A legacy (version 1, unkeyed) code row as the code before this change wrote it. */
    const insertV1 = async (
      canonical: string,
      expiresAt: Date = new Date(h.clock.ms + 900_000),
    ): Promise<string> => {
      return withTransaction(h.pool, async (client) => {
        const { principalId } = await h.auth.createPrincipal(client, { role: 'voter' });
        await client.query(
          `INSERT INTO enrollment_codes (id, principal_id, code_hash, purpose, created_at, expires_at)
         VALUES ($1, $2, $3, 'initial', $4, $5)`,
          [
            randomUUID(),
            principalId,
            Buffer.from(hashEnrollmentCode(canonical)),
            h.clock.now(),
            expiresAt,
          ],
        );
        return principalId;
      });
    };

    it('new codes are version 2 and equal the tier identity hash (12 and 16 characters)', async () => {
      const plain = await newPrincipalWithCode(h);
      const long = await newPrincipalWithPassphraseCode(h);
      for (const c of [plain, long]) {
        const rows = await stolenRows(c.principalId);
        assert.equal(rows.length, 1);
        assert.equal(rows[0]?.code_hash_version, 2);
        const canonical = parseEnrollmentCode(c.code) ?? '';
        assert.ok(
          equalBytes(
            Uint8Array.from(rows[0]?.code_hash ?? []),
            h.identity.enrollmentCodeHash(canonical),
          ),
        );
      }
    });

    it('a stolen copy of the code table cannot be checked without the tier key', async () => {
      const { principalId, code } = await newPrincipalWithCode(h);
      const canonical = parseEnrollmentCode(code) ?? '';
      const stored = Uint8Array.from((await stolenRows(principalId))[0]?.code_hash ?? []);
      // The thief knows the code (as a test oracle) and every public tag, but not the tier key.
      const v1 = sha256(concatBytes(lpUtf8(HASH_TAGS.enrollmentCode), utf8Encode(canonical)));
      const otherSeed = keyedEnrollmentCodeHash(
        deriveTierSubkey(ed25519Keygen().secretKey, KEY_TAGS.enrollmentCodeHash, 'pine'),
        canonical,
      );
      const otherTier = keyedEnrollmentCodeHash(
        deriveTierSubkey(seed, KEY_TAGS.enrollmentCodeHash, 'cedar'),
        canonical,
      );
      const unkeyed = sha256(utf8Encode(canonical));
      for (const guess of [v1, otherSeed, otherTier, unkeyed]) {
        assert.ok(!equalBytes(stored, guess), bytesToHex(guess));
      }
      // Only the tier's own derived key reproduces it.
      const own = keyedEnrollmentCodeHash(
        deriveTierSubkey(seed, KEY_TAGS.enrollmentCodeHash, 'pine'),
        canonical,
      );
      assert.ok(equalBytes(stored, own));
      assert.ok(equalBytes(stored, h.identity.enrollmentCodeHash(canonical)));
    });

    it('a legacy version 1 row (12 characters) still enrolls, once', async () => {
      const canonical = crockfordFromRandomBytes(randomBytes(12));
      const code = formatEnrollmentCode(canonical);
      const principalId = await insertV1(canonical);
      assert.equal((await stolenRows(principalId))[0]?.code_hash_version, 1);
      // The challenge route treats it as a code without a passphrase.
      const challenge = await post(h.app, '/passkeys/register/passphrase-challenge', {
        enrollmentCode: code,
      });
      assert.equal(challenge.statusCode, 200, challenge.body);
      assert.equal((challenge.json() as { passphraseRequired: boolean }).passphraseRequired, false);
      const done = await enroll(h.app, newAuthenticator(), code);
      assert.equal(done.via, 'enrollment_code');
      expectError(
        await post(h.app, '/passkeys/register/options', { enrollmentCode: code }),
        400,
        'invalid_code',
      );
    });

    it('a legacy version 1 row stops working when it expires', async () => {
      const canonical = crockfordFromRandomBytes(randomBytes(12));
      await insertV1(canonical, new Date(h.clock.ms + 60_000));
      h.clock.advance(60_000);
      expectError(
        await post(h.app, '/passkeys/register/options', {
          enrollmentCode: formatEnrollmentCode(canonical),
        }),
        400,
        'invalid_code',
      );
    });

    it('a version 1 row is never matched for a 16-character code', async () => {
      // A v1 row whose hash is the unkeyed hash of a 16-character code (never written by any
      // version of the server, but a copy of an old row could be planted).
      const canonical = crockfordFromRandomBytes(randomBytes(16));
      await insertV1(canonical);
      for (const path of [
        '/passkeys/register/options',
        '/passkeys/register/passphrase-challenge',
      ]) {
        expectError(
          await post(h.app, path, { enrollmentCode: formatEnrollmentCode(canonical) }),
          400,
          'invalid_code',
        );
      }
    });

    it('a 16-character code bound to a key enrolls through its v2 hash', async () => {
      const c = await newPrincipalWithPassphraseCode(h);
      const done = await enrollWithPassphrase(h.app, newAuthenticator(), c.code, c.seed);
      assert.equal(done.role, 'voter');
    });

    it('bootstrap codes are version 2 under the hasher they are given', async () => {
      await bindDatabaseToTier(h.pool, 'pine', 'county');
      const result = await bootstrapRegistrar(h.pool, {
        countyId: 'pine',
        codeTtlMs: 600_000,
        now: h.clock.now,
        codeHasher: h.identity,
      });
      assert.equal(parseEnrollmentCode(result.code)?.length, 12);
      const rows = await stolenRows(result.principalId);
      assert.equal(rows[0]?.code_hash_version, 2);
      assert.ok(
        equalBytes(
          Uint8Array.from(rows[0]?.code_hash ?? []),
          h.identity.enrollmentCodeHash(parseEnrollmentCode(result.code) ?? ''),
        ),
      );
      // It enrolls a registrar at the tier whose key hashed it.
      assert.equal((await enroll(h.app, newAuthenticator(), result.code)).role, 'registrar');
    });
  },
);
