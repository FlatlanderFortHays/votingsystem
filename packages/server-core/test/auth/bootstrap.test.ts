// The first registrar of a county: bootstrapRegistrar and the admin:bootstrap CLI (spec 10.3, 10.4).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { REPO_ROOT } from '@vs/shared/node';
import { testDb, underHarness } from '@vs/test-harness/env';
import { bootstrapRegistrar } from '../../src/auth/index.js';
import { bindDatabaseToTier, createPool } from '../../src/index.js';
import { resetSchema } from '../helpers/db.js';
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

function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', join(REPO_ROOT, 'tools/admin/src/bootstrap.ts'), ...args],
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
        bootstrapRegistrar(pool, { countyId: 'pine', codeTtlMs: 900_000 }),
        UNBOUND,
      );
    } finally {
      await pool.end();
    }
  });

  it('refuses a migrated database that is not bound to that county', async () => {
    h = await setupAuth();
    await assert.rejects(
      bootstrapRegistrar(h.pool, { countyId: 'pine', codeTtlMs: 900_000 }),
      UNBOUND,
    );
    await bindDatabaseToTier(h.pool, 'pine', 'county');
    await assert.rejects(bootstrapRegistrar(h.pool, { countyId: 'cedar', codeTtlMs: 900_000 }), {
      message: 'database is not bound to county cedar; start the tier once first',
    });
    const { rows } = await h.pool.query('SELECT 1 FROM principals');
    assert.equal(rows.length, 0);
  });

  it('creates a registrar whose code enrolls a registrar passkey', async () => {
    const result = await bootstrapRegistrar(h.pool, {
      countyId: 'pine',
      codeTtlMs: 600_000,
      now: h.clock.now,
    });
    assert.match(
      result.code,
      /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/,
    );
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

  it('the CLI prints a code that enrolls a registrar, and never the database URL', async () => {
    const url = testDb('county').app;
    const password = decodeURIComponent(new URL(url).password);
    const envFile = join(tmp, 'admin.env');
    await writeFile(envFile, `DATABASE_URL_PINE=${url}\n`);
    const { code, stdout, stderr } = await runCli(['--tier', 'pine', '--env-file', envFile]);
    assert.equal(code, 0, stderr);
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
    assert.match(stderr, /admin:bootstrap: Phase 2 supports county tiers only/);
  });
});
