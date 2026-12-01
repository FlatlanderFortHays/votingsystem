// loadStatesFpKey (spec 11.6): the env wins, a bad env value or a missing key is fatal, and no error
// ever echoes the key. createStateRegistryExtension refuses to exist without K_states.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { bytesToB64u, ed25519Keygen, randomBytes } from '@vs/crypto/ledger';
import {
  createBoardStore,
  createPool,
  createTierContext,
  identityFromSecretKey,
  parseServerEnv,
} from '@vs/server-core';
import { getTier } from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import { createStateRegistryExtension, loadStatesFpKey } from '../src/extension.js';

describe('loadStatesFpKey', () => {
  let dir = '';
  let emptyDir = '';
  const fileKey = randomBytes(32);

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'vs-states-key-'));
    emptyDir = await mkdtemp(join(tmpdir(), 'vs-states-key-empty-'));
    await writeFile(
      join(dir, 'states_fp.key'),
      JSON.stringify({
        format: 'vs-states-fp-key/v1',
        algorithm: 'HMAC-SHA256',
        secretKey: bytesToB64u(fileKey),
        createdAt: '2026-11-30T12:00:00.000Z',
      }),
      { mode: 0o600 },
    );
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(emptyDir, { recursive: true, force: true });
  });

  it('reads keys/states_fp.key', () => {
    assert.deepEqual(loadStatesFpKey({ rawEnv: {}, keysDir: dir }), fileKey);
  });

  it('prefers a non-empty STATES_FP_KEY', () => {
    const envKey = randomBytes(32);
    assert.deepEqual(
      loadStatesFpKey({ rawEnv: { STATES_FP_KEY: bytesToB64u(envKey) }, keysDir: dir }),
      envKey,
    );
    // An empty value counts as unset.
    assert.deepEqual(loadStatesFpKey({ rawEnv: { STATES_FP_KEY: '' }, keysDir: dir }), fileKey);
  });

  it('refuses a malformed STATES_FP_KEY without echoing it', () => {
    const bad = 'not-a-key-but-a-secret-looking-value';
    assert.throws(
      () => loadStatesFpKey({ rawEnv: { STATES_FP_KEY: bad }, keysDir: dir }),
      (e: Error) => {
        assert.match(e.message, /STATES_FP_KEY is not a canonical base64url 32-byte key/);
        assert.ok(!e.message.includes(bad));
        return true;
      },
    );
    // 16 bytes: well-formed base64url, wrong length.
    assert.throws(
      () =>
        loadStatesFpKey({ rawEnv: { STATES_FP_KEY: bytesToB64u(randomBytes(16)) }, keysDir: dir }),
      /canonical base64url 32-byte key/,
    );
  });

  it('says how to create a missing key', () => {
    assert.throws(
      () => loadStatesFpKey({ rawEnv: {}, keysDir: emptyDir }),
      /K_states is missing: run npm run keys:generate/,
    );
  });

  it('refuses an invalid key file without echoing it', async () => {
    const badDir = await mkdtemp(join(tmpdir(), 'vs-states-key-bad-'));
    try {
      const secret = bytesToB64u(randomBytes(32));
      await writeFile(
        join(badDir, 'states_fp.key'),
        JSON.stringify({ format: 'wrong', algorithm: 'HMAC-SHA256', secretKey: secret }),
      );
      assert.throws(
        () => loadStatesFpKey({ rawEnv: {}, keysDir: badDir }),
        (e: Error) => {
          assert.match(e.message, /states key file .* is invalid/);
          assert.ok(!e.message.includes(secret));
          return true;
        },
      );
    } finally {
      await rm(badDir, { recursive: true, force: true });
    }
  });

  it('a state tier without K_states cannot be created', () => {
    const cfg = loadJurisdictionsConfig(TEST_CONFIG_PATH);
    const identity = identityFromSecretKey('aurora', 'state', ed25519Keygen().secretKey);
    const env = parseServerEnv({
      TIER_ID: 'aurora',
      DATABASE_URL: 'postgres://app:pw@127.0.0.1:1/vote_test_state',
      VS_KEYS_DIR: emptyDir,
    });
    const pool = createPool(env.databaseUrl, 1); // never connects
    try {
      const ctx = createTierContext({
        tier: getTier(cfg, 'aurora'),
        jurisdictions: cfg,
        identity,
        pool,
        board: createBoardStore(identity),
        env,
        rawEnv: {},
      });
      assert.throws(() => createStateRegistryExtension(ctx), /K_states is missing/);
      // With the env variable it starts.
      const withEnv = createTierContext({
        tier: getTier(cfg, 'aurora'),
        jurisdictions: cfg,
        identity,
        pool,
        board: createBoardStore(identity),
        env,
        rawEnv: { STATES_FP_KEY: bytesToB64u(randomBytes(32)) },
      });
      assert.equal(createStateRegistryExtension(withEnv).name, 'state-registry');
    } finally {
      void pool.end();
    }
  });
});
