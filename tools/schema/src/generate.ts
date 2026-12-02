// `npm run schema:generate`: builds one county, one state and one federal database from the real
// bootstrap plan and migrations on a throwaway local PostgreSQL (the one `npm test` uses), reads
// each schema back from the catalog and writes db/schema/*.sql and docs/SCHEMA.md. Never connects
// to any other database, and never prints a password.
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  buildBootstrapPlan,
  connectionUrl,
  generatePassword,
  listDatabaseSpecs,
} from '@vs/db/plan';
import { loadJurisdictionsConfig, REPO_ROOT, TEST_CONFIG_PATH } from '@vs/shared/node';
import {
  applyBootstrapPlan,
  freePort,
  LocalPostgresError,
  LOOPBACK,
  startLocalPostgres,
} from '@vs/test-harness/postgres';
import { migrateAndIntrospect } from './build.js';
import { TIER_KINDS, type SchemaSnapshot } from './introspect.js';
import { renderSchemaFiles } from './render.js';

async function main(): Promise<number> {
  const cfg = loadJurisdictionsConfig(TEST_CONFIG_PATH);
  const tmp = await mkdtemp(join(tmpdir(), 'vs-schema-'));
  const port = await freePort();
  let cluster: Awaited<ReturnType<typeof startLocalPostgres>> | null = null;
  try {
    try {
      cluster = await startLocalPostgres({
        dataDir: join(tmp, 'data'),
        port,
        superuserPassword: randomBytes(24).toString('base64url'),
        persistent: false,
      });
    } catch (error) {
      console.error('[schema] could not start the embedded PostgreSQL:');
      console.error((error instanceof LocalPostgresError ? error.log : []).join('\n'));
      return 1;
    }

    const specs = listDatabaseSpecs(cfg, 'test');
    const passwords = new Map<string, string>();
    for (const s of specs) {
      passwords.set(s.ownerRole, generatePassword());
      passwords.set(s.appRole, generatePassword());
    }
    await applyBootstrapPlan(cluster, buildBootstrapPlan(cfg, 'test', passwords));

    const snapshots: SchemaSnapshot[] = [];
    for (const kind of TIER_KINDS) {
      const spec = specs.find((s) => s.testKind === kind);
      if (spec === undefined) throw new Error(`no ${kind} test database in the config`);
      const ownerUrl = connectionUrl(
        spec.ownerRole,
        passwords.get(spec.ownerRole) as string,
        LOOPBACK,
        port,
        spec.database,
      );
      snapshots.push(await migrateAndIntrospect(ownerUrl, kind));
    }

    for (const [path, content] of renderSchemaFiles(snapshots, cfg)) {
      const full = join(REPO_ROOT, path);
      const before = await readFile(full, 'utf8').catch(() => null);
      if (before === content) {
        console.log(`[schema] ${path}: unchanged`);
        continue;
      }
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, content, 'utf8');
      console.log(`[schema] ${path}: ${before === null ? 'created' : 'updated'}`);
    }
    return 0;
  } finally {
    if (cluster !== null) await cluster.stop().catch(() => undefined);
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

process.exitCode = await main();
