// Runs against the throwaway cluster that `npm test` bootstraps with db/plan.ts.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import pg from 'pg';
import { superuserUrl, testDb, underHarness, type TestDbKind } from '@vs/test-harness/env';

const KINDS: readonly TestDbKind[] = ['county', 'state', 'federal'];

async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function connectError(url: string): Promise<string | undefined> {
  try {
    await withClient(url, async () => undefined);
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

describe(
  'bootstrapped roles and databases',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    test('each test app and owner role connects to its own database', async () => {
      for (const kind of KINDS) {
        const db = testDb(kind);
        for (const url of [db.app, db.owner]) {
          const name = await withClient(url, async (c) => {
            const r = await c.query<{ db: string }>('SELECT current_database() AS db');
            return r.rows[0]?.db;
          });
          assert.equal(name, db.database);
        }
      }
    });

    test('connecting to another vote_test_* database fails with 42501', async () => {
      const county = testDb('county');
      const state = testDb('state');
      assert.equal(await connectError(withDatabase(county.app, state.database)), '42501');
      assert.equal(await connectError(withDatabase(county.owner, state.database)), '42501');
    });

    test('statement_timeout is 5s for app and owner', async () => {
      const db = testDb('federal');
      for (const url of [db.app, db.owner]) {
        const value = await withClient(url, async (c) => {
          const r = await c.query<{ statement_timeout: string }>('SHOW statement_timeout');
          return r.rows[0]?.statement_timeout;
        });
        assert.equal(value, '5s');
      }
      const idle = await withClient(db.app, async (c) => {
        const r = await c.query<{ idle_in_transaction_session_timeout: string }>(
          'SHOW idle_in_transaction_session_timeout',
        );
        return r.rows[0]?.idle_in_transaction_session_timeout;
      });
      assert.equal(idle, '1min');
    });

    test('role attributes, membership and database settings', async () => {
      await withClient(superuserUrl(), async (c) => {
        for (const kind of KINDS) {
          const db = testDb(kind).database;
          const roles = await c.query<{ rolname: string; rolconnlimit: number; rolsuper: boolean }>(
            'SELECT rolname, rolconnlimit, rolsuper FROM pg_roles WHERE rolname = ANY($1) ORDER BY rolname',
            [[`${db}_app`, `${db}_owner`]],
          );
          assert.deepEqual(
            roles.rows.map((r) => [r.rolname, r.rolconnlimit, r.rolsuper]),
            [
              [`${db}_app`, 4, false],
              [`${db}_owner`, 2, false],
            ],
          );
          const member = await c.query<{ member: boolean }>(
            "SELECT pg_has_role($1, 'vote_app', 'MEMBER') AS member",
            [`${db}_app`],
          );
          assert.equal(member.rows[0]?.member, true);
          const ownerMember = await c.query<{ member: boolean }>(
            "SELECT pg_has_role($1, 'vote_app', 'MEMBER') AS member",
            [`${db}_owner`],
          );
          assert.equal(ownerMember.rows[0]?.member, false);
          const dbRow = await c.query<{ datcollate: string; acl: string[] }>(
            'SELECT datcollate, datacl::text[] AS acl FROM pg_database WHERE datname = $1',
            [db],
          );
          assert.equal(dbRow.rows[0]?.datcollate, 'C');
          const acl = dbRow.rows[0]?.acl ?? [];
          assert.ok(acl.length > 0);
          // A PUBLIC entry has an empty grantee: "=c/owner".
          assert.equal(
            acl.some((entry) => entry.startsWith('=')),
            false,
            acl.join(' '),
          );
        }
      });
    });

    test('owner cannot CREATE DATABASE (42501)', async () => {
      const code = await withClient(testDb('county').owner, async (c) => {
        try {
          await c.query('CREATE DATABASE vote_should_not_exist');
          return undefined;
        } catch (error) {
          return (error as { code?: string }).code;
        }
      });
      assert.equal(code, '42501');
    });

    test('wrong password fails with 28P01', async () => {
      const u = new URL(testDb('state').app);
      u.password = 'wrong-password';
      assert.equal(await connectError(u.toString()), '28P01');
    });
  },
);
