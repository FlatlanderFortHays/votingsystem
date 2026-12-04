import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { superuserUrlFor, testDb, underHarness } from '@vs/test-harness/env';
import { isUniqueViolation, pgErrorCode, withTransaction, type Pool } from '../src/index.js';
import { resetTestDatabase } from './helpers/db.js';

describe('db helpers', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let pool: Pool;
  before(async () => {
    pool = await resetTestDatabase('county');
  });
  after(async () => {
    await pool?.end();
  });

  const count = async (id: string): Promise<number> => {
    const { rows } = await pool.query('SELECT 1 FROM election_state WHERE election_id = $1', [id]);
    return rows.length;
  };

  it('commits and returns the callback result', async () => {
    const result = await withTransaction(pool, async (client) => {
      await client.query(
        "INSERT INTO election_state (election_id, state) VALUES ('tx-commit', 'DRAFT')",
      );
      return 42;
    });
    assert.equal(result, 42);
    assert.equal(await count('tx-commit'), 1);
  });

  it('rolls back and rethrows when the callback throws', async () => {
    const boom = new Error('boom');
    await assert.rejects(
      withTransaction(pool, async (client) => {
        await client.query(
          "INSERT INTO election_state (election_id, state) VALUES ('tx-rollback', 'DRAFT')",
        );
        throw boom;
      }),
      (e) => e === boom,
    );
    assert.equal(await count('tx-rollback'), 0);
    // The client went back to the pool in a usable state.
    const { rows } = await pool.query<{ one: number }>('SELECT 1 AS one');
    assert.equal(rows[0]?.one, 1);
  });

  it('applies the isolation level and read-only mode', async () => {
    const seen = await withTransaction(
      pool,
      async (client) => {
        const iso = await client.query<{ transaction_isolation: string }>(
          'SHOW transaction_isolation',
        );
        const ro = await client.query<{ transaction_read_only: string }>(
          'SHOW transaction_read_only',
        );
        return [iso.rows[0]?.transaction_isolation, ro.rows[0]?.transaction_read_only];
      },
      { isolation: 'repeatable read', readOnly: true },
    );
    assert.deepEqual(seen, ['repeatable read', 'on']);
    const serial = await withTransaction(
      pool,
      async (client) =>
        (await client.query<{ transaction_isolation: string }>('SHOW transaction_isolation'))
          .rows[0]?.transaction_isolation,
      { isolation: 'serializable' },
    );
    assert.equal(serial, 'serializable');
    await assert.rejects(
      withTransaction(
        pool,
        (client) =>
          client.query("INSERT INTO election_state (election_id, state) VALUES ('tx-ro', 'DRAFT')"),
        { readOnly: true },
      ),
      (e) => pgErrorCode(e) === '25006',
    );
  });

  it('a connection killed mid-transaction rejects instead of crashing the process', async () => {
    // pg-pool drops its idle 'error' listener while a client is checked out; without our own
    // listener the client's 'error' event would be an uncaught exception.
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown): void => {
      uncaught.push(error);
    };
    process.on('uncaughtException', onUncaught);
    const superuser = new pg.Client({
      connectionString: superuserUrlFor(testDb('county').database),
    });
    await superuser.connect();
    try {
      const kill = (pid: number) => superuser.query('SELECT pg_terminate_backend($1)', [pid]);
      // 1. Killed while a query is running.
      await assert.rejects(
        withTransaction(pool, async (client) => {
          const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
            .rows[0]!.pid;
          const sleeping = client.query('SELECT pg_sleep(5)');
          // Handled at once: the kill can reject it before `await sleeping` below, and the test
          // runner fails a test on a rejection that is unhandled even briefly.
          sleeping.catch(() => undefined);
          await new Promise((resolve) => setTimeout(resolve, 100));
          await kill(pid);
          await sleeping;
        }),
      );
      // 2. Killed while idle in the transaction (as idle_in_transaction_session_timeout does).
      await assert.rejects(
        withTransaction(pool, async (client) => {
          const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
            .rows[0]!.pid;
          await kill(pid);
          await new Promise((resolve) => setTimeout(resolve, 300)); // let the 'error' event land
          await client.query('SELECT 1');
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(uncaught, []);
      // The dead clients were discarded, not returned to the pool.
      for (let i = 0; i < 5; i++) {
        const { rows } = await pool.query<{ one: number }>('SELECT 1 AS one');
        assert.equal(rows[0]?.one, 1);
      }
    } finally {
      process.off('uncaughtException', onUncaught);
      await superuser.end();
    }
  });

  it('recognises unique violations', async () => {
    await pool.query("INSERT INTO election_state (election_id, state) VALUES ('dup', 'DRAFT')");
    let caught: unknown;
    try {
      await pool.query("INSERT INTO election_state (election_id, state) VALUES ('dup', 'DRAFT')");
    } catch (error) {
      caught = error;
    }
    assert.equal(pgErrorCode(caught), '23505');
    assert.equal(isUniqueViolation(caught), true);
    assert.equal(isUniqueViolation(caught, 'election_state_pkey'), true);
    assert.equal(isUniqueViolation(caught, 'other_constraint'), false);
    assert.equal(isUniqueViolation(new Error('x')), false);
    assert.equal(pgErrorCode('x'), null);
    assert.equal(pgErrorCode({ code: 5 }), null);
  });
});
