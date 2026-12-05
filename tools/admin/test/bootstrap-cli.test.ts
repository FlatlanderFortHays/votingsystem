// admin:bootstrap argument, config and environment handling (runBootstrap in process): county
// tiers get a registrar, federal an election admin, state tiers are refused. The spawned CLI end
// to end (the code enrolls a registrar or an admin) is in
// packages/server-core/test/auth/bootstrap.test.ts.
//
// The code is stored under the tier's keyed hash (DESIGN 6), so the command loads the tier's key
// (TIER_SIGNING_KEY_<TIER>, else keys/<tier>.key in VS_KEYS_DIR) and checks it against the config.
// These tests make fresh Ed25519 keys (node:crypto) for a temp copy of the six-tier test config.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import {
  bindDatabaseToTier,
  COMMON_MIGRATIONS_DIR,
  createPool,
  identityFromSecretKey,
  runMigrations,
} from '@vs/server-core';
import { parseEnrollmentCode } from '@vs/shared';
import { TEST_CONFIG_PATH, tierKeyPath } from '@vs/shared/node';
import { testDb, underHarness } from '@vs/test-harness/env';
import { runBootstrap } from '../src/cli.js';

interface Run {
  code: number;
  out: string[];
  err: string[];
}

// Always the six-tier fixture (pine, aurora, ...) or a copy of it, never the default 19-tier config.
async function run(
  argv: string[],
  env: Record<string, string | undefined> = {},
  configPath: string = TEST_CONFIG_PATH,
): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runBootstrap(
    [...argv, '--config', configPath],
    env,
    (l) => out.push(l),
    (l) => err.push(l),
  );
  return { code, out, err };
}

interface TestKey {
  secretKey: string; // b64u 32-byte seed
  publicKey: string; // b64u
  seed: Uint8Array;
}

function newKey(): TestKey {
  const jwk = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  if (typeof jwk.d !== 'string' || typeof jwk.x !== 'string') throw new Error('no Ed25519 JWK');
  return {
    secretKey: jwk.d,
    publicKey: jwk.x,
    seed: Uint8Array.from(Buffer.from(jwk.d, 'base64url')),
  };
}

/** A copy of the test config whose pine public key is `pine`'s, and a keys dir holding that key. */
async function keyedConfig(dir: string, pine: TestKey): Promise<{ config: string; keys: string }> {
  const raw = JSON.parse(await readFile(TEST_CONFIG_PATH, 'utf8')) as {
    states: { counties: { id: string; publicKey: string | null }[] }[];
  };
  for (const c of raw.states.flatMap((st) => st.counties)) {
    if (c.id === 'pine') c.publicKey = pine.publicKey;
  }
  const config = join(dir, 'jurisdictions.json');
  await writeFile(config, JSON.stringify(raw, null, 2) + '\n');
  const keys = join(dir, 'keys');
  await mkdir(keys, { recursive: true });
  await writeFile(
    tierKeyPath(keys, 'pine'),
    JSON.stringify({
      format: 'vs-tier-key/v1',
      tierId: 'pine',
      algorithm: 'Ed25519',
      secretKey: pine.secretKey,
      publicKey: pine.publicKey,
      createdAt: '2026-12-01T00:00:00.000Z',
    }),
    { mode: 0o600 },
  );
  return { config, keys };
}

