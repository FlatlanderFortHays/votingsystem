import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { describe, test } from 'node:test';
import { generateMissingKeys } from '@vs/keys';
import { envSuffix, listTiers } from '@vs/shared';
import { loadJurisdictionsConfig, REPO_ROOT, TEST_CONFIG_PATH } from '@vs/shared/node';
import { demoDb, underHarness } from '@vs/test-harness/env';
import { formatLogLine, planInstances, SERVICE_ENTRY } from '../src/launcher.js';

const cfg = loadJurisdictionsConfig(TEST_CONFIG_PATH);
const TIERS = listTiers(cfg);

function fakeEnv(): Record<string, string> {
  const env: Record<string, string> = {
    PATH: '/usr/bin',
    LOG_LEVEL: 'debug',
    TEST_DATABASE_URL_COUNTY: 'postgres://leak',
    REMOTE_TEST_DATABASE_URL_STATE: 'postgres://leak',
    TIER_SIGNING_KEY_CEDAR: 'cedar-secret',
  };
  for (const t of TIERS) {
    const s = envSuffix(t.id);
    env[`DATABASE_URL_${s}`] = `postgres://${t.id}_app@127.0.0.1/${t.database}`;
    env[`MIGRATION_DATABASE_URL_${s}`] = `postgres://${t.id}_owner@127.0.0.1/${t.database}`;
  }
  return env;
}

const OPTIONS = { configPath: '/cfg/jurisdictions.json', keysDir: '/keys' };

describe('planInstances', () => {
  test('six instances in listTiers order with dev ports and isolated env', () => {
    const { instances, missing } = planInstances(cfg, fakeEnv(), OPTIONS);
    assert.deepEqual(missing, []);
    assert.deepEqual(
      instances.map((i) => [i.tierId, i.kind, i.port]),
      TIERS.map((t) => [t.id, t.kind, t.devPort]),
    );
    const pine = instances.find((i) => i.tierId === 'pine');
    assert.ok(pine);
    assert.equal(pine.entry, SERVICE_ENTRY.county);
    assert.equal(pine.env.DATABASE_URL, 'postgres://pine_app@127.0.0.1/vote_county_pine');
    assert.equal(
      pine.env.MIGRATION_DATABASE_URL,
      'postgres://pine_owner@127.0.0.1/vote_county_pine',
    );
    assert.equal(pine.env.TIER_ID, 'pine');
    assert.equal(pine.env.PORT, '8611');
    assert.equal(pine.env.HOST, '127.0.0.1');
    assert.equal(pine.env.VS_CONFIG_PATH, OPTIONS.configPath);
    assert.equal(pine.env.VS_KEYS_DIR, OPTIONS.keysDir);
    assert.equal(pine.env.VS_PEER_MODE, 'dev');
    assert.equal(pine.env.LOG_LEVEL, 'debug');
    assert.equal(pine.env.TIER_SIGNING_KEY, undefined);
    for (const key of Object.keys(pine.env)) {
      assert.doesNotMatch(key, /^(MIGRATION_)?DATABASE_URL_|^TIER_SIGNING_KEY_|^(REMOTE_)?TEST_/);
    }
    assert.equal(pine.env.DATABASE_URL_CEDAR, undefined);
    const cedar = instances.find((i) => i.tierId === 'cedar');
    assert.equal(cedar?.env.TIER_SIGNING_KEY, 'cedar-secret');
  });

  test('VS_PEER_MODE from the environment is kept', () => {
    const { instances } = planInstances(cfg, { ...fakeEnv(), VS_PEER_MODE: 'public' }, OPTIONS);
    assert.ok(instances.every((i) => i.env.VS_PEER_MODE === 'public'));
  });

  test('every missing variable is reported', () => {
    const env = fakeEnv();
    delete env.DATABASE_URL_PINE;
    env.DATABASE_URL_HARBOR = '';
    delete env.MIGRATION_DATABASE_URL_CEDAR; // optional
    const { missing } = planInstances(cfg, env, OPTIONS);
    assert.deepEqual(missing, ['DATABASE_URL_PINE', 'DATABASE_URL_HARBOR']);
  });

  test('--only selects instances', () => {
    const { instances } = planInstances(cfg, fakeEnv(), { ...OPTIONS, only: ['pine', 'aurora'] });
    assert.deepEqual(
      instances.map((i) => i.tierId),
      ['aurora', 'pine'],
    );
    assert.throws(() => planInstances(cfg, fakeEnv(), { ...OPTIONS, only: ['nowhere'] }));
  });
});

