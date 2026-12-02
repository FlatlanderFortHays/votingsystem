// Hosted mode's planning pieces (hosting spec 2.2-2.4): host-data/ paths, the root refusal, keys
// verify-only (nothing is ever created), the state messages naming host-data/ and npm run host,
// the summary and ready line (no password, no URL credentials, no host but 127.0.0.1 and the web
// origin), and the port plan with the front proxy.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { generateMissingKeys } from '@vs/keys';
import { HOST_PROXY_DEFAULT_PORT, listTiers } from '@vs/shared';
import {
  loadJurisdictionsConfig,
  statesFpKeyPath,
  TEST_CONFIG_PATH,
  tierKeyPath,
} from '@vs/shared/node';
import { DemoStateError, inspectDatabaseState } from '../src/database.js';
import {
  formatHostedSummary,
  hostedPostgresLogLine,
  hostedReadyLine,
  ROOT_REFUSAL,
  runsAsRoot,
} from '../src/hosted.js';
import {
  DemoKeysError,
  keyFilePaths,
  looseKeyFiles,
  prepareKeys,
  verifyHostedKeys,
} from '../src/keys.js';
import { demoPaths, hostedPaths } from '../src/paths.js';
import { demoPorts, duplicatePorts } from '../src/ports.js';
import { createRedactor } from '../src/redact.js';
import { generateDemoSecrets, allPasswords } from '../src/secrets.js';
import {
  folderBytes,
  HOSTED_STORAGE_LIMITS,
  measureStorage,
  startStorageGuard,
  storageIsLow,
  type StorageMeasure,
} from '../src/storage.js';
import { formatSummary } from '../src/summary.js';

const cfg = loadJurisdictionsConfig(TEST_CONFIG_PATH);

describe('hostedPaths', () => {
  it('keeps everything but keys/ in <root>/host-data', () => {
    const root = join('/', 'srv', 'checkout');
    const p = hostedPaths(root);
    const h = join(root, 'host-data');
    assert.equal(p.mode, 'hosted');
    assert.equal(p.command, 'npm run host');
    assert.equal(p.dataName, 'host-data');
    assert.equal(p.demoData, h);
    assert.equal(p.pgDir, join(h, 'pg'));
    assert.equal(p.postmasterPid, join(h, 'pg', 'postmaster.pid'));
    assert.equal(p.secretsFile, join(h, 'secrets.json'));
    assert.equal(p.demoFile, join(h, 'demo.json'));
    assert.equal(p.simData, join(h, 'sim-data'));
    assert.equal(p.trustees, join(h, 'trustees'));
    const dev = demoPaths(root);
    assert.equal(p.keys, dev.keys, 'keys/ is shared with the dev demo');
    assert.equal(p.webDir, dev.webDir);
    assert.equal(dev.mode, 'dev');
    assert.equal(dev.command, 'npm run demo');
    assert.equal(dev.dataName, 'demo-data');
    for (const k of [
      'demoData',
      'pgDir',
      'secretsFile',
      'demoFile',
      'simData',
      'trustees',
    ] as const) {
      assert.notEqual(p[k], dev[k], k);
    }
  });
});

describe('root refusal', () => {
  it('refuses uid 0 only; no getuid (Windows) is never root', () => {
    assert.equal(
      runsAsRoot(() => 0),
      true,
    );
    assert.equal(
      runsAsRoot(() => 1000),
      false,
    );
    assert.equal(runsAsRoot(undefined), false);
    assert.match(ROOT_REFUSAL, /^\[demo\] hosted mode refuses to run as root/);
  });
});

