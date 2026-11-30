// Advisory-locked migration runner (DESIGN 13.3), adapted from the earlier project. Each applied
// file's checksum is stored, so editing a migration after it ran is refused instead of drifting.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { bytesToHex, sha256 } from '@vs/crypto/ledger';
import { withClient, type Pool } from './db.js';

export const MIGRATION_FILE_RE = /^(\d{4})_[a-z0-9_]+\.sql$/;
export const MIGRATION_LOCK_KEY = 7_316_802_021; // pg_advisory_lock key shared by every runner

export interface MigrationFile {
  version: string; // file stem, e.g. '0001_board'
  number: number;
  path: string;
  checksum: string; // sha256 hex of the file bytes
}

export async function listMigrations(dirs: readonly string[]): Promise<MigrationFile[]> {
  const files: MigrationFile[] = [];
  const byNumber = new Map<number, string>();
  for (const dir of dirs) {
    const names = (await readdir(dir, { withFileTypes: true }))
      .filter((d) => d.isFile())
      .map((d) => d.name)
      .sort();
    for (const name of names) {
      if (!name.toLowerCase().endsWith('.sql')) continue; // .gitkeep and friends
      const m = MIGRATION_FILE_RE.exec(name);
      if (!m) {
        // A typo'd name would otherwise be skipped silently and never applied.
        throw new Error(`invalid migration file name ${join(dir, name)} (expected NNNN_name.sql)`);
      }
      const number = Number(m[1]);
      const path = join(dir, name);
      const clash = byNumber.get(number);
      if (clash !== undefined) {
        throw new Error(`duplicate migration number ${m[1]}: ${clash} and ${path}`);
      }
      byNumber.set(number, path);
      const bytes = await readFile(path);
      files.push({
        version: name.slice(0, -'.sql'.length),
        number,
        path,
        checksum: bytesToHex(sha256(Uint8Array.from(bytes))),
      });
    }
  }
  return files.sort((a, b) => a.number - b.number);
}

export async function runMigrations(
  pool: Pool,
  options: { dirs: readonly string[]; log?: (m: string) => void; until?: string },
): Promise<string[]> {
  const log = options.log ?? (() => undefined);
  const files = await listMigrations(options.dirs);
  if (options.until !== undefined && !files.some((f) => f.version === options.until)) {
    throw new Error(`unknown migration version ${options.until}`);
  }
  // withClient keeps an 'error' listener on the client, so a dropped connection mid-migration
  // rejects instead of crashing the process.
  return withClient(pool, async (client, markBroken) => {
    let locked = false;
    try {
      await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
      locked = true;
      await client.query(
        'CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())',
      );
      const { rows } = await client.query<{ version: string; checksum: string }>(
        'SELECT version, checksum FROM schema_migrations',
      );
      const applied = new Map(rows.map((r) => [r.version, r.checksum]));
      const fileByVersion = new Map(files.map((f) => [f.version, f]));
      for (const [version, checksum] of applied) {
        const file = fileByVersion.get(version);
        if (!file) throw new Error(`applied migration ${version} has no file`);
        if (file.checksum !== checksum) {
          throw new Error(`migration ${version} was changed after it was applied`);
        }
      }

      const done: string[] = [];
      for (const file of files) {
        if (!applied.has(file.version)) {
          const sql = await readFile(file.path, 'utf8');
          await client.query('BEGIN');
          try {
            await client.query(sql);
            await client.query(
              'INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)',
              [file.version, file.checksum],
            );
            await client.query('COMMIT');
          } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw new Error(`Migration ${file.version} failed: ${(error as Error).message}`);
          }
          done.push(file.version);
          log(`applied ${file.version}`);
        }
        if (file.version === options.until) break;
      }
      if (done.length === 0) log('database is up to date');
      return done;
    } finally {
      if (locked) {
        // If the unlock fails the session (and its lock) must not go back to the pool.
        await client
          .query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY])
          .catch(() => markBroken());
      }
    }
  });
}
