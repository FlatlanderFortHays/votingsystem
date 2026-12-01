// Federal never holds K_states (DESIGN 5 step 5, THREAT_MODEL G8): its source never mentions the
// key, its file or an HMAC, and the federal extension starts with no key anywhere in sight.
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ed25519Keygen } from '@vs/crypto/ledger';
import {
  createBoardStore,
  createPool,
  createTierContext,
  identityFromSecretKey,
  parseServerEnv,
} from '@vs/server-core';
import { getTier } from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import { createFederalFingerprintExtension } from '../src/extension.js';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
// Built from pieces so this test file itself is not what it searches for.
const FORBIDDEN = [
  ['STATES', 'FP', 'KEY'].join('_'),
  ['states', 'fp'].join('_'),
  ['readStates', 'FpKeyFile'].join(''),
  ['@noble/hashes', 'hmac'].join('/'),
];

describe('federal has no states key', () => {
  it('its source never references K_states, its file or an HMAC', async () => {
    const files = (await readdir(SRC, { recursive: true })).filter((f) => f.endsWith('.ts'));
    assert.ok(files.length >= 3);
    for (const file of files) {
      const text = await readFile(join(SRC, file), 'utf8');
      for (const word of FORBIDDEN) {
        assert.ok(!text.includes(word), `${file} mentions ${word}`);
      }
    }
  });

  it('the federal extension starts without any key in the env or keys dir', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'vs-federal-nokey-'));
    const cfg = loadJurisdictionsConfig(TEST_CONFIG_PATH);
    const identity = identityFromSecretKey('federal', 'federal', ed25519Keygen().secretKey);
    const env = parseServerEnv({
      TIER_ID: 'federal',
      DATABASE_URL: 'postgres://app:pw@127.0.0.1:1/vote_test_federal',
      VS_KEYS_DIR: empty,
    });
    const pool = createPool(env.databaseUrl, 1); // never connects
    try {
      const ctx = createTierContext({
        tier: getTier(cfg, 'federal'),
        jurisdictions: cfg,
        identity,
        pool,
        board: createBoardStore(identity),
        env,
        rawEnv: {},
      });
      const ext = createFederalFingerprintExtension(ctx);
      assert.equal(ext.name, 'federal-fingerprints');
      // Not a state: the registry extension's key loader is never involved.
      assert.equal(ext.runOnce, undefined);
    } finally {
      await pool.end();
      await rm(empty, { recursive: true, force: true });
    }
  });
});
