// A local embedded PostgreSQL on 127.0.0.1 (DESIGN 17, 19): the throwaway cluster `npm test` runs
// against (persistent: false, durability off, data deleted on stop) and the demo's database in
// demo-data/pg (persistent: true, default durability, data kept). Never a remote database. The
// superuser password is only ever placed in connection URLs; nothing here prints it.
import { execFile, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import { connectionUrl, type BootstrapPlan } from '@vs/db/plan';

export const LOOPBACK = '127.0.0.1';
const SUPERUSER = 'postgres';
const MAX_LOG_LINES = 500;

/** A free TCP port on 127.0.0.1. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, LOOPBACK, () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

export interface LocalPostgresOptions {
  dataDir: string;
  port: number;
  superuserPassword: string; // never printed
  /** false (npm test): fsync/synchronous_commit/full_page_writes off; stop() deletes dataDir.
   *  true (demo): default durability; the data stays for the next run. */
  persistent: boolean;
  maxConnections?: number; // default 100
  onLog?: (line: string) => void; // default: only kept for recentLog()
}

export interface LocalPostgres {
  readonly host: '127.0.0.1';
  readonly port: number;
  /** Superuser URL for one database (default 'postgres'). Holds the password: never print it. */
  superuserUrl(database?: string): string;
  /** The last 500 log lines, for start-up error reports. */
  recentLog(): string[];
  /** Resolves when the server process exits, for whatever reason: stop(), a crash, an OOM kill.
   *  A long-running owner (the hosted demo) watches it to stop everything rather than run on with
   *  a dead database. */
  readonly exited: Promise<void>;
  stop(): Promise<void>;
}

/** A start-up failure; `log` holds the cluster's recent log lines (never the password). */
export class LocalPostgresError extends Error {
  readonly log: string[];

  constructor(message: string, log: string[], cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'LocalPostgresError';
    this.log = log;
  }
}

const CLEAN_STOP_TIMEOUT_S = 60;

/** pg_ctl of the Windows binaries package, resolved from embedded-postgres the way it resolves
 *  its own binaries (that package exports only "."). null when it cannot be found. */
async function windowsPgCtl(): Promise<string | null> {
  try {
    const fromEmbedded = createRequire(import.meta.resolve('embedded-postgres'));
    const entry = fromEmbedded.resolve('@embedded-postgres/windows-x64');
    const mod = (await import(pathToFileURL(entry).href)) as { pg_ctl?: unknown };
    return typeof mod.pg_ctl === 'string' ? mod.pg_ctl : null;
  } catch {
    return null;
  }
}

/**
 * A clean ("fast") shutdown of a persistent cluster on Windows. embedded-postgres stops with
 * `taskkill /f /t` there, which is a crash for PostgreSQL: every demo start would then run crash
 * recovery and find a stale postmaster.pid. pg_ctl stop -m fast checkpoints, removes the pid file
 * and exits. Reads embedded-postgres's private `process` field (version pinned exactly): once the
 * server has exited it is cleared, so cluster.stop() returns at once instead of waiting for an exit
 * event that already happened. Returns false (the caller then kills) when anything is unexpected.
 */
async function stopCleanlyOnWindows(
  cluster: EmbeddedPostgres,
  dataDir: string,
  record: (message: string) => void,
): Promise<boolean> {
  if (process.platform !== 'win32') return false;
  const holder = cluster as unknown as { process?: ChildProcess };
  const child = holder.process;
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return false;
  const pgCtl = await windowsPgCtl();
  if (pgCtl === null) return false;
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const ok = await new Promise<boolean>((resolve) => {
    execFile(
      pgCtl,
      ['stop', '-D', dataDir, '-m', 'fast', '-w', '-t', String(CLEAN_STOP_TIMEOUT_S)],
      { windowsHide: true, timeout: (CLEAN_STOP_TIMEOUT_S + 5) * 1000 },
      (error) => {
        if (error !== null) record(`pg_ctl stop failed: ${error.message}`);
        resolve(error === null);
      },
    );
  });
  if (!ok) return false;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    exited,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 10_000);
    }),
  ]);
  clearTimeout(timer);
  if (child.exitCode === null && child.signalCode === null) return false;
  holder.process = undefined;
  return true;
}

/** Runs initdb (UTF8, locale C, scram-sha-256) only if dataDir holds no PG_VERSION, then starts
 *  the server listening on 127.0.0.1 only. Throws with recentLog() attached on failure. */
