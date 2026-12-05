// The first registrar of a county and the first election admin at federal: bootstrapRegistrar,
// bootstrapAdmin, bootstrapPrincipal and the admin:bootstrap CLI (spec 10.3, 10.4; Phase 3 spec
// 12.1, 12.2). The codes are stored under the tier's keyed hash, so every call names the tier
// identity (codeHasher), and the CLI loads the tier's key (here from TIER_SIGNING_KEY_PINE in the
// env file, or from a keys dir for federal) matching a temp copy of the test config.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { bytesToB64u, ed25519Keygen } from '@vs/crypto/ledger';
import { REPO_ROOT, TEST_CONFIG_PATH, tierKeyPath } from '@vs/shared/node';
import { testDb, underHarness } from '@vs/test-harness/env';
import { bootstrapAdmin, bootstrapPrincipal, bootstrapRegistrar } from '../../src/auth/index.js';
import { bindDatabaseToTier, createPool, identityFromSecretKey } from '../../src/index.js';
import { resetSchema, resetTestDatabase } from '../helpers/db.js';
import {
  boardBodies,
  createWith,
  login,
  newAuthenticator,
  registerOptions,
  registerVerify,
  setupAuth,
  type AuthHarness,
} from './helpers.js';

const UNBOUND = { message: 'database is not bound to county pine; start the tier once first' };
const FEDERAL_UNBOUND = {
  message: 'database is not bound to the federal tier; start the tier once first',
};
const CODE_RE = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

// The tiers' signing seeds for these tests (the apps and the CLI share them).
const PINE = ed25519Keygen();
const FEDERAL = ed25519Keygen();
// For the calls that are refused before any code exists.
const UNUSED_HASHER = identityFromSecretKey('pine', 'county', ed25519Keygen().secretKey);

/** A copy of the six-tier test config whose pine and federal public keys are this file's. */
async function writeTestConfig(dir: string): Promise<string> {
  const raw = JSON.parse(await readFile(TEST_CONFIG_PATH, 'utf8')) as {
    federal: { publicKey: string | null };
    states: { counties: { id: string; publicKey: string | null }[] }[];
  };
  raw.federal.publicKey = bytesToB64u(FEDERAL.publicKey);
  for (const c of raw.states.flatMap((s) => s.counties)) {
    if (c.id === 'pine') c.publicKey = bytesToB64u(PINE.publicKey);
  }
  const path = join(dir, 'jurisdictions.json');
  await writeFile(path, JSON.stringify(raw, null, 2) + '\n');
  return path;
}

function runCli(
  args: string[],
  configPath: string = TEST_CONFIG_PATH,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(
      process.execPath,
      // Always the six-tier fixture (pine, aurora, ...), never the default 19-tier config.
      [
        '--import',
        'tsx',
        join(REPO_ROOT, 'tools/admin/src/bootstrap.ts'),
        ...args,
        '--config',
        configPath,
      ],
      { cwd: REPO_ROOT, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    child.on('error', reject);
    child.on('exit', (code) => resolvePromise({ code: code ?? 1, stdout, stderr }));
  });
}

