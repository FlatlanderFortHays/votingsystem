// The demo's persistent local PostgreSQL (Phase 4a spec 8.2 step 4, 8.3 optional): a first run in
// a temp folder on a free port initialises it, applies the fixture's demo bootstrap plan and
// writes demo.json; after a stop, a second run starts it with the stored password and finds every
// database, and each app role logs in with its generated password. Every stop is a clean shutdown
// (no postmaster.pid left; on Windows through pg_ctl, not embedded-postgres's taskkill). Only
// 127.0.0.1, only temp folders.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import pg from 'pg';
import { listDatabaseSpecs } from '@vs/db/plan';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import { freePort } from '@vs/test-harness/postgres';
import { prepareDatabase } from '../src/database.js';
import { localDatabaseUrls } from '../src/env.js';
import { demoPaths } from '../src/paths.js';
import { createRedactor } from '../src/redact.js';
import { allPasswords, passwordMap, readDemoInfo } from '../src/secrets.js';

const cfg = loadJurisdictionsConfig(TEST_CONFIG_PATH);

async function query<T extends pg.QueryResultRow>(url: string, sql: string): Promise<T[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query<T>(sql)).rows;
  } finally {
    await client.end();
  }
}

describe('demo PostgreSQL (persistent, temp folder)', () => {
  it(
    'first run bootstraps the demo databases; a restart finds them',
    { timeout: 180_000 },
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'vs-demo-pg-'));
      const paths = demoPaths(root);
      const port = await freePort();
      const lines: string[] = [];
      let secretsSeen: string[] = [];
      try {
        const first = await prepareDatabase(paths, cfg, port, (l) => lines.push(l), {
          onSecrets: (s) => {
            secretsSeen = allPasswords(s);
          },
        });
        let instanceId: string;
        try {
          assert.equal(first.firstRun, true);
          assert.equal(first.pg.host, '127.0.0.1');
          assert.ok(secretsSeen.length > 0);
          const info = await readDemoInfo(paths.demoFile);
          assert.ok(info);
          assert.equal(info.instanceId, first.info.instanceId);
          assert.equal(info.pgPort, port);
          instanceId = info.instanceId;
        } finally {
          await first.pg.stop();
        }
        assert.equal(existsSync(paths.postmasterPid), false, 'postmaster.pid left after stop');

        const second = await prepareDatabase(paths, cfg, port, (l) => lines.push(l));
        try {
          assert.equal(second.firstRun, false);
          assert.equal(second.info.instanceId, instanceId);
          const names = (
            await query<{ datname: string }>(
              second.pg.superuserUrl(),
              'SELECT datname FROM pg_database',
            )
          ).map((r) => r.datname);
          for (const spec of listDatabaseSpecs(cfg, 'demo')) {
            assert.ok(names.includes(spec.database), spec.database);
          }
          // The test databases are not part of the demo plan.
          assert.equal(names.includes(cfg.testDatabases.county), false);
          const urls = localDatabaseUrls(cfg, passwordMap(second.secrets), port);
          const rows = await query<{ who: string }>(
            urls.DATABASE_URL_PINE ?? '',
            'SELECT current_user AS who',
          );
          assert.equal(rows[0]?.who, 'vote_county_pine_app');
        } finally {
          await second.pg.stop();
        }
        assert.equal(existsSync(paths.postmasterPid), false, 'postmaster.pid left after stop');
        // A second stop is a no-op.
        await second.pg.stop();
        // Nothing printed holds a password.
        const redact = createRedactor(secretsSeen);
        const text = lines.join('\n');
        assert.equal(redact(text), text);
      } finally {
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
    },
  );
});