describe('hosted keys: verify only', () => {
  let dir: string;
  let configPath: string;
  let keysDir: string;
  let keyed: ReturnType<typeof loadJurisdictionsConfig>;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'vs-host-keys-'));
    // A copy of the fixture without public keys, then keys made for it like keys:generate does.
    const raw = JSON.parse(await readFile(TEST_CONFIG_PATH, 'utf8')) as {
      federal: { publicKey: string | null };
      states: { publicKey: string | null; counties: { publicKey: string | null }[] }[];
    };
    raw.federal.publicKey = null;
    for (const s of raw.states) {
      s.publicKey = null;
      for (const c of s.counties) c.publicKey = null;
    }
    configPath = join(dir, 'config.json');
    keysDir = join(dir, 'keys');
    await writeFile(configPath, JSON.stringify(raw, null, 2));
    await generateMissingKeys({ configPath, keysDir });
    keyed = loadJurisdictionsConfig(configPath);
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('passes when every key matches; creates and changes nothing', async () => {
    const files = (await readdir(keysDir)).sort();
    const configBefore = await readFile(configPath, 'utf8');
    const lines: string[] = [];
    const got = await prepareKeys(configPath, keysDir, (l) => lines.push(l), { create: false });
    assert.deepEqual(
      listTiers(got).map((t) => t.publicKey),
      listTiers(keyed).map((t) => t.publicKey),
    );
    assert.deepEqual((await readdir(keysDir)).sort(), files);
    assert.equal(await readFile(configPath, 'utf8'), configBefore);
    assert.deepEqual(lines, []);
  });

  it('a missing tier key is a DemoKeysError naming the tier; nothing is created', async () => {
    const path = tierKeyPath(keysDir, 'pine');
    const saved = await readFile(path, 'utf8');
    await unlink(path);
    try {
      await assert.rejects(
        prepareKeys(configPath, keysDir, () => undefined, { create: false }),
        (e: unknown) => {
          assert.ok(e instanceof DemoKeysError);
          assert.match(e.message, /^hosted mode never creates keys: copy keys\/ from the machine/);
          assert.match(e.message, /\(problem: pine\)$/);
          return true;
        },
      );
      assert.equal((await readdir(keysDir)).includes('pine.key'), false, 'not recreated');
    } finally {
      await writeFile(path, saved);
    }
  });

  it('a missing or invalid states_fp.key is a DemoKeysError naming states_fp', async () => {
    const path = statesFpKeyPath(keysDir);
    const saved = await readFile(path, 'utf8');
    try {
      await unlink(path);
      assert.throws(() => verifyHostedKeys(keyed, keysDir), /\(problem: states_fp\)$/);
      assert.equal((await readdir(keysDir)).includes('states_fp.key'), false, 'not recreated');
      await writeFile(path, '{"format":"nope"}');
      assert.throws(() => verifyHostedKeys(keyed, keysDir), DemoKeysError);
    } finally {
      await writeFile(path, saved);
    }
    verifyHostedKeys(keyed, keysDir);
  });

  it('keys made for another config are refused (all mismatching tiers named)', () => {
    // The fixture pins other public keys than the ones generated here.
    assert.throws(
      () => verifyHostedKeys(cfg, keysDir),
      (e: unknown) =>
        e instanceof DemoKeysError &&
        listTiers(cfg).every((t) => e.message.includes(t.id)) &&
        !e.message.includes('states_fp'),
    );
  });

  it('never prints a key: the error names files by tier id only', async () => {
    const pine = JSON.parse(await readFile(tierKeyPath(keysDir, 'pine'), 'utf8')) as {
      secretKey: string;
    };
    try {
      verifyHostedKeys(cfg, keysDir);
    } catch (e) {
      assert.equal((e as Error).message.includes(pine.secretKey), false);
    }
  });

  it('warns about key files readable by group or others (POSIX only)', () => {
    const files = keyFilePaths(keyed, keysDir);
    assert.equal(files.length, listTiers(keyed).length + 1);
    assert.equal(files.at(-1), statesFpKeyPath(keysDir));
    const modes = new Map(files.map((f) => [f, 0o100600]));
    modes.set(tierKeyPath(keysDir, 'cedar'), 0o100640);
    modes.set(statesFpKeyPath(keysDir), 0o100604);
    const modeOf = (p: string): number => {
      const m = modes.get(p);
      if (m === undefined) throw new Error('ENOENT');
      return m;
    };
    assert.deepEqual(looseKeyFiles(files, 'linux', modeOf), [
      tierKeyPath(keysDir, 'cedar'),
      statesFpKeyPath(keysDir),
    ]);
    assert.deepEqual(looseKeyFiles(files, 'win32', modeOf), []);
    assert.deepEqual(looseKeyFiles(['/missing'], 'linux', modeOf), []);
  });
});