describe('formatLogLine', () => {
  test('pino JSON line', () => {
    const t = new Date(2026, 10, 30, 9, 5, 7);
    const line = JSON.stringify({
      level: 30,
      time: t.getTime(),
      msg: 'request completed',
      reqId: 'req-1',
      req: { method: 'GET', url: '/health' },
      res: { statusCode: 200 },
    });
    assert.equal(
      formatLogLine('pine', line),
      '[pine    ] 09:05:07 INFO  request completed reqId=req-1 GET /health -> 200',
    );
    const err = JSON.stringify({
      level: 50,
      time: t.getTime(),
      msg: 'boom',
      err: { message: 'x' },
    });
    assert.equal(formatLogLine('federal', err), '[federal ] 09:05:07 ERROR boom err=x');
  });

  test('plain text is printed verbatim', () => {
    assert.equal(formatLogLine('aurora', 'hello {world}'), '[aurora  ] hello {world}');
    assert.equal(formatLogLine('aurora', '{"not":"pino"}'), '[aurora  ] {"not":"pino"}');
  });
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const a = server.address();
      const port = typeof a === 'object' && a !== null ? a.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function portRefuses(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => resolve(true));
  });
}

describe('launcher smoke test', { skip: underHarness() ? false : 'run through npm test' }, () => {
  test('starts all six tiers, serves /health, stops cleanly', { timeout: 150_000 }, async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'vs-launcher-'));
    try {
      const raw = JSON.parse(await readFile(TEST_CONFIG_PATH, 'utf8')) as {
        federal: { devPort: number; publicKey: string | null };
        states: {
          devPort: number;
          publicKey: string | null;
          counties: { devPort: number; publicKey: string | null }[];
        }[];
      };
      const endpoints = [raw.federal, ...raw.states.flatMap((s) => [s, ...s.counties])];
      for (const e of endpoints) {
        e.devPort = await freePort();
        e.publicKey = null;
      }
      const configPath = join(tmp, 'jurisdictions.json');
      const keysDir = join(tmp, 'keys');
      await writeFile(configPath, JSON.stringify(raw, null, 2) + '\n');
      await generateMissingKeys({ configPath, keysDir });
      const tmpCfg = loadJurisdictionsConfig(configPath);
      const tiers = listTiers(tmpCfg);

      const envLines = tiers.flatMap((t) => {
        const db = demoDb(t.id);
        const s = envSuffix(t.id);
        return [`DATABASE_URL_${s}=${db.app}`, `MIGRATION_DATABASE_URL_${s}=${db.owner}`];
      });
      const envFile = join(tmp, 'launcher.env');
      await writeFile(envFile, envLines.join('\n') + '\n');

      const childEnv: Record<string, string> = { RECONCILE_INTERVAL_MS: '1000' };
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined && !/^(MIGRATION_)?DATABASE_URL|^TIER_SIGNING_KEY/.test(k)) {
          childEnv[k] = v;
        }
      }
      const child = spawn(
        process.execPath,
        [
          '--import',
          'tsx',
          join(REPO_ROOT, 'services', 'launcher', 'src', 'main.ts'),
          '--config',
          configPath,
          '--keys-dir',
          keysDir,
          '--env-file',
          envFile,
          '--stop-on-stdin-end',
        ],
        { cwd: REPO_ROOT, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
      );
      const output: string[] = [];
      const exited = new Promise<number | null>((resolve) => child.on('exit', (c) => resolve(c)));
      const ready = new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 90_000);
        for (const stream of [child.stdout, child.stderr]) {
          createInterface({ input: stream }).on('line', (line) => {
            output.push(line);
            if (line.includes('[launcher] ready: 6/6')) {
              clearTimeout(timer);
              resolve(true);
            }
          });
        }
        void exited.then(() => {
          clearTimeout(timer);
          resolve(false);
        });
      });

      try {
        assert.equal(await ready, true, output.slice(-40).join('\n'));
        for (const t of tiers) {
          const res = await fetch(`http://127.0.0.1:${t.devPort}/health`);
          assert.equal(res.status, 200);
          const body = (await res.json()) as { tier: string; kind: string };
          assert.equal(body.tier, t.id);
          assert.equal(body.kind, t.kind);
        }
        const pine = tiers.find((t) => t.id === 'pine');
        const status = await fetch(`http://127.0.0.1:${pine?.devPort}/reconcile/status`);
        assert.equal(status.status, 200);
        await status.body?.cancel();
      } finally {
        child.stdin.end();
      }
      const code = await Promise.race([
        exited,
        new Promise<string>((r) => setTimeout(() => r('timeout'), 15_000)),
      ]);
      if (code === 'timeout') child.kill('SIGKILL');
      assert.equal(code, 0, output.slice(-40).join('\n'));
      for (const t of tiers) assert.equal(await portRefuses(t.devPort), true, t.id);
    } finally {
      await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});
