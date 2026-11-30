// `npm run db:bootstrap-sql -- [--target all|demo|test] [--out <path>] [--env-out <path>]
//   [--db-host <host>] [--db-port <n>] [--config <path>]`
// Writes the bootstrap SQL (SCRAM verifiers only) and a separate env file with the plaintext
// passwords. Never connects to any database and never writes to stdout.
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_CONFIG_PATH, loadJurisdictionsConfig, REPO_ROOT } from '@vs/shared/node';
import {
  buildBootstrapPlan,
  generatePassword,
  listDatabaseSpecs,
  renderEnvFile,
  renderPsqlScript,
  type BootstrapTarget,
} from './plan.js';

const TARGETS: readonly BootstrapTarget[] = ['all', 'demo', 'test'];

function fail(message: string): never {
  console.error(`db:bootstrap-sql: ${message}`);
  process.exit(1);
}

function writeNew(path: string, text: string, mode: number): void {
  try {
    writeFileSync(path, text, { flag: 'wx', mode });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') fail(`${path} already exists; refusing to overwrite it`);
    fail(`cannot write ${path}: ${(error as Error).message}`);
  }
}

function main(): void {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        target: { type: 'string', default: 'all' },
        out: { type: 'string', default: resolve(REPO_ROOT, 'db', 'bootstrap.local.sql') },
        'env-out': { type: 'string', default: resolve(REPO_ROOT, '.env.bootstrap') },
        'db-host': { type: 'string', default: '127.0.0.1' },
        'db-port': { type: 'string', default: '15432' },
        config: { type: 'string', default: DEFAULT_CONFIG_PATH },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    fail((error as Error).message);
  }

  const target = values.target as BootstrapTarget;
  if (!TARGETS.includes(target)) fail(`--target must be one of ${TARGETS.join(', ')}`);
  const port = Number(values['db-port']);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail('--db-port must be 1..65535');
  const host = values['db-host'];
  if (!/^[A-Za-z0-9.:-]+$/.test(host)) fail('--db-host contains unexpected characters');
  const outPath = resolve(values.out);
  const envPath = resolve(values['env-out']);
  if (outPath === envPath) fail('--out and --env-out must be different files');

  let cfg;
  try {
    cfg = loadJurisdictionsConfig(resolve(values.config));
  } catch (error) {
    fail((error as Error).message);
  }

  const specs = listDatabaseSpecs(cfg, target);
  const passwords = new Map<string, string>();
  for (const s of specs) {
    passwords.set(s.ownerRole, generatePassword());
    passwords.set(s.appRole, generatePassword());
  }
  const plan = buildBootstrapPlan(cfg, target, passwords);
  const sql = renderPsqlScript(plan, { generatedAt: new Date().toISOString(), target });
  const envText = renderEnvFile(specs, passwords, host, port);

  // Env file first: if the SQL cannot be written, no orphaned SQL exists without its passwords.
  writeNew(envPath, envText, 0o600);
  writeNew(outPath, sql, 0o600);

  console.error(
    `db:bootstrap-sql: target ${target}: ${specs.length} databases, ${passwords.size} login roles`,
  );
  console.error(`  SQL (SCRAM verifiers only): ${outPath}`);
  console.error(`  passwords (never commit):   ${envPath}`);
  console.error('Run the SQL once on the database host: psql -X -v ON_ERROR_STOP=1 -f <file>');
}

main();
