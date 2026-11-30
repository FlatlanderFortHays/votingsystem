// keys:generate also creates K_states (keys/states_fp.key, spec 11.9): once, never overwritten, and
// an invalid existing file aborts before anything is written.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { b64uToBytes } from '@vs/crypto/ledger';
import { StatesFpKeyFileSchema } from '@vs/shared';
import { DEFAULT_CONFIG_PATH } from '@vs/shared/node';
import { generateMissingKeys } from '../src/keys.js';

interface RawEndpoint {
  id: string;
  publicKey: string | null;
}
interface RawConfig {
  federal: RawEndpoint;
  states: (RawEndpoint & { counties: RawEndpoint[] })[];
}

describe('generateMissingKeys and K_states', () => {
  const dirs: string[] = [];
  let configPath = '';
  let keysDir = '';
  const FIXED = new Date('2026-11-30T12:00:00.000Z');

  beforeEach(async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'vs-keys-states-'));
    dirs.push(tmp);
    configPath = join(tmp, 'jurisdictions.json');
    keysDir = join(tmp, 'keys');
    const raw = JSON.parse(await readFile(DEFAULT_CONFIG_PATH, 'utf8')) as RawConfig;
    raw.federal.publicKey = null;
    for (const s of raw.states) {
      s.publicKey = null;
      for (const c of s.counties) c.publicKey = null;
    }
    await writeFile(configPath, JSON.stringify(raw, null, 2) + '\n');
  });
  after(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });

  test('creates states_fp.key once, then leaves it alone', async () => {
    const first = await generateMissingKeys({ configPath, keysDir, now: () => FIXED });
    assert.equal(first.statesKey, 'created');
    // The tier lists are unchanged by the extra file.
    assert.equal(first.created.length, 6);
    assert.ok(!first.created.includes('states_fp'));
    const path = join(keysDir, 'states_fp.key');
    const text = await readFile(path, 'utf8');
    assert.ok(text.endsWith('\n'));
    const file = StatesFpKeyFileSchema.parse(JSON.parse(text));
    assert.equal(file.format, 'vs-states-fp-key/v1');
    assert.equal(file.algorithm, 'HMAC-SHA256');
    assert.equal(file.createdAt, FIXED.toISOString());
    assert.equal(b64uToBytes(file.secretKey, 32).length, 32);
    if (process.platform !== 'win32') {
      assert.equal((await stat(path)).mode & 0o777, 0o600);
    }

    const second = await generateMissingKeys({ configPath, keysDir });
    assert.equal(second.statesKey, 'existing');
    assert.deepEqual(second.created, []);
    assert.equal(await readFile(path, 'utf8'), text);
  });

  test('creates only the states key when every tier key exists', async () => {
    await generateMissingKeys({ configPath, keysDir });
    await rm(join(keysDir, 'states_fp.key'));
    const result = await generateMissingKeys({ configPath, keysDir });
    assert.equal(result.statesKey, 'created');
    assert.deepEqual(result.created, []);
    assert.equal(result.existing.length, 6);
  });

  test('an invalid states_fp.key aborts before anything is written', async () => {
    await mkdir(keysDir, { recursive: true });
    const bad = JSON.stringify({ format: 'vs-states-fp-key/v1', secretKey: 'short' });
    await writeFile(join(keysDir, 'states_fp.key'), bad);
    const configBefore = await readFile(configPath, 'utf8');
    await assert.rejects(generateMissingKeys({ configPath, keysDir }), (e: Error) => {
      assert.match(e.message, /states key file .* is invalid/);
      assert.ok(!e.message.includes('short'));
      return true;
    });
    assert.deepEqual(await readdir(keysDir), ['states_fp.key']);
    assert.equal(await readFile(join(keysDir, 'states_fp.key'), 'utf8'), bad);
    assert.equal(await readFile(configPath, 'utf8'), configBefore);
  });
});
