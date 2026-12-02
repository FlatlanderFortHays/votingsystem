// LocalPostgres.stop() when PostgreSQL has already exited on its own (Ctrl+C in a console reaches
// postgres directly; or it crashed): stop() must still resolve at once, and a throwaway cluster's
// data folder must still be deleted. embedded-postgres's own stop() waits for an 'exit' event that
// already fired, so without the check it never resolves. `exited` resolves then too (the hosted
// demo stops everything on it). Temp folders and free ports on 127.0.0.1 only.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { freePort, startLocalPostgres, type LocalPostgres } from '../src/postgres.js';

const HUNG_MS = 20_000;

async function waitUntil(check: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 50));
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Ends the server from outside, as a console Ctrl+C or a crash would. Off Windows, SIGINT is
 *  PostgreSQL's fast shutdown. On Windows the whole process tree is ended (a postmaster killed
 *  alone leaves its backends running, holding the test's stdio pipes open). */
async function killPostmaster(dataDir: string): Promise<number> {
  const pid = Number(readFileSync(join(dataDir, 'postmaster.pid'), 'utf8').split(/\r?\n/)[0]);
  assert.ok(Number.isInteger(pid) && pid > 0);
  if (process.platform !== 'win32') {
    process.kill(pid, 'SIGINT');
    return pid;
  }
  await new Promise<void>((resolve, reject) => {
    execFile('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true }, (error) =>
      error === null ? resolve() : reject(error),
    );
  });
  return pid;
}

async function stopsInTime(server: LocalPostgres): Promise<'stopped' | 'hung'> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      server.stop().then(() => 'stopped' as const),
      new Promise<'hung'>((resolve) => {
        timer = setTimeout(() => resolve('hung'), HUNG_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe('LocalPostgres.stop() after PostgreSQL exited on its own', () => {
  for (const persistent of [false, true]) {
    it(`resolves at once (persistent: ${persistent})`, { timeout: 120_000 }, async () => {
      const root = await mkdtemp(join(tmpdir(), 'vs-pgstop-'));
      const dataDir = join(root, 'data');
      try {
        const server = await startLocalPostgres({
          dataDir,
          port: await freePort(),
          superuserPassword: randomBytes(18).toString('base64url'),
          persistent,
          maxConnections: 10,
        });
        // `exited` (the hosted demo watches it): pending while the server runs, then resolved.
        let exited = false;
        void server.exited.then(() => {
          exited = true;
        });
        await new Promise((r) => setTimeout(r, 100));
        assert.equal(exited, false, 'exited resolved while the server runs');
        const pid = await killPostmaster(dataDir);
        await waitUntil(() => !alive(pid), 30_000);
        await waitUntil(() => exited, 30_000);
        // Let the child's 'exit' event fire before stop() is called.
        await new Promise((r) => setTimeout(r, 200));
        assert.equal(await stopsInTime(server), 'stopped');
        // A throwaway cluster's folder is deleted whatever happened; a persistent one stays.
        assert.equal(existsSync(dataDir), persistent);
        // A second stop is a no-op.
        assert.equal(await stopsInTime(server), 'stopped');
      } finally {
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
    });
  }
});