describe('registrar bootstrap', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let h: AuthHarness;
  let tmp: string;

  before(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'vs-bootstrap-'));
  });
  after(async () => {
    await h?.close();
    await rm(tmp, { recursive: true, force: true });
  });

  it('refuses a database that never ran the migrations', async () => {
    await resetSchema('county');
    const pool = createPool(testDb('county').app, 1);
    try {
      await assert.rejects(
        bootstrapRegistrar(pool, {
          countyId: 'pine',
          codeTtlMs: 900_000,
          codeHasher: UNUSED_HASHER,
        }),
        UNBOUND,
      );
      await assert.rejects(
        bootstrapAdmin(pool, { codeTtlMs: 900_000, codeHasher: UNUSED_HASHER }),
        FEDERAL_UNBOUND,
      );
    } finally {
      await pool.end();
    }
  });

  it('refuses a migrated database that is not bound to that county', async () => {
    h = await setupAuth({ secretKey: PINE.secretKey });
    await assert.rejects(
      bootstrapRegistrar(h.pool, {
        countyId: 'pine',
        codeTtlMs: 900_000,
        codeHasher: UNUSED_HASHER,
      }),
      UNBOUND,
    );
    await bindDatabaseToTier(h.pool, 'pine', 'county');
    await assert.rejects(
      bootstrapRegistrar(h.pool, {
        countyId: 'cedar',
        codeTtlMs: 900_000,
        codeHasher: UNUSED_HASHER,
      }),
      {
        message: 'database is not bound to county cedar; start the tier once first',
      },
    );
    const { rows } = await h.pool.query('SELECT 1 FROM principals');
    assert.equal(rows.length, 0);
  });

  it('bootstrapAdmin refuses a county-bound database (admins exist only at federal)', async () => {
    await assert.rejects(
      bootstrapAdmin(h.pool, { codeTtlMs: 900_000, codeHasher: UNUSED_HASHER }),
      FEDERAL_UNBOUND,
    );
    await assert.rejects(
      bootstrapPrincipal(h.pool, {
        tierId: 'cedar',
        codeTtlMs: 900_000,
        codeHasher: UNUSED_HASHER,
      }),
      {
        message: 'database is not bound to tier cedar; start the tier once first',
      },
    );
    const { rows } = await h.pool.query('SELECT 1 FROM principals');
    assert.equal(rows.length, 0);
  });

  it('creates a registrar whose code enrolls a registrar passkey', async () => {
    const result = await bootstrapRegistrar(h.pool, {
      countyId: 'pine',
      codeTtlMs: 600_000,
      now: h.clock.now,
      codeHasher: h.identity,
    });
    assert.match(result.code, CODE_RE);
    assert.equal(result.expiresAt.getTime(), h.clock.ms + 600_000);
    const { rows } = await h.pool.query<{ role: string; county_id: string; purpose: string }>(
      `SELECT p.role, p.county_id, c.purpose FROM principals p
         JOIN enrollment_codes c ON c.principal_id = p.id WHERE p.id = $1`,
      [result.principalId],
    );
    assert.deepEqual(rows, [
      { role: 'registrar', county_id: 'pine', purpose: 'registrar_bootstrap' },
    ]);

    const va = newAuthenticator();
    const options = await registerOptions(h.app, { code: result.code });
    assert.equal(options.role, 'registrar');
    assert.equal(options.via, 'bootstrap_code');
    const res = await registerVerify(h.app, options.challengeId, createWith(va, options));
    assert.equal(res.statusCode, 200, res.body);
    const { session } = await login(h.app, va);
    assert.equal(session.role, 'registrar');
    assert.equal(session.countyId, 'pine');
  });

  it('bootstrapPrincipal on a county creates a registrar', async () => {
    const result = await bootstrapPrincipal(h.pool, {
      tierId: 'pine',
      codeTtlMs: 600_000,
      now: h.clock.now,
      codeHasher: h.identity,
    });
    assert.equal(result.role, 'registrar');
    assert.match(result.code, CODE_RE);
    const { rows } = await h.pool.query<{ role: string; purpose: string }>(
      `SELECT p.role, c.purpose FROM principals p
         JOIN enrollment_codes c ON c.principal_id = p.id WHERE p.id = $1`,
      [result.principalId],
    );
    assert.deepEqual(rows, [{ role: 'registrar', purpose: 'registrar_bootstrap' }]);
  });

  it('the CLI prints a code that enrolls a registrar, and never the database URL', async () => {
    const url = testDb('county').app;
    const password = decodeURIComponent(new URL(url).password);
    const envFile = join(tmp, 'admin.env');
    const secret = bytesToB64u(PINE.secretKey);
    await writeFile(envFile, `DATABASE_URL_PINE=${url}\nTIER_SIGNING_KEY_PINE=${secret}\n`);
    const { code, stdout, stderr } = await runCli(
      ['--tier', 'pine', '--env-file', envFile],
      await writeTestConfig(tmp),
    );
    assert.equal(code, 0, stderr);
    for (const text of [stdout, stderr]) assert.ok(!text.includes(secret), 'key printed');
    for (const text of [stdout, stderr]) {
      assert.ok(!text.includes(url), 'URL printed');
      assert.ok(!text.includes(password), 'password printed');
    }
    const lines = stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, 3, stdout);
    const m =
      /^Registrar enrollment code for Pine County: ([0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4})$/.exec(
        lines[0] ?? '',
      );
    assert.ok(m, lines[0]);
    assert.match(lines[1] ?? '', /^It expires at \d{2}:\d{2} \(in 15 minutes\) and works once\.$/);
    assert.equal(
      lines[2],
      "Open the website's /enroll page, choose Pine County and enter the code.",
    );

    // The CLI used the real clock; enroll on the same clock so the code has not expired.
    h.clock.ms = Date.now();
    const va = newAuthenticator();
    const options = await registerOptions(h.app, { code: m[1] as string });
    assert.equal(options.role, 'registrar');
    const res = await registerVerify(h.app, options.challengeId, createWith(va, options));
    assert.equal(res.statusCode, 200, res.body);
    const last = (await boardBodies(h.pool, 'credential_enroll')).at(-1);
    assert.deepEqual(last?.body, { countyId: 'pine', role: 'registrar', via: 'bootstrap_code' });
    assert.equal((await login(h.app, va)).session.role, 'registrar');
  });

  it('the CLI refuses a state tier', async () => {
    const envFile = join(tmp, 'aurora.env');
    await writeFile(envFile, `DATABASE_URL_AURORA=${testDb('county').app}\n`);
    const { code, stdout, stderr } = await runCli(['--tier', 'aurora', '--env-file', envFile]);
    assert.equal(code, 1);
    assert.equal(stdout, '');
    assert.equal(stderr.trim(), 'admin:bootstrap: state tiers have no admins or registrars');
  });
});