describe('admin:bootstrap arguments', () => {
  it('requires --tier', async () => {
    const r = await run(['--no-env-file']);
    assert.equal(r.code, 1);
    assert.deepEqual(r.err, ['admin:bootstrap: --tier <countyId|federal> is required']);
  });

  it('rejects unknown options and --env-file with --no-env-file', async () => {
    const r1 = await run(['--tier', 'pine', '--bogus']);
    assert.equal(r1.code, 1);
    assert.equal(
      r1.err.at(-1),
      'usage: npm run admin:bootstrap -- --tier <countyId|federal> [--config <path>] [--env-file <path> | --no-env-file]',
    );
    const r2 = await run(['--tier', 'pine', '--env-file', 'x.env', '--no-env-file']);
    assert.equal(r2.code, 1);
    assert.match(r2.err.join('\n'), /cannot be combined/);
  });

  it('refuses state tiers', async () => {
    for (const tier of ['aurora', 'borealis']) {
      const r = await run(['--tier', tier, '--no-env-file'], {
        DATABASE_URL_AURORA: 'x',
        DATABASE_URL_BOREALIS: 'x',
      });
      assert.equal(r.code, 1);
      assert.deepEqual(r.err, ['admin:bootstrap: state tiers have no admins or registrars']);
      assert.deepEqual(r.out, []);
    }
  });

  it('accepts the federal tier (and names its database variable)', async () => {
    const r = await run(['--tier', 'federal', '--no-env-file'], {});
    assert.equal(r.code, 1);
    assert.deepEqual(r.err, [
      'admin:bootstrap: DATABASE_URL_FEDERAL is not set (in the environment or the env file)',
    ]);
    assert.deepEqual(r.out, []);
  });

  it('refuses an unknown tier', async () => {
    const unknown = await run(['--tier', 'atlantis', '--no-env-file']);
    assert.equal(unknown.code, 1);
    assert.match(unknown.err.join('\n'), /unknown tier "atlantis"/);
  });

  it('names the missing database variable', async () => {
    const p = await run(['--tier', 'pine', '--no-env-file'], {});
    assert.equal(p.code, 1);
    assert.deepEqual(p.err, [
      'admin:bootstrap: DATABASE_URL_PINE is not set (in the environment or the env file)',
    ]);
  });

  it('warns about a missing env file', async () => {
    const r = await run(['--tier', 'pine', '--env-file', join(tmpdir(), 'vs-no-such-file.env')]);
    assert.equal(r.code, 1);
    assert.match(r.err[0] ?? '', /warning: env file .* not found; using the environment only/);
    assert.match(r.err[1] ?? '', /DATABASE_URL_PINE is not set/);
  });

  it('never prints the database URL, its password or the key when the database is unreachable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vs-admin-key-'));
    try {
      const pine = newKey();
      const { config } = await keyedConfig(dir, pine);
      const url = 'postgres://someone:hunter2-very-secret@127.0.0.1:1/nowhere';
      const r = await run(
        ['--tier', 'pine', '--no-env-file'],
        { DATABASE_URL_PINE: url, TIER_SIGNING_KEY_PINE: pine.secretKey },
        config,
      );
      assert.equal(r.code, 1);
      const text = [...r.out, ...r.err].join('\n');
      assert.ok(r.err.length > 0);
      assert.ok(!text.includes(url));
      assert.ok(!text.includes('hunter2-very-secret'));
      assert.ok(!text.includes(pine.secretKey));
      assert.doesNotMatch(text, /signing key/); // the key loaded; the database failed
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses without the tier key, or with a key that does not match the config', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vs-admin-key-'));
    try {
      const pine = newKey();
      const { config } = await keyedConfig(dir, pine);
      const url = 'postgres://someone:pw@127.0.0.1:1/nowhere';
      // No key anywhere (an empty keys dir).
      const missing = await run(
        ['--tier', 'pine', '--no-env-file'],
        { DATABASE_URL_PINE: url, VS_KEYS_DIR: join(dir, 'empty') },
        config,
      );
      assert.equal(missing.code, 1);
      assert.match(
        missing.err.join('\n'),
        /^admin:bootstrap: cannot load the signing key of pine: /,
      );
      // Another key than the config's: a code hashed with it would never work.
      const other = newKey();
      const wrong = await run(
        ['--tier', 'pine', '--no-env-file'],
        { DATABASE_URL_PINE: url, TIER_SIGNING_KEY_PINE: other.secretKey },
        config,
      );
      assert.equal(wrong.code, 1);
      assert.match(
        wrong.err.join('\n'),
        /cannot load the signing key of pine: signing key for pine does not match the publicKey in the config/,
      );
      for (const r of [missing, wrong]) {
        const text = [...r.out, ...r.err].join('\n');
        assert.deepEqual(r.out, []);
        assert.ok(!text.includes(other.secretKey) && !text.includes(pine.secretKey));
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe(
  'admin:bootstrap on a database',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    let tmp: string;
    let url: string;
    let config: string;
    let keysDir: string;
    const pine = newKey();

    const registrars = async (): Promise<number> => {
      const pool = createPool(url, 1);
      try {
        const { rows } = await pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM principals WHERE role = 'registrar' AND county_id = 'pine'",
        );
        return rows[0]?.n ?? 0;
      } finally {
        await pool.end();
      }
    };

    before(async () => {
      tmp = await mkdtemp(join(tmpdir(), 'vs-admin-'));
      ({ config, keys: keysDir } = await keyedConfig(tmp, pine));
      url = testDb('county').app;
      const client = new pg.Client({ connectionString: testDb('county').owner });
      await client.connect();
      try {
        await client.query('DROP SCHEMA public CASCADE');
        await client.query('CREATE SCHEMA public');
      } finally {
        await client.end();
      }
      const owner = createPool(testDb('county').owner, 1);
      try {
        await runMigrations(owner, { dirs: [COMMON_MIGRATIONS_DIR] });
      } finally {
        await owner.end();
      }
    });
    after(async () => {
      await rm(tmp, { recursive: true, force: true });
    });

    it('refuses a database the tier has not bound yet', async () => {
      const r = await run(
        ['--tier', 'pine', '--no-env-file'],
        { DATABASE_URL_PINE: url, VS_KEYS_DIR: keysDir },
        config,
      );
      assert.equal(r.code, 1);
      assert.deepEqual(r.err, [
        'admin:bootstrap: database is not bound to county pine; start the tier once first',
      ]);
      assert.equal(await registrars(), 0);
    });

    it('prints a code for a bound county database', async () => {
      const pool = createPool(url, 1);
      try {
        await bindDatabaseToTier(pool, 'pine', 'county');
      } finally {
        await pool.end();
      }
      const r = await run(
        ['--tier', 'pine', '--no-env-file'],
        { DATABASE_URL_PINE: url, VS_KEYS_DIR: keysDir },
        config,
      );
      assert.equal(r.code, 0, r.err.join('\n'));
      assert.deepEqual(r.err, []);
      assert.equal(r.out.length, 3);
      assert.match(
        r.out[0] ?? '',
        /^Registrar enrollment code for Pine County: [0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/,
      );
      assert.match(
        r.out[1] ?? '',
        /^It expires at \d{2}:\d{2} \(in 15 minutes\) and works once\.$/,
      );
      assert.equal(
        r.out[2],
        "Open the website's /enroll page, choose Pine County and enter the code.",
      );
      assert.ok(!r.out.join('\n').includes(url));
      assert.equal(await registrars(), 1);

      // Stored under pine's keyed hash (v2), which only pine's key reproduces.
      const code = parseEnrollmentCode(/: (\S+)$/.exec(r.out[0] ?? '')?.[1] ?? '');
      assert.ok(code !== null);
      const check = createPool(url, 1);
      try {
        const { rows } = await check.query<{ code_hash: Buffer; code_hash_version: number }>(
          `SELECT c.code_hash, c.code_hash_version FROM enrollment_codes c
             JOIN principals p ON p.id = c.principal_id WHERE p.role = 'registrar'`,
        );
        assert.equal(rows.length, 1);
        assert.equal(rows[0]?.code_hash_version, 2);
        const identity = identityFromSecretKey('pine', 'county', pine.seed);
        assert.deepEqual(
          Uint8Array.from(rows[0]?.code_hash ?? []),
          identity.enrollmentCodeHash(code),
        );
      } finally {
        await check.end();
      }
    });

    it('reads the env file; the real environment wins; ENROLLMENT_CODE_TTL_MS applies', async () => {
      const envFile = join(tmp, 'pine.env');
      await writeFile(
        envFile,
        `DATABASE_URL_PINE=postgres://nobody:wrong@127.0.0.1:1/nowhere\nENROLLMENT_CODE_TTL_MS=300000\nVS_KEYS_DIR=${keysDir}\n`,
      );
      const r = await run(
        ['--tier', 'pine', '--env-file', envFile],
        { DATABASE_URL_PINE: url },
        config,
      );
      assert.equal(r.code, 0, r.err.join('\n'));
      assert.match(r.out[1] ?? '', /\(in 5 minutes\)/);

      const fromFile = join(tmp, 'good.env');
      // The key from the env file this time (TIER_SIGNING_KEY_PINE, as the launcher maps it).
      await writeFile(
        fromFile,
        `DATABASE_URL_PINE=${url}\nTIER_SIGNING_KEY_PINE=${pine.secretKey}\n`,
      );
      const r2 = await run(
        ['--tier', 'pine', '--env-file', fromFile],
        { ENROLLMENT_CODE_TTL_MS: 'soon' },
        config,
      );
      assert.equal(r2.code, 0, r2.err.join('\n'));
      assert.match(r2.err[0] ?? '', /warning: ignoring ENROLLMENT_CODE_TTL_MS/);
      assert.match(r2.out[1] ?? '', /\(in 15 minutes\)/);
      // Each run adds a registrar (that is how further registrars are added in Phase 2).
      assert.equal(await registrars(), 3);
    });
  },
);
