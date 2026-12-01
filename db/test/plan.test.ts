import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import {
  APP_GROUP_ROLE,
  buildBootstrapPlan,
  connectionUrl,
  generatePassword,
  listDatabaseSpecs,
  quoteIdent,
  quoteLiteral,
  renderEnvFile,
  renderPsqlScript,
  scramSha256Verifier,
} from '../plan.js';

const cfg = loadJurisdictionsConfig(TEST_CONFIG_PATH);
const FLAGS = 'NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS';
const FIXED_SALT = Uint8Array.from({ length: 16 }, (_, i) => i);

function passwordsFor(target: 'all' | 'demo' | 'test'): Map<string, string> {
  const m = new Map<string, string>();
  for (const s of listDatabaseSpecs(cfg, target)) {
    m.set(s.ownerRole, generatePassword());
    m.set(s.appRole, generatePassword());
  }
  return m;
}

describe('database specs', () => {
  test("listDatabaseSpecs('all') has 9 specs in order", () => {
    const specs = listDatabaseSpecs(cfg, 'all');
    assert.deepEqual(
      specs.map((s) => s.database),
      [
        'vote_federal',
        'vote_state_aurora',
        'vote_county_pine',
        'vote_county_cedar',
        'vote_state_borealis',
        'vote_county_harbor',
        'vote_test_county',
        'vote_test_state',
        'vote_test_federal',
      ],
    );
    assert.deepEqual(specs[2], {
      database: 'vote_county_pine',
      ownerRole: 'vote_county_pine_owner',
      appRole: 'vote_county_pine_app',
      purpose: 'demo',
      tierId: 'pine',
      testKind: null,
    });
    assert.equal(specs[6]?.testKind, 'county');
    assert.equal(specs[6]?.tierId, null);
    assert.equal(listDatabaseSpecs(cfg, 'demo').length, 6);
    assert.equal(listDatabaseSpecs(cfg, 'test').length, 3);
  });
});

describe('quoting', () => {
  test('quoteIdent', () => {
    assert.equal(quoteIdent('vote_app'), '"vote_app"');
    for (const bad of ['Vote', 'a"b', 'x'.repeat(64), '', '1abc', 'a-b', 'a b']) {
      assert.throws(() => quoteIdent(bad), Error, bad);
    }
    assert.equal(quoteIdent('x'.repeat(63)), `"${'x'.repeat(63)}"`);
  });

  test('quoteLiteral', () => {
    assert.equal(quoteLiteral("it's"), "'it''s'");
    assert.equal(quoteLiteral(''), "''");
    assert.throws(() => quoteLiteral('a\\b'));
    assert.throws(() => quoteLiteral('a\0b'));
  });
});