describe('admin bootstrap', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let h: AuthHarness;
  let tmp: string;

  before(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'vs-bootstrap-admin-'));
  });
  after(async () => {
    await h?.close();
    await rm(tmp, { recursive: true, force: true });
  });

  it('refuses a federal database that never ran the migrations', async () => {
    await resetSchema('federal');
    const pool = createPool(testDb('federal').app, 1);
    try {
      await assert.rejects(
        bootstrapAdmin(pool, { codeTtlMs: 900_000, codeHasher: UNUSED_HASHER }),
        FEDERAL_UNBOUND,
      );
    } finally {
      await pool.end();
    }
  });

  it('refuses a migrated federal database that is not bound yet', async () => {
    h = await setupAuth({ tierId: 'federal', secretKey: FEDERAL.secretKey });
    await assert.rejects(
      bootstrapAdmin(h.pool, { codeTtlMs: 900_000, codeHasher: UNUSED_HASHER }),
      FEDERAL_UNBOUND,
    );
    await assert.rejects(
      bootstrapPrincipal(h.pool, {
        tierId: 'federal',
        codeTtlMs: 900_000,
        codeHasher: UNUSED_HASHER,
      }),
      {
        message: 'database is not bound to tier federal; start the tier once first',
      },
    );
    const { rows } = await h.pool.query('SELECT 1 FROM principals');
    assert.equal(rows.length, 0);
  });

  it('creates an admin whose code enrolls an admin passkey at federal', async () => {
    await bindDatabaseToTier(h.pool, 'federal', 'federal');
    // A registrar cannot be bootstrapped on the federal database.
    await assert.rejects(
      bootstrapRegistrar(h.pool, {
        countyId: 'federal',
        codeTtlMs: 900_000,
        codeHasher: UNUSED_HASHER,
      }),
      {
        message: 'database is not bound to county federal; start the tier once first',
      },
    );

    const result = await bootstrapAdmin(h.pool, {
      codeTtlMs: 600_000,
      now: h.clock.now,
      codeHasher: h.identity,
    });
    assert.match(result.code, CODE_RE);
    assert.equal(result.expiresAt.getTime(), h.clock.ms + 600_000);
    const { rows } = await h.pool.query<{
      role: string;
      county_id: string;
      label: string;
      purpose: string;
    }>(
      `SELECT p.role, p.county_id, p.label, c.purpose FROM principals p
         JOIN enrollment_codes c ON c.principal_id = p.id WHERE p.id = $1`,
      [result.principalId],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.role, 'admin');
    assert.equal(rows[0]?.county_id, 'federal');
    assert.equal(rows[0]?.purpose, 'admin_bootstrap');
    assert.match(rows[0]?.label ?? '', /^federal-admin-[0-9a-z]{8}$/);

    const va = newAuthenticator();
    const options = await registerOptions(h.app, { code: result.code });
    assert.equal(options.role, 'admin');
    assert.equal(options.via, 'bootstrap_code');
    const res = await registerVerify(h.app, options.challengeId, createWith(va, options));
    assert.equal(res.statusCode, 200, res.body);
    const { session } = await login(h.app, va);
    assert.equal(session.role, 'admin');
    assert.equal(session.countyId, 'federal');
    const last = (await boardBodies(h.pool, 'credential_enroll')).at(-1);
    assert.deepEqual(last?.body, { countyId: 'federal', role: 'admin', via: 'bootstrap_code' });
  });

  it('bootstrapPrincipal on federal creates an admin', async () => {
    const result = await bootstrapPrincipal(h.pool, {
      tierId: 'federal',
      codeTtlMs: 600_000,
      now: h.clock.now,
      codeHasher: h.identity,
    });
    assert.equal(result.role, 'admin');
    const { rows } = await h.pool.query<{ role: string; purpose: string }>(
      `SELECT p.role, c.purpose FROM principals p
         JOIN enrollment_codes c ON c.principal_id = p.id WHERE p.id = $1`,
      [result.principalId],
    );
    assert.deepEqual(rows, [{ role: 'admin', purpose: 'admin_bootstrap' }]);
  });

  it('bootstrapPrincipal refuses a state tier', async () => {
    const pool = await resetTestDatabase('state');
    try {
      await bindDatabaseToTier(pool, 'aurora', 'state');
      await assert.rejects(
        bootstrapPrincipal(pool, {
          tierId: 'aurora',
          codeTtlMs: 900_000,
          codeHasher: UNUSED_HASHER,
        }),
        {
          message: 'aurora is a state tier; state tiers have no admins or registrars',
        },
      );
      await assert.rejects(
        bootstrapAdmin(pool, { codeTtlMs: 900_000, codeHasher: UNUSED_HASHER }),
        FEDERAL_UNBOUND,
      );
      const { rows } = await pool.query('SELECT 1 FROM principals');
      assert.equal(rows.length, 0);
    } finally {
      await pool.end();
    }
  });

  it('the CLI with --tier federal prints a code that enrolls an admin', async () => {
    const url = testDb('federal').app;
    const password = decodeURIComponent(new URL(url).password);
    // This time the key comes from a keys dir (VS_KEYS_DIR), as the launcher's would.
    const keysDir = join(tmp, 'keys');
    await mkdir(keysDir, { recursive: true });
    await writeFile(
      tierKeyPath(keysDir, 'federal'),
      JSON.stringify({
        format: 'vs-tier-key/v1',
        tierId: 'federal',
        algorithm: 'Ed25519',
        secretKey: bytesToB64u(FEDERAL.secretKey),
        publicKey: bytesToB64u(FEDERAL.publicKey),
        createdAt: '2026-12-01T00:00:00.000Z',
      }),
      { mode: 0o600 },
    );
    const envFile = join(tmp, 'federal.env');
    await writeFile(envFile, `DATABASE_URL_FEDERAL=${url}\nVS_KEYS_DIR=${keysDir}\n`);
    const { code, stdout, stderr } = await runCli(
      ['--tier', 'federal', '--env-file', envFile],
      await writeTestConfig(tmp),
    );
    assert.equal(code, 0, stderr);
    assert.equal(stderr, '');
    for (const text of [stdout, stderr]) {
      assert.ok(!text.includes(url), 'URL printed');
      assert.ok(!text.includes(password), 'password printed');
    }
    const lines = stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, 3, stdout);
    const m =
      /^Election admin enrollment code for Federal: ([0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4})$/.exec(
        lines[0] ?? '',
      );
    assert.ok(m, lines[0]);
    assert.match(lines[1] ?? '', /^It expires at \d{2}:\d{2} \(in 15 minutes\) and works once\.$/);
    assert.equal(
      lines[2],
      `Open the website's /enroll page, choose "Federal election office" and enter the code.`,
    );

    h.clock.ms = Date.now();
    const va = newAuthenticator();
    const options = await registerOptions(h.app, { code: m[1] as string });
    assert.equal(options.role, 'admin');
    const res = await registerVerify(h.app, options.challengeId, createWith(va, options));
    assert.equal(res.statusCode, 200, res.body);
    const { session } = await login(h.app, va);
    assert.equal(session.role, 'admin');
    assert.equal(session.countyId, 'federal');
  });
});
