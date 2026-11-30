// `npm test [-- <path-prefix> ...]`: start a throwaway local PostgreSQL, bootstrap it with the same
// statements the real host gets (db/plan.ts), then run every test file with node:test, one file
// at a time so each file owns the test databases while it runs. Never touches a remote database.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import {
  buildBootstrapPlan,
  connectionUrl,
  generatePassword,
  listDatabaseSpecs,
  type DatabaseSpec,
} from '@vs/db/plan';
import { envSuffix } from '@vs/shared';
import { loadJurisdictionsConfig, REPO_ROOT } from '@vs/shared/node';

const SEARCH_ROOTS = ['packages', 'services', 'tools', 'db', 'web'];
const TEST_FILE_RE = /(^|\/)test\/.*\.test\.ts$/;
// STATES_FP_KEY (K_states) too: a developer shell value must never reach test processes.
const STRIPPED_ENV_RE = [
  /^(MIGRATION_)?DATABASE_URL/,
  /^TIER_SIGNING_KEY/,
  /^(REMOTE_)?TEST_/,
  /^STATES_FP_KEY$/,
];
const HOST = '127.0.0.1';

async function collectTestFiles(prefixes: readonly string[]): Promise<string[]> {
  const files: string[] = [];
  for (const root of SEARCH_ROOTS) {
    let entries: string[];
    try {
      entries = await readdir(join(REPO_ROOT, root), { recursive: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const rel = `${root}/${entry.split('\\').join('/')}`;
      const parts = rel.split('/');
      if (parts.includes('node_modules') || parts.includes('dist')) continue;
      if (!TEST_FILE_RE.test(rel)) continue;
      if (prefixes.length > 0 && !prefixes.some((p) => rel.startsWith(p))) continue;
      files.push(rel);
    }
  }
  return files.sort();
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, HOST, () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function runStatement(url: string, statements: readonly string[]): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    // One statement per query: CREATE DATABASE cannot run inside a transaction block.
    for (const sql of statements) await client.query(sql);
  } finally {
    await client.end();
  }
}

function normalisePrefix(p: string): string {
  return p.split('\\').join('/').replace(/^\.\//, '');
}

async function main(): Promise<number> {
  const prefixes = process.argv.slice(2).map(normalisePrefix);
  const files = await collectTestFiles(prefixes);
  if (files.length === 0) {
    console.error(
      `[test] no test files found${prefixes.length ? ` for ${prefixes.join(', ')}` : ''}`,
    );
    return 1;
  }

  const cfg = loadJurisdictionsConfig();
  const tmp = await mkdtemp(join(tmpdir(), 'vs-pgtest-'));
  const port = await freePort();
  const superPassword = randomBytes(24).toString('base64url');
  const logBuffer: string[] = [];
  const buffer = (m: string): void => {
    logBuffer.push(m);
    if (logBuffer.length > 500) logBuffer.shift();
  };
  const cluster = new EmbeddedPostgres({
    databaseDir: join(tmp, 'data'),
    port,
    user: 'postgres',
    password: superPassword,
    authMethod: 'scram-sha-256',
    persistent: false,
    initdbFlags: ['--encoding=UTF8', '--locale=C', '--no-sync'],
    postgresFlags: [
      '-c',
      `listen_addresses=${HOST}`,
      '-c',
      'fsync=off',
      '-c',
      'synchronous_commit=off',
      '-c',
      'full_page_writes=off',
      '-c',
      'max_connections=100',
    ],
    onLog: (m) => buffer(m),
    onError: (m) => buffer(String(m)),
  });

  let child: ChildProcess | null = null;
  let signalled = false;
  let started = false;
  const onSignal = (): void => {
    signalled = true;
    child?.kill();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    try {
      await cluster.initialise();
      await cluster.start();
      started = true;
    } catch (error) {
      console.error('[test] could not start the embedded PostgreSQL:');
      console.error(logBuffer.join('\n'));
      console.error(error);
      return 1;
    }

    const superUrl = connectionUrl('postgres', superPassword, HOST, port, 'postgres');
    const specs = listDatabaseSpecs(cfg, 'all');
    const passwords = new Map<string, string>();
    for (const s of specs) {
      passwords.set(s.ownerRole, generatePassword());
      passwords.set(s.appRole, generatePassword());
    }
    const plan = buildBootstrapPlan(cfg, 'all', passwords);
    await runStatement(superUrl, plan.cluster);
    for (const group of plan.perDatabase) {
      const url = connectionUrl('postgres', superPassword, HOST, port, group.database);
      await runStatement(url, group.statements);
    }

    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      if (STRIPPED_ENV_RE.some((re) => re.test(key))) continue;
      env[key] = value;
    }
    const urls = (s: DatabaseSpec): { app: string; owner: string } => ({
      app: connectionUrl(s.appRole, passwords.get(s.appRole) as string, HOST, port, s.database),
      owner: connectionUrl(
        s.ownerRole,
        passwords.get(s.ownerRole) as string,
        HOST,
        port,
        s.database,
      ),
    });
    env.VS_TEST = '1';
    env.NODE_ENV = 'test';
    env.TEST_PG_SUPERUSER_URL = superUrl;
    for (const s of specs) {
      const { app, owner } = urls(s);
      if (s.purpose === 'test' && s.testKind !== null) {
        const suffix = s.testKind.toUpperCase();
        env[`TEST_DATABASE_URL_${suffix}`] = app;
        env[`TEST_MIGRATION_DATABASE_URL_${suffix}`] = owner;
      } else if (s.tierId !== null) {
        const suffix = envSuffix(s.tierId);
        env[`TEST_DEMO_DATABASE_URL_${suffix}`] = app;
        env[`TEST_DEMO_MIGRATION_DATABASE_URL_${suffix}`] = owner;
      }
    }

    if (signalled) return 130;
    const args = [
      '--import',
      'tsx',
      '--test',
      '--test-concurrency=1',
      '--test-timeout=120000',
      '--test-reporter=spec',
      ...files.map((f) => join(REPO_ROOT, f)),
    ];
    const proc = spawn(process.execPath, args, { cwd: REPO_ROOT, env, stdio: 'inherit' });
    child = proc;
    const code = await new Promise<number>((resolve) => {
      proc.on('error', (error) => {
        console.error(`[test] could not start node --test: ${error.message}`);
        resolve(1);
      });
      proc.on('exit', (c, sig) => resolve(c ?? (sig ? 1 : 0)));
    });
    return signalled ? 130 : code;
  } finally {
    if (started) {
      try {
        await cluster.stop();
      } catch (error) {
        console.error(`[test] stopping PostgreSQL failed: ${(error as Error).message}`);
      }
    }
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

process.exitCode = await main();
