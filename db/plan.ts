// Bootstrap plan for the Postgres cluster: roles, databases and grants (spec section 11).
// Pure functions; db/bootstrap.ts writes the result to files and the test harness applies it to a
// throwaway local cluster. Nothing here connects to a database.
import { randomBytes } from 'node:crypto';
import { hmac } from '@noble/hashes/hmac.js';
import { pbkdf2 } from '@noble/hashes/pbkdf2.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { envSuffix, listTiers, type JurisdictionsConfig } from '@vs/shared';

export type BootstrapTarget = 'demo' | 'test' | 'all';
export type TestDbKind = 'county' | 'state' | 'federal';

// Every app role is a member, so migrations grant to one name in every database.
export const APP_GROUP_ROLE = 'vote_app';

export interface DatabaseSpec {
  database: string;
  ownerRole: string;
  appRole: string;
  purpose: 'demo' | 'test';
  tierId: string | null;
  testKind: TestDbKind | null;
}

export interface BootstrapPlan {
  databases: DatabaseSpec[];
  cluster: string[]; // run connected to database "postgres"
  perDatabase: { database: string; statements: string[] }[]; // run connected to each database
}

const TEST_KINDS: readonly TestDbKind[] = ['county', 'state', 'federal'];
const ROLE_FLAGS = 'NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS';
const DEFAULT_ITERATIONS = 4096;

function spec(
  database: string,
  purpose: 'demo' | 'test',
  tierId: string | null,
  testKind: TestDbKind | null,
): DatabaseSpec {
  return {
    database,
    ownerRole: `${database}_owner`,
    appRole: `${database}_app`,
    purpose,
    tierId,
    testKind,
  };
}

export function listDatabaseSpecs(
  cfg: JurisdictionsConfig,
  target: BootstrapTarget,
): DatabaseSpec[] {
  const out: DatabaseSpec[] = [];
  if (target === 'demo' || target === 'all') {
    for (const tier of listTiers(cfg)) out.push(spec(tier.database, 'demo', tier.id, null));
  }
  if (target === 'test' || target === 'all') {
    for (const kind of TEST_KINDS) out.push(spec(cfg.testDatabases[kind], 'test', null, kind));
  }
  return out;
}

export function quoteIdent(name: string): string {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(name)) throw new Error(`unsafe SQL identifier "${name}"`);
  return `"${name}"`;
}

export function quoteLiteral(value: string): string {
  if (value.includes('\0') || value.includes('\\')) {
    throw new Error('SQL literal must not contain NUL or backslash');
  }
  return `'${value.replace(/'/g, "''")}'`;
}

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

// RFC 5802 / 7677 verifier in the form Postgres stores in pg_authid, so the SQL never carries the
// plaintext password.
export function scramSha256Verifier(
  password: string,
  salt: Uint8Array,
  iterations: number = DEFAULT_ITERATIONS,
): string {
  const salted = pbkdf2(sha256, utf8ToBytes(password), salt, { c: iterations, dkLen: 32 });
  const clientKey = hmac(sha256, salted, utf8ToBytes('Client Key'));
  const storedKey = sha256(clientKey);
  const serverKey = hmac(sha256, salted, utf8ToBytes('Server Key'));
  return `SCRAM-SHA-256$${iterations}:${b64(salt)}$${b64(storedKey)}:${b64(serverKey)}`;
}

export function generatePassword(): string {
  return Buffer.from(randomBytes(32)).toString('base64url');
}