export async function startLocalPostgres(options: LocalPostgresOptions): Promise<LocalPostgres> {
  const lines: string[] = [];
  const record = (message: string): void => {
    for (const line of message.split(/\r?\n/)) {
      if (line.length === 0) continue;
      lines.push(line);
      if (lines.length > MAX_LOG_LINES) lines.shift();
      options.onLog?.(line);
    }
  };
  const recentLog = (): string[] => [...lines];

  const durabilityOff = options.persistent
    ? []
    : ['-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off'];
  const cluster = new EmbeddedPostgres({
    databaseDir: options.dataDir,
    port: options.port,
    user: SUPERUSER,
    password: options.superuserPassword,
    authMethod: 'scram-sha-256',
    persistent: options.persistent,
    initdbFlags: ['--encoding=UTF8', '--locale=C', ...(options.persistent ? [] : ['--no-sync'])],
    postgresFlags: [
      '-c',
      `listen_addresses=${LOOPBACK}`,
      ...durabilityOff,
      '-c',
      `max_connections=${options.maxConnections ?? 100}`,
    ],
    onLog: (m) => record(m),
    onError: (m) => record(m instanceof Error ? m.message : String(m)),
  });

  try {
    if (!existsSync(join(options.dataDir, 'PG_VERSION'))) await cluster.initialise();
    // start() rejects only once the server process has exited, so nothing is left running.
    await cluster.start();
  } catch (error) {
    throw new LocalPostgresError(
      `the embedded PostgreSQL did not start on ${LOOPBACK}:${options.port}`,
      recentLog(),
      error,
    );
  }

  // embedded-postgres's private `process` field (the version is pinned exactly; see stopCluster).
  const child = (cluster as unknown as { process?: ChildProcess }).process;
  const exited =
    child === undefined || child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>((resolve) => child.once('exit', () => resolve()));
  let stopping: Promise<void> | null = null;
  return {
    host: LOOPBACK,
    port: options.port,
    superuserUrl: (database = 'postgres') =>
      connectionUrl(SUPERUSER, options.superuserPassword, LOOPBACK, options.port, database),
    recentLog,
    exited,
    stop: () => {
      stopping ??= stopCluster(cluster, options, record);
      return stopping;
    },
  };
}

/**
 * Stops the server whatever state it is in. embedded-postgres's own stop() waits for the server's
 * 'exit' event, so it never resolves when the server has already exited (Ctrl+C reaches
 * PostgreSQL directly, or it crashed): that case is detected here, through its private `process`
 * field (the version is pinned exactly), and never handed to it. A non-persistent data folder is
 * deleted in every case.
 */
async function stopCluster(
  cluster: EmbeddedPostgres,
  options: LocalPostgresOptions,
  record: (message: string) => void,
): Promise<void> {
  const holder = cluster as unknown as { process?: ChildProcess };
  const child = holder.process;
  if (child !== undefined) {
    const hasExited = (): boolean => child.exitCode !== null || child.signalCode !== null;
    const exited = hasExited()
      ? Promise.resolve()
      : new Promise<void>((resolve) => child.once('exit', () => resolve()));
    // The demo's data stays: shut it down cleanly where embedded-postgres would kill it.
    const clean =
      options.persistent && (await stopCleanlyOnWindows(cluster, options.dataDir, record));
    if (!clean) {
      if (hasExited()) {
        record('PostgreSQL had already exited');
      } else {
        // If the server exits on its own while being stopped, embedded-postgres may miss the
        // event: whichever comes first ends the wait.
        await Promise.race([cluster.stop(), exited]);
      }
    }
    holder.process = undefined;
  }
  if (!options.persistent) {
    await rm(options.dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

async function runStatements(url: string, statements: readonly string[]): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    // One statement per query: CREATE DATABASE cannot run inside a transaction block.
    for (const sql of statements) await client.query(sql);
  } finally {
    await client.end();
  }
}

/** Applies a db/plan BootstrapPlan: plan.cluster on 'postgres', then each perDatabase group on its
 *  database, one statement per query. */
export async function applyBootstrapPlan(
  server: LocalPostgres,
  plan: BootstrapPlan,
): Promise<void> {
  await runStatements(server.superuserUrl('postgres'), plan.cluster);
  for (const group of plan.perDatabase) {
    await runStatements(server.superuserUrl(group.database), group.statements);
  }
}
