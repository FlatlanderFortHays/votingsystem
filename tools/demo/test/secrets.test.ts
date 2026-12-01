// demo-data/ files (Phase 4a spec 4.12, 8.2, 8.3): secrets.json is 0600 (off win32) and covers
// every role; the first-run states; the redactor; the port plan; the summary prints no password.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { listDatabaseSpecs } from '@vs/db/plan';
import { listTiers } from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import { DemoStateError, inspectDatabaseState } from '../src/database.js';
import { localDatabaseUrls } from '../src/env.js';
import { demoPaths, type DemoPaths } from '../src/paths.js';
import { busyPorts, demoPorts, duplicatePorts, portInUse } from '../src/ports.js';
import { createRedactor } from '../src/redact.js';
import {
  allPasswords,
  DEMO_INFO_FORMAT,
  ensurePrivateDir,
  generateDemoSecrets,
  missingRoles,
  passwordMap,
  readDemoSecrets,
  writePrivateJson,
} from '../src/secrets.js';
import { formatSummary } from '../src/summary.js';

const cfg = loadJurisdictionsConfig(TEST_CONFIG_PATH);
const isWin = process.platform === 'win32';

describe('demo secrets and state', () => {
  let root: string;
  let paths: DemoPaths;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'vs-demo-secrets-'));
    paths = demoPaths(root);
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('generates a distinct password for the superuser and every demo role', () => {
    const s = generateDemoSecrets(cfg);
    const roles = listDatabaseSpecs(cfg, 'demo').flatMap((d) => [d.ownerRole, d.appRole]);
    assert.deepEqual(Object.keys(s.roles).sort(), [...roles].sort());
    const all = allPasswords(s);
    assert.equal(new Set(all).size, all.length);
    assert.ok(all.every((p) => p.length >= 32));
    assert.deepEqual(missingRoles(cfg, s), []);
    const partial = { ...s, roles: { ...s.roles } };
    delete partial.roles['vote_county_pine_app'];
    assert.deepEqual(missingRoles(cfg, partial), ['vote_county_pine_app']);
  });

  it('writes secrets.json 0600 in a 0700 demo-data/ (off win32) and reads it back', async () => {
    await ensurePrivateDir(paths.demoData);
    const s = generateDemoSecrets(cfg);
    await writePrivateJson(paths.secretsFile, s);
    assert.deepEqual(await readDemoSecrets(paths.secretsFile), s);
    if (!isWin) {
      assert.equal((await stat(paths.secretsFile)).mode & 0o777, 0o600);
      assert.equal((await stat(paths.demoData)).mode & 0o777, 0o700);
    }
  });

  it('an invalid secrets.json is refused naming fields only', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vs-demo-bad-'));
    try {
      const p = join(dir, 'secrets.json');
      await writeFile(
        p,
        JSON.stringify({ format: 'vs-demo-secrets/v1', superuserPassword: 'short-secret-x' }),
      );
      await assert.rejects(readDemoSecrets(p), (e: unknown) => {
        assert.ok(e instanceof Error);
        assert.match(e.message, /fields: .*superuserPassword|fields: .*roles/);
        assert.equal(e.message.includes('short-secret-x'), false);
        return true;
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('first run, finished first run, and the two broken states', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vs-demo-state-'));
    const p = demoPaths(dir);
    try {
      assert.deepEqual(await inspectDatabaseState(p, cfg), { kind: 'first_run' });
      // A database folder without secrets.json: nobody can log in to it.
      await mkdir(p.pgDir, { recursive: true });
      await writeFile(join(p.pgDir, 'PG_VERSION'), '18');
      await assert.rejects(inspectDatabaseState(p, cfg), DemoStateError);
      // secrets.json without demo.json: a first run that did not finish.
      const s = generateDemoSecrets(cfg);
      await writePrivateJson(p.secretsFile, s);
      await assert.rejects(inspectDatabaseState(p, cfg), /did not finish.*--reset --yes/);
      await writePrivateJson(p.demoFile, {
        format: DEMO_INFO_FORMAT,
        instanceId: '00000000-0000-4000-8000-000000000001',
        bootstrappedAt: '2026-12-01T00:00:00.000Z',
        pgPort: 8690,
      });
      const ready = await inspectDatabaseState(p, cfg);
      assert.equal(ready.kind, 'ready');
      // demo-data/ made for another config (a role is missing).
      const other = structuredClone(cfg);
      other.states[0]?.counties.push({
        id: 'birch',
        name: 'Birch County',
        database: 'vote_county_birch',
        devPort: 8699,
        publicUrl: null,
        publicKey: null,
      });
      await assert.rejects(inspectDatabaseState(p, other), /another config/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('demo redactor', () => {
  it('removes passwords (raw and URL-encoded) and any postgres URL credentials', () => {
    const s = generateDemoSecrets(cfg);
    const r = createRedactor(allPasswords(s));
    const urls = localDatabaseUrls(cfg, passwordMap(s), 8690);
    const message = `connect failed: ${urls.DATABASE_URL_PINE} (password ${s.superuserPassword})`;
    const red = r(message);
    for (const p of allPasswords(s)) assert.equal(red.includes(p), false);
    assert.match(red, /postgres:\/\/\*\*\*@127\.0\.0\.1:8690\/vote_county_pine/);
    assert.equal(r('postgresql://someone:other-pw@otherhost/x'), 'postgresql://***@otherhost/x');
    const odd = createRedactor(['p@ss/w0rd&more']);
    assert.equal(odd(`a ${encodeURIComponent('p@ss/w0rd&more')} b p@ss/w0rd&more`), 'a *** b ***');
    assert.equal(r('nothing secret here'), 'nothing secret here');
  });
});

describe('demo ports and summary', () => {
  it('plans every tier port plus PostgreSQL, simulator and web; finds duplicates', () => {
    const uses = demoPorts(cfg, {
      pgPort: 8690,
      simPort: 8700,
      sim: true,
      web: true,
      webPort: 5173,
    });
    assert.equal(uses.length, listTiers(cfg).length + 3);
    assert.deepEqual(duplicatePorts(uses), []);
    const noSimWeb = demoPorts(cfg, {
      pgPort: 8690,
      simPort: 8700,
      sim: false,
      web: false,
      webPort: 5173,
    });
    assert.equal(noSimWeb.length, listTiers(cfg).length + 1);
    const clash = demoPorts(cfg, {
      pgPort: cfg.federal.devPort,
      simPort: 8700,
      sim: true,
      web: false,
      webPort: 5173,
    });
    assert.match(duplicatePorts(clash)[0] ?? '', /used by both PostgreSQL and tier federal/);
  });

  it('detects a busy port', async () => {
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    try {
      assert.equal(await portInUse(port), true);
      const busy = await busyPorts([{ port, label: 'x' }]);
      assert.deepEqual(busy, [{ port, label: 'x' }]);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
    assert.equal(await portInUse(port), false);
  });

  it('the summary names the ports and URLs and holds no password', async () => {
    const s = generateDemoSecrets(cfg);
    const lines = formatSummary(cfg, {
      web: true,
      webOrigin: 'http://localhost:5173',
      sim: true,
      simPort: 8700,
      pgPort: 8690,
      pgDir: '/repo/demo-data/pg',
    });
    const text = lines.join('\n');
    assert.match(text, /http:\/\/localhost:5173\//);
    assert.match(text, /http:\/\/127\.0\.0\.1:8700\/sim\/status/);
    assert.match(text, /127\.0\.0\.1:8690/);
    assert.match(text, /Press Ctrl\+C to stop/);
    for (const t of listTiers(cfg)) assert.ok(text.includes(`${t.id}:${t.devPort}`), t.id);
    for (const p of allPasswords(s)) assert.equal(text.includes(p), false);
    // The secrets file itself is never part of anything printed.
    assert.equal(text.includes('secrets.json'), false);
  });
});