export function buildBootstrapPlan(
  cfg: JurisdictionsConfig,
  target: BootstrapTarget,
  passwords: ReadonlyMap<string, string>,
  options: { iterations?: number; saltFor?: (role: string) => Uint8Array } = {},
): BootstrapPlan {
  const iterations = options.iterations ?? DEFAULT_ITERATIONS;
  const saltFor = options.saltFor ?? (() => new Uint8Array(randomBytes(16)));
  const databases = listDatabaseSpecs(cfg, target);
  const verifier = (role: string): string => {
    const password = passwords.get(role);
    if (password === undefined) throw new Error(`no password for role ${role}`);
    return quoteLiteral(scramSha256Verifier(password, saltFor(role), iterations));
  };

  const group = quoteIdent(APP_GROUP_ROLE);
  const cluster: string[] = [`CREATE ROLE ${group} NOLOGIN ${ROLE_FLAGS}`];
  const perDatabase: BootstrapPlan['perDatabase'] = [];
  for (const d of databases) {
    const db = quoteIdent(d.database);
    const owner = quoteIdent(d.ownerRole);
    const app = quoteIdent(d.appRole);
    cluster.push(
      `CREATE ROLE ${owner} LOGIN PASSWORD ${verifier(d.ownerRole)} ${ROLE_FLAGS} CONNECTION LIMIT 2`,
      `CREATE ROLE ${app} LOGIN PASSWORD ${verifier(d.appRole)} ${ROLE_FLAGS} CONNECTION LIMIT 4 IN ROLE ${group}`,
      `ALTER ROLE ${owner} SET statement_timeout = '5s'`,
      `ALTER ROLE ${app} SET statement_timeout = '5s'`,
      // A stuck transaction must not hold the board_head row lock indefinitely.
      `ALTER ROLE ${app} SET idle_in_transaction_session_timeout = '60s'`,
      `CREATE DATABASE ${db} OWNER ${owner} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`,
      `REVOKE ALL ON DATABASE ${db} FROM PUBLIC`,
      `GRANT CONNECT ON DATABASE ${db} TO ${owner}, ${app}`,
    );
    perDatabase.push({
      database: d.database,
      statements: [
        `ALTER SCHEMA public OWNER TO ${owner}`,
        'REVOKE ALL ON SCHEMA public FROM PUBLIC',
      ],
    });
  }
  return { databases, cluster, perDatabase };
}

export function renderPsqlScript(
  plan: BootstrapPlan,
  meta: { generatedAt: string; target: BootstrapTarget },
): string {
  const n = plan.databases.length;
  const lines = [
    `-- VotingSystem bootstrap SQL, generated ${meta.generatedAt} by db/bootstrap.ts (target: ${meta.target}).`,
    '-- Run once on the database host as the postgres superuser:',
    '--   psql -X -v ON_ERROR_STOP=1 -f <this file>',
    `-- Creates ${n} databases, ${2 * n} login roles and the NOLOGIN group role ${APP_GROUP_ROLE}.`,
    '-- Passwords appear only as SCRAM-SHA-256 verifiers; the plaintext is in the env file written with it.',
    '-- It creates only vote_* objects and stops at the first error (for example, if one already exists).',
    '\\set ON_ERROR_STOP on',
    '\\connect postgres',
    ...plan.cluster.map((s) => `${s};`),
  ];
  for (const group of plan.perDatabase) {
    lines.push(`\\connect ${quoteIdent(group.database)}`, ...group.statements.map((s) => `${s};`));
  }
  return lines.join('\n') + '\n';
}

export function connectionUrl(
  role: string,
  password: string,
  host: string,
  port: number,
  database: string,
): string {
  return `postgres://${encodeURIComponent(role)}:${encodeURIComponent(password)}@${host}:${port}/${database}`;
}

export function renderEnvFile(
  specs: readonly DatabaseSpec[],
  passwords: ReadonlyMap<string, string>,
  host: string,
  port: number,
): string {
  const pw = (role: string): string => {
    const p = passwords.get(role);
    if (p === undefined) throw new Error(`no password for role ${role}`);
    return p;
  };
  const lines = [
    '# VotingSystem database credentials written by db/bootstrap.ts.',
    '# NEVER commit this file. Copy the lines you need into .env (gitignored).',
    '',
  ];
  for (const s of specs) {
    if (s.purpose !== 'demo' || s.tierId === null) continue;
    const suffix = envSuffix(s.tierId);
    lines.push(
      `DATABASE_URL_${suffix}=${connectionUrl(s.appRole, pw(s.appRole), host, port, s.database)}`,
      `MIGRATION_DATABASE_URL_${suffix}=${connectionUrl(s.ownerRole, pw(s.ownerRole), host, port, s.database)}`,
    );
  }
  const tests = specs.filter((s) => s.purpose === 'test' && s.testKind !== null);
  if (tests.length > 0) {
    lines.push(
      '',
      '# Test databases on the host. The local test harness (npm test) does not use these;',
      '# it runs an embedded throwaway Postgres instead.',
    );
    for (const s of tests) {
      const suffix = (s.testKind as TestDbKind).toUpperCase();
      lines.push(
        `REMOTE_TEST_DATABASE_URL_${suffix}=${connectionUrl(s.appRole, pw(s.appRole), host, port, s.database)}`,
        `REMOTE_TEST_MIGRATION_DATABASE_URL_${suffix}=${connectionUrl(s.ownerRole, pw(s.ownerRole), host, port, s.database)}`,
      );
    }
  }
  return lines.join('\n') + '\n';
}