describe('SCRAM-SHA-256 verifier', () => {
  test('pencil vector', () => {
    const salt = Uint8Array.from(Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64'));
    assert.equal(
      scramSha256Verifier('pencil', salt, 4096),
      'SCRAM-SHA-256$4096:W22ZaJ0SNY7soEsUEjb6gQ==$WG5d8oPm3OtcPnkdi4Uo7BkeZkBFzpcXkuLmtbsT4qY=:wfPLwcE6nTWhTAmQ7tl2KeoiWGPlZqQxSrmfPwDl2dU=',
    );
  });

  test('generatePassword is 43 base64url characters', () => {
    const p = generatePassword();
    assert.match(p, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(p, generatePassword());
  });
});

describe('bootstrap plan', () => {
  const passwords = passwordsFor('all');
  const plan = buildBootstrapPlan(cfg, 'all', passwords, {
    iterations: 4096,
    saltFor: () => FIXED_SALT,
  });
  const v = (role: string): string =>
    `'${scramSha256Verifier(passwords.get(role) as string, FIXED_SALT, 4096)}'`;

  test('statements match the templates exactly', () => {
    const expected = [`CREATE ROLE "${APP_GROUP_ROLE}" NOLOGIN ${FLAGS}`];
    for (const s of listDatabaseSpecs(cfg, 'all')) {
      const db = `"${s.database}"`;
      const owner = `"${s.ownerRole}"`;
      const app = `"${s.appRole}"`;
      expected.push(
        `CREATE ROLE ${owner} LOGIN PASSWORD ${v(s.ownerRole)} ${FLAGS} CONNECTION LIMIT 2`,
        `CREATE ROLE ${app} LOGIN PASSWORD ${v(s.appRole)} ${FLAGS} CONNECTION LIMIT 4 IN ROLE "vote_app"`,
        `ALTER ROLE ${owner} SET statement_timeout = '5s'`,
        `ALTER ROLE ${app} SET statement_timeout = '5s'`,
        `ALTER ROLE ${app} SET idle_in_transaction_session_timeout = '60s'`,
        `CREATE DATABASE ${db} OWNER ${owner} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`,
        `REVOKE ALL ON DATABASE ${db} FROM PUBLIC`,
        `GRANT CONNECT ON DATABASE ${db} TO ${owner}, ${app}`,
      );
    }
    assert.deepEqual(plan.cluster, expected);
    assert.equal(plan.perDatabase.length, 9);
    assert.deepEqual(plan.perDatabase[0], {
      database: 'vote_federal',
      statements: [
        'ALTER SCHEMA public OWNER TO "vote_federal_owner"',
        'REVOKE ALL ON SCHEMA public FROM PUBLIC',
      ],
    });
  });

  test('a missing password is an error', () => {
    assert.throws(() => buildBootstrapPlan(cfg, 'all', new Map()), /no password/);
  });

  test('psql script: header, ON_ERROR_STOP, one \\connect per database, no plaintext', () => {
    const script = renderPsqlScript(plan, {
      generatedAt: '2026-11-30T00:00:00.000Z',
      target: 'all',
    });
    const lines = script.split('\n');
    assert.equal(
      lines[0],
      '-- VotingSystem bootstrap SQL, generated 2026-11-30T00:00:00.000Z by db/bootstrap.ts (target: all).',
    );
    assert.ok(lines.includes('\\set ON_ERROR_STOP on'));
    assert.match(script, /Creates 9 databases, 18 login roles/);
    const connects = lines.filter((l) => l.startsWith('\\connect '));
    assert.deepEqual(connects, [
      '\\connect postgres',
      ...listDatabaseSpecs(cfg, 'all').map((s) => `\\connect "${s.database}"`),
    ]);
    for (const password of passwords.values()) {
      assert.equal(script.includes(password), false, 'plaintext password in SQL');
    }
    for (const l of lines) {
      if (l === '' || l.startsWith('--') || l.startsWith('\\')) continue;
      assert.ok(l.endsWith(';'), l);
    }
  });

  test('env file: 12 demo lines and 6 REMOTE_TEST_ lines', () => {
    const specs = listDatabaseSpecs(cfg, 'all');
    const env = renderEnvFile(specs, passwords, '127.0.0.1', 15432);
    const lines = env.split('\n');
    const demo = lines.filter((l) => /^(MIGRATION_)?DATABASE_URL_[A-Z_]+=/.test(l));
    const remote = lines.filter((l) => l.startsWith('REMOTE_TEST_'));
    assert.equal(demo.length, 12);
    assert.equal(remote.length, 6);
    const pinePw = passwords.get('vote_county_pine_app') as string;
    assert.ok(
      lines.includes(
        `DATABASE_URL_PINE=postgres://vote_county_pine_app:${pinePw}@127.0.0.1:15432/vote_county_pine`,
      ),
    );
    assert.ok(lines.some((l) => l.startsWith('REMOTE_TEST_MIGRATION_DATABASE_URL_FEDERAL=')));
    assert.ok(lines[0]?.startsWith('#'));
  });

  test('connectionUrl encodes role and password', () => {
    assert.equal(
      connectionUrl('r', 'p@ss:w/rd', '127.0.0.1', 5432, 'db'),
      'postgres://r:p%40ss%3Aw%2Frd@127.0.0.1:5432/db',
    );
  });
});
