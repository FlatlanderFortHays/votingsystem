import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { testDb, underHarness } from '@vs/test-harness/env';
import { COMMON_MIGRATIONS_DIR, createPool, listMigrations, runMigrations } from '../src/index.js';
import { migrate, resetSchema } from './helpers/db.js';

const ALL = [
  '0001_board',
  '0002_ballots',
  '0003_mutable_state',
  '0004_auth',
  '0005_admin_role',
  '0006_election_lifecycle',
  '0007_voting',
  '0008_demo_year',
  '0009_count',
  '0010_passphrase',
];

describe('listMigrations (files only)', () => {
  let tmp: string;
  before(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'vs-mig-'));
  });
  after(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  it('lists the common migrations in order with checksums', async () => {
    const files = await listMigrations([COMMON_MIGRATIONS_DIR]);
    assert.deepEqual(
      files.map((f) => [f.version, f.number]),
      [
        ['0001_board', 1],
        ['0002_ballots', 2],
        ['0003_mutable_state', 3],
        ['0004_auth', 4],
        ['0005_admin_role', 5],
        ['0006_election_lifecycle', 6],
        ['0007_voting', 7],
        ['0008_demo_year', 8],
        ['0009_count', 9],
        ['0010_passphrase', 10],
      ],
    );
    for (const f of files) assert.match(f.checksum, /^[0-9a-f]{64}$/);
  });

  it('ignores non-.sql files such as .gitkeep', async () => {
    const dir = await mkdtemp(join(tmp, 'keep-'));
    await writeFile(join(dir, '.gitkeep'), '');
    await writeFile(join(dir, 'README.txt'), 'notes');
    assert.deepEqual(await listMigrations([dir]), []);
  });

  it('rejects a badly named .sql file', async () => {
    const dir = await mkdtemp(join(tmp, 'bad-'));
    await writeFile(join(dir, 'bad-name.sql'), 'SELECT 1;');
    await assert.rejects(listMigrations([dir]), /invalid migration file name/);
  });

  it('rejects a duplicate number across two directories', async () => {
    const dir = await mkdtemp(join(tmp, 'dup-'));
    await writeFile(join(dir, '0002_other.sql'), 'SELECT 1;');
    await assert.rejects(
      listMigrations([COMMON_MIGRATIONS_DIR, dir]),
      /duplicate migration number 0002/,
    );
  });
});

describe('runMigrations', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let tmp: string;
  before(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'vs-mig-db-'));
  });
  after(async () => {
    await rm(tmp, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await resetSchema('county');
  });

  it('applies all versions once, then nothing', async () => {
    const logs: string[] = [];
    const owner = createPool(testDb('county').owner, 1);
    try {
      assert.deepEqual(
        await runMigrations(owner, { dirs: [COMMON_MIGRATIONS_DIR], log: (m) => logs.push(m) }),
        ALL,
      );
      assert.deepEqual(
        await runMigrations(owner, { dirs: [COMMON_MIGRATIONS_DIR], log: (m) => logs.push(m) }),
        [],
      );
      const { rows } = await owner.query<{ version: string }>(
        'SELECT version FROM schema_migrations ORDER BY version',
      );
      assert.deepEqual(
        rows.map((r) => r.version),
        ALL,
      );
    } finally {
      await owner.end();
    }
    assert.deepEqual(logs, [
      'applied 0001_board',
      'applied 0002_ballots',
      'applied 0003_mutable_state',
      'applied 0004_auth',
      'applied 0005_admin_role',
      'applied 0006_election_lifecycle',
      'applied 0007_voting',
      'applied 0008_demo_year',
      'applied 0009_count',
      'applied 0010_passphrase',
      'database is up to date',
    ]);
  });

  it('stops after `until`', async () => {
    const owner = createPool(testDb('county').owner, 1);
    try {
      assert.deepEqual(
        await runMigrations(owner, { dirs: [COMMON_MIGRATIONS_DIR], until: '0001_board' }),
        ['0001_board'],
      );
      assert.deepEqual(await runMigrations(owner, { dirs: [COMMON_MIGRATIONS_DIR] }), ALL.slice(1));
    } finally {
      await owner.end();
    }
  });

  it('refuses a migration that changed after it was applied', async () => {
    assert.deepEqual(await migrate('county', [COMMON_MIGRATIONS_DIR]), ALL);
    const dir = join(tmp, 'edited');
    await cp(COMMON_MIGRATIONS_DIR, dir, { recursive: true });
    await appendFile(join(dir, '0002_ballots.sql'), '\n-- edited\n');
    await assert.rejects(migrate('county', [dir]), /0002_ballots was changed after it was applied/);
  });

  it('refuses an applied version that has no file', async () => {
    assert.deepEqual(await migrate('county', [COMMON_MIGRATIONS_DIR]), ALL);
    const dir = join(tmp, 'missing');
    await cp(COMMON_MIGRATIONS_DIR, dir, { recursive: true });
    await rm(join(dir, '0003_mutable_state.sql'));
    await assert.rejects(migrate('county', [dir]), /0003_mutable_state has no file/);
  });

  it('rolls back a failing migration and names it', async () => {
    const dir = join(tmp, 'failing');
    await cp(COMMON_MIGRATIONS_DIR, dir, { recursive: true });
    await writeFile(
      join(dir, '0099_broken.sql'),
      'CREATE TABLE ok_part (x int);\nSELECT * FROM no_such_table;\n',
    );
    await assert.rejects(migrate('county', [dir]), /Migration 0099_broken failed: .*no_such_table/);
    const owner = createPool(testDb('county').owner, 1);
    try {
      const { rows } = await owner.query("SELECT to_regclass('public.ok_part') AS t");
      assert.equal((rows[0] as { t: unknown }).t, null);
      const applied = await owner.query('SELECT version FROM schema_migrations');
      assert.equal(applied.rowCount, ALL.length);
    } finally {
      await owner.end();
    }
    // The file content is what we wrote (sanity check that the edit landed).
    assert.match(await readFile(join(dir, '0099_broken.sql'), 'utf8'), /no_such_table/);
  });

  it('two runners at once apply each migration exactly once', async () => {
    // Owner CONNECTION LIMIT is 2: two pools of one connection each.
    const a = createPool(testDb('county').owner, 1);
    const b = createPool(testDb('county').owner, 1);
    try {
      const [ra, rb] = await Promise.all([
        runMigrations(a, { dirs: [COMMON_MIGRATIONS_DIR] }),
        runMigrations(b, { dirs: [COMMON_MIGRATIONS_DIR] }),
      ]);
      assert.deepEqual([...ra, ...rb].sort(), ALL);
      const { rows } = await a.query('SELECT version FROM schema_migrations');
      assert.equal(rows.length, ALL.length);
    } finally {
      await a.end();
      await b.end();
    }
  });
});
