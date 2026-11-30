import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { b64uToBytes, bytesToB64u, ed25519Keygen, ed25519PublicKey } from '@vs/crypto/ledger';
import { listTiers, parseJurisdictionsConfig, TierKeyFileSchema } from '@vs/shared';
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

function endpoints(raw: RawConfig): RawEndpoint[] {
  return [raw.federal, ...raw.states.flatMap((s) => [s, ...s.counties])];
}

async function readDirFiles(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const name of (await readdir(dir)).sort()) {
    out.set(name, await readFile(join(dir, name), 'utf8'));
  }
  return out;
}

describe('generateMissingKeys', () => {
  let tmp = '';
  let configPath = '';
  let keysDir = '';
  const FIXED = new Date('2026-11-30T12:00:00.000Z');

  before(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'vs-keys-'));
    configPath = join(tmp, 'jurisdictions.json');
    keysDir = join(tmp, 'keys');
    const raw = JSON.parse(await readFile(DEFAULT_CONFIG_PATH, 'utf8')) as RawConfig;
    for (const e of endpoints(raw)) e.publicKey = null;
    await writeFile(configPath, JSON.stringify(raw, null, 2) + '\n');
  });

  after(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  test('creates 6 key files and fills every public key', async () => {
    const result = await generateMissingKeys({ configPath, keysDir, now: () => FIXED });
    const tierIds = ['federal', 'aurora', 'pine', 'cedar', 'borealis', 'harbor'];
    assert.deepEqual(result.created, tierIds);
    assert.deepEqual(result.existing, []);
    assert.equal(result.configUpdated, true);

    const text = await readFile(configPath, 'utf8');
    const raw = JSON.parse(text) as RawConfig;
    assert.equal(text, JSON.stringify(raw, null, 2) + '\n');
    const cfg = parseJurisdictionsConfig(raw);

    for (const tier of listTiers(cfg)) {
      const path = join(keysDir, `${tier.id}.key`);
      const fileText = await readFile(path, 'utf8');
      assert.ok(fileText.endsWith('\n'));
      const file = TierKeyFileSchema.parse(JSON.parse(fileText));
      assert.equal(file.tierId, tier.id);
      assert.equal(file.createdAt, FIXED.toISOString());
      assert.equal(bytesToB64u(ed25519PublicKey(b64uToBytes(file.secretKey, 32))), file.publicKey);
      assert.equal(tier.publicKey, file.publicKey);
      if (process.platform !== 'win32') {
        assert.equal((await stat(path)).mode & 0o777, 0o600);
      }
    }
  });

  test('a second run creates nothing and changes nothing', async () => {
    const configBefore = await readFile(configPath, 'utf8');
    const keysBefore = await readDirFiles(keysDir);
    const result = await generateMissingKeys({ configPath, keysDir });
    assert.deepEqual(result.created, []);
    assert.equal(result.existing.length, 6);
    assert.equal(result.configUpdated, false);
    assert.equal(await readFile(configPath, 'utf8'), configBefore);
    assert.deepEqual(await readDirFiles(keysDir), keysBefore);
  });

  test('a config key that differs from an existing file aborts without writing', async () => {
    const raw = JSON.parse(await readFile(configPath, 'utf8')) as RawConfig;
    const pine = endpoints(raw).find((e) => e.id === 'pine') as RawEndpoint;
    pine.publicKey = bytesToB64u(ed25519Keygen().publicKey);
    // Also null another key and remove its file: nothing may be created or filled in.
    const cedar = endpoints(raw).find((e) => e.id === 'cedar') as RawEndpoint;
    cedar.publicKey = null;
    await rm(join(keysDir, 'cedar.key'));
    const configText = JSON.stringify(raw, null, 2) + '\n';
    await writeFile(configPath, configText);
    const keysBefore = await readDirFiles(keysDir);

    await assert.rejects(
      generateMissingKeys({ configPath, keysDir }),
      /config has a different public key for pine; set it to null to accept the local key/,
    );
    assert.equal(await readFile(configPath, 'utf8'), configText);
    assert.deepEqual(await readDirFiles(keysDir), keysBefore);
  });
});