describe('hosted database state messages', () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'vs-host-state-'));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('name host-data/ and npm run host -- --reset --yes', async () => {
    const p = hostedPaths(dir);
    assert.deepEqual(await inspectDatabaseState(p, cfg), { kind: 'first_run' });
    await mkdir(p.demoData, { recursive: true });
    await writeFile(p.secretsFile, JSON.stringify(generateDemoSecrets(cfg)));
    await assert.rejects(inspectDatabaseState(p, cfg), (e: unknown) => {
      assert.ok(e instanceof DemoStateError);
      assert.match(e.message, /host-data\/demo\.json is missing/);
      assert.match(e.message, /npm run host -- --reset --yes$/);
      assert.equal(e.message.includes('demo-data'), false);
      return true;
    });
  });
});

describe('hosted summary and ready line', () => {
  it('show the proxy, health, prefixes, origin and tiers; never a secret or another host', () => {
    const secrets = generateDemoSecrets(cfg);
    const lines = formatHostedSummary(cfg, {
      proxyPort: 8790,
      webOrigin: cfg.web.production.origin,
      simPort: 8700,
      pgPort: 8690,
      pgDir: join('/srv', 'checkout', 'host-data', 'pg'),
      visitorRateMultiplier: 1,
    });
    const ready = hostedReadyLine(8790, listTiers(cfg).length);
    assert.equal(
      ready,
      '[demo] ready (hosted): front proxy on http://127.0.0.1:8790, 6 tiers, simulator in public mode',
    );
    const text = [...lines, ready].join('\n');
    for (const s of [
      'http://127.0.0.1:8790',
      '/healthz',
      '/api/federal',
      '/api/state/',
      '/api/county/',
      '/sim',
      cfg.web.production.origin,
      '127.0.0.1:8700',
      '127.0.0.1:8690',
      'host-data',
      'Stop with Ctrl+C or SIGTERM',
      'SIMULATION',
    ]) {
      assert.ok(text.includes(s), s);
    }
    for (const t of listTiers(cfg)) assert.ok(text.includes(`${t.id}:${t.devPort}`), t.id);
    for (const pw of allPasswords(secrets)) assert.equal(text.includes(pw), false);
    assert.equal(/postgres(ql)?:\/\//i.test(text), false, 'no connection URL');
    assert.equal(/:\/\/[^/\s]*@/.test(text), false, 'no URL credentials');
    // The only URL hosts are loopback and the public web origin.
    const hosts = [...text.matchAll(/https?:\/\/([^/\s:]+)/g)].map((m) => m[1]);
    const origin = new URL(cfg.web.production.origin).hostname;
    for (const h of hosts) assert.ok(h === '127.0.0.1' || h === origin, h);
    // The redactor would not change a thing.
    assert.equal(createRedactor(allPasswords(secrets))(text), text);
    // The dev summary is untouched by hosted mode.
    const dev = formatSummary(cfg, {
      web: true,
      webOrigin: cfg.web.dev.origin,
      sim: true,
      simPort: 8700,
      pgPort: 8690,
      pgDir: 'demo-data/pg',
    }).join('\n');
    assert.ok(dev.includes('Press Ctrl+C to stop.'));
  });
});

describe('hosted port plan', () => {
  it('adds the front proxy, no web dev server; duplicates are named', () => {
    const uses = demoPorts(cfg, {
      pgPort: 8690,
      simPort: 8700,
      sim: true,
      web: false,
      webPort: 5173,
      proxyPort: HOST_PROXY_DEFAULT_PORT,
    });
    assert.deepEqual(uses.at(-1), { port: 8790, label: 'front proxy' });
    assert.equal(
      uses.some((u) => u.label === 'web dev server'),
      false,
    );
    assert.equal(uses.length, 1 + listTiers(cfg).length + 1 + 1);
    assert.deepEqual(duplicatePorts(uses), []);
    const clash = demoPorts(cfg, {
      pgPort: 8690,
      simPort: 8700,
      sim: true,
      web: false,
      webPort: 5173,
      proxyPort: 8700,
    });
    assert.deepEqual(duplicatePorts(clash), [
      'port 8700 is used by both simulator and front proxy',
    ]);
    // The dev plan has no proxy (null or absent).
    const dev = demoPorts(cfg, {
      pgPort: 8690,
      simPort: 8700,
      sim: true,
      web: true,
      webPort: 5173,
      proxyPort: null,
    });
    assert.equal(
      dev.some((u) => u.label === 'front proxy'),
      false,
    );
  });
});

// Review F2: the open demo's append-only tables can grow without end, so a guard keeps storage
// bounded (the proxy refuses POSTs while it says low).
describe('hosted storage guard', () => {
  const GIB = 1024 ** 3;

  it('low when free disk is short or the data folder too big', () => {
    const limits = { minFreeBytes: 10, maxDataBytes: 100 };
    assert.equal(storageIsLow({ freeBytes: 10, dataBytes: 100 }, limits), false);
    assert.equal(storageIsLow({ freeBytes: 9, dataBytes: 0 }, limits), true);
    assert.equal(storageIsLow({ freeBytes: 1e12, dataBytes: 101 }, limits), true);
    assert.deepEqual(HOSTED_STORAGE_LIMITS, { minFreeBytes: 1 * GIB, maxDataBytes: 6 * GIB });
  });

  it('measures a folder (files only, nested) and its file system', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vs-storage-'));
    try {
      await mkdir(join(root, 'a', 'b'), { recursive: true });
      await writeFile(join(root, 'one'), 'x'.repeat(1000));
      await writeFile(join(root, 'a', 'b', 'two'), 'y'.repeat(234));
      assert.equal(await folderBytes(root), 1234);
      assert.equal(await folderBytes(join(root, 'missing')), 0);
      const m = await measureStorage(root);
      assert.equal(m.dataBytes, 1234);
      assert.ok(m.freeBytes > 0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reports each change once, keeps the verdict when a measurement fails', async () => {
    const lines: string[] = [];
    let next: StorageMeasure | Error = { freeBytes: 5 * GIB, dataBytes: 1 * GIB };
    const guard = startStorageGuard({
      dir: '/unused',
      name: 'host-data',
      resetCommand: 'npm run host -- --reset --yes',
      intervalMs: 0,
      log: (l) => lines.push(l),
      measure: async () => {
        if (next instanceof Error) throw next;
        return next;
      },
    });
    try {
      assert.equal(guard.low(), false);
      assert.equal(await guard.check(), false);
      assert.equal(lines.length, 0);
      next = { freeBytes: 5 * GIB, dataBytes: 7 * GIB };
      assert.equal(await guard.check(), true);
      assert.equal(guard.low(), true);
      assert.equal(await guard.check(), true);
      assert.equal(lines.length, 1);
      assert.match(
        lines[0] ?? '',
        /^\[demo\] storage low: 5120 MiB free, host-data holds 7168 MiB/,
      );
      assert.match(lines[0] ?? '', /npm run host -- --reset --yes/);
      next = Object.assign(new Error('nope'), { code: 'EIO' });
      assert.equal(await guard.check(), true, 'the last verdict stays');
      await guard.check();
      assert.equal(lines.filter((l) => l.includes('could not measure host-data (EIO)')).length, 1);
      next = { freeBytes: 5 * GIB, dataBytes: 1 * GIB };
      assert.equal(await guard.check(), false);
      assert.match(lines.at(-1) ?? '', /^\[demo\] storage ok again/);
    } finally {
      guard.stop();
    }
  });
});

describe('hosted PostgreSQL log lines (review F2)', () => {
  it('passes only server-level failures, never query text or values', () => {
    for (const line of [
      '2026-12-02 10:00:00 UTC [123] FATAL:  could not open shared memory segment "/PostgreSQL.1"',
      '2026-12-02 10:00:00 UTC [123] PANIC:  could not write to file "pg_wal/xlogtemp.1": No space left on device',
      '2026-12-02 10:00:00 UTC [1] LOG:  server process (PID 99) was terminated by signal 9: Killed',
      '2026-12-02 10:00:00 UTC [1] LOG:  database system is shut down',
    ]) {
      assert.equal(hostedPostgresLogLine(line), `[postgres] ${line}`, line);
    }
    for (const line of [
      '2026-12-02 10:00:00 UTC [5] ERROR:  duplicate key value violates unique constraint "x"',
      '2026-12-02 10:00:00 UTC [5] DETAIL:  Key (licence_number)=(D1234567) already exists.',
      '2026-12-02 10:00:00 UTC [5] STATEMENT:  INSERT INTO applications VALUES ($1)',
      '2026-12-02 10:00:00 UTC [5] DETAIL:  FATAL hint in a detail line',
      '2026-12-02 10:00:00 UTC [1] LOG:  checkpoint complete',
    ]) {
      assert.equal(hostedPostgresLogLine(line), null, line);
    }
    assert.equal(hostedPostgresLogLine(`FATAL: ${'x'.repeat(1000)}`)?.length, 311);
  });
});
