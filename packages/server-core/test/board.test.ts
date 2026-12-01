import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import pg from 'pg';
import {
  computeEntryHash,
  equalBytes,
  GENESIS_HASH,
  verifyEntrySignature,
} from '@vs/crypto/ledger';
import { BoardEntryWireSchema } from '@vs/shared';
import { superuserUrlFor, testDb, underHarness } from '@vs/test-harness/env';
import {
  boardEntryToWire,
  BoardError,
  createBoardStore,
  withTransaction,
  type Pool,
  type PoolClient,
} from '../src/index.js';
import { resetTestDatabase } from './helpers/db.js';
import { ELECTION, randomIdentity } from './helpers/fixtures.js';

const T0 = Date.parse('2026-12-01T00:00:00.000Z');
// Schema-valid only: the board checks the body's shape, never federal's signature.
const stateChange = (i: number) => {
  const at = new Date(T0 + i * 1000).toISOString();
  return {
    electionId: ELECTION,
    from: null,
    to: 'DRAFT',
    at,
    federal: {
      record: {
        version: 1,
        electionId: ELECTION,
        seq: 1,
        from: null,
        to: 'DRAFT',
        at,
        manifestHash: null,
        prevRecordHash: null,
      },
      signature: 'A'.repeat(86),
    },
  };
};

// A client that fails the test if any SQL reaches it.
const noSqlClient = {
  query: () => {
    throw new Error('SQL was issued for a body that should have been rejected first');
  },
} as unknown as PoolClient;

describe('BoardStore', { skip: underHarness() ? false : 'run through npm test' }, () => {
  const identity = randomIdentity('pine', 'county');
  const board = createBoardStore(identity);
  let pool: Pool;

  const appendN = async (n: number): Promise<void> => {
    for (let i = 1; i <= n; i++) {
      await withTransaction(pool, (c) => board.append(c, 'state_change', stateChange(i)));
    }
  };

  const asSuperuser = async (fn: (c: pg.Client) => Promise<unknown>): Promise<void> => {
    const c = new pg.Client({ connectionString: superuserUrlFor(testDb('county').database) });
    await c.connect();
    try {
      // Triggers off: the insider edit of THREAT_MODEL S03, which only verifyChain can catch.
      await c.query('SET session_replication_role = replica');
      await fn(c);
    } finally {
      await c.end();
    }
  };

  before(async () => {
    pool = await resetTestDatabase('county');
  });
  beforeEach(async () => {
    await pool.end();
    pool = await resetTestDatabase('county');
  });
  after(async () => {
    await pool?.end();
  });

  it('append returns a row whose hash and signature check out', async () => {
    const body = stateChange(1);
    const row = await withTransaction(pool, (c) => board.append(c, 'state_change', body));
    assert.equal(row.seq, 1);
    assert.ok(equalBytes(row.prevHash, GENESIS_HASH));
    const expected = computeEntryHash({
      prevHash: GENESIS_HASH,
      seq: 1,
      entryType: 'state_change',
      body,
    });
    assert.ok(equalBytes(row.entryHash, expected));
    assert.ok(verifyEntrySignature(row.entryHash, row.sig, identity.publicKey));
    assert.deepEqual(row.body, body);
    assert.ok(row.createdAt instanceof Date);

    const row2 = await withTransaction(pool, (c) =>
      board.append(c, 'state_change', stateChange(2)),
    );
    assert.equal(row2.seq, 2);
    assert.ok(equalBytes(row2.prevHash, row.entryHash));
    const head = await board.head(pool);
    assert.equal(head.seq, 2);
    assert.ok(equalBytes(head.entryHash, row2.entryHash));
  });

  it('a rolled-back transaction leaves no entry and an unchanged head', async () => {
    await appendN(1);
    const before = await board.head(pool);
    await assert.rejects(
      withTransaction(pool, async (c) => {
        await board.append(c, 'state_change', stateChange(2));
        throw new Error('caller failed after appending');
      }),
      /caller failed/,
    );
    const afterHead = await board.head(pool);
    assert.equal(afterHead.seq, before.seq);
    assert.ok(equalBytes(afterHead.entryHash, before.entryHash));
    assert.equal(await board.get(pool, 2), null);
    // The chain continues normally afterwards.
    const row = await withTransaction(pool, (c) => board.append(c, 'state_change', stateChange(3)));
    assert.equal(row.seq, 2);
  });

  it('rejects invalid and non-canonical bodies before any SQL', async () => {
    const check = async (
      body: unknown,
      code: BoardError['code'],
      entryType: 'state_change' | 'manifest' = 'state_change',
    ) => {
      await assert.rejects(board.append(noSqlClient, entryType, body), (e) => {
        assert.ok(e instanceof BoardError);
        assert.equal(e.code, code);
        return true;
      });
    };
    await check({ electionId: ELECTION, to: 'DRAFT' }, 'invalid_body');
    await check({ ...stateChange(1), extra: 1 }, 'invalid_body');
    await check({ ...stateChange(1), from: 1.5 }, 'invalid_body');
    await check(null, 'invalid_body');
    // Passes the schema (titles are free text) but has a lone surrogate, which JCS refuses.
    const A43 = 'A'.repeat(43);
    const manifest = {
      manifest: {
        version: 1,
        electionId: ELECTION,
        title: 'bad \ud800 title',
        opensAt: '2026-12-01T00:00:00.000Z',
        closesAt: '2026-12-02T00:00:00.000Z',
        contests: [
          {
            contestId: 'president',
            jurisdiction: 'federal',
            title: 'President',
            selections: 1,
            options: [
              { optionId: 'rivers', label: 'Alex Rivers' },
              { optionId: 'skip', label: 'Skip' },
            ],
          },
        ],
        ballotStyles: [{ styleId: 'pine', countyId: 'pine', contestIds: ['president'] }],
        trustees: [{ trusteeId: 'federal', publicKey: A43, pok: { a: A43, z: A43 } }],
        jointKey: A43,
        tierPublicKeys: [{ tierId: 'federal', publicKey: A43 }],
      },
      signature: 'A'.repeat(86),
    };
    await check(manifest, 'non_canonical_body', 'manifest');
    assert.equal((await board.head(pool)).seq, 0);
  });

  it('list, head and get', async () => {
    assert.equal((await board.head(pool)).seq, 0);
    assert.ok(equalBytes((await board.head(pool)).entryHash, GENESIS_HASH));
    await appendN(5);
    const all = await board.list(pool, 0, 100);
    assert.deepEqual(
      all.map((r) => r.seq),
      [1, 2, 3, 4, 5],
    );
    assert.deepEqual(
      (await board.list(pool, 2, 2)).map((r) => r.seq),
      [3, 4],
    );
    assert.deepEqual(await board.list(pool, 5, 10), []);
    const third = await board.get(pool, 3);
    assert.ok(third);
    assert.deepEqual(third.body, stateChange(3));
    assert.equal(await board.get(pool, 6), null);
    const head = await board.head(pool);
    assert.equal(head.seq, 5);
    assert.ok(equalBytes(head.entryHash, all[4]!.entryHash));
    for (const row of all) BoardEntryWireSchema.parse(boardEntryToWire(row));
  });

  it('verifyChain accepts an untouched 20-entry chain, in any batch size', async () => {
    await appendN(20);
    for (const batchSize of [undefined, 1, 7, 20, 500]) {
      const v = await board.verifyChain(pool, batchSize === undefined ? {} : { batchSize });
      assert.equal(v.ok, true);
      assert.equal(v.length, 20);
    }
    const empty = createBoardStore(identity);
    assert.equal((await empty.verifyChain(pool)).ok, true);
  });

  it('verifyChain catches a superuser editing a body', async () => {
    await appendN(20);
    await asSuperuser((c) =>
      c.query(`UPDATE board_entries SET body = jsonb_set(body, '{to}', '"OPEN"') WHERE seq = 7`),
    );
    const v = await board.verifyChain(pool);
    assert.equal(v.ok, false);
    assert.ok(!v.ok);
    assert.equal(v.problem.kind, 'entry_hash_mismatch');
    assert.equal(v.problem.seq, 7);
    assert.equal(v.length, 6);
  });

  it('verifyChain catches a superuser deleting the last entry', async () => {
    await appendN(20);
    await asSuperuser((c) => c.query('DELETE FROM board_entries WHERE seq = 20'));
    const v = await board.verifyChain(pool);
    assert.ok(!v.ok);
    assert.equal(v.problem.kind, 'head_mismatch');
    assert.equal(v.problem.seq, 20);
    assert.equal(v.length, 19);
  });

  it('verifyChain catches a superuser replacing a signature', async () => {
    await appendN(20);
    await asSuperuser((c) =>
      c.query(
        'UPDATE board_entries SET sig = (SELECT sig FROM board_entries WHERE seq = 3) WHERE seq = 12',
      ),
    );
    const v = await board.verifyChain(pool);
    assert.ok(!v.ok);
    assert.equal(v.problem.kind, 'bad_signature');
    assert.equal(v.problem.seq, 12);
  });

  it('verifyChain rejects a chain signed by another key', async () => {
    await appendN(3);
    const other = createBoardStore(randomIdentity('pine', 'county'));
    const v = await other.verifyChain(pool);
    assert.ok(!v.ok);
    assert.equal(v.problem.kind, 'bad_signature');
    assert.equal(v.problem.seq, 1);
  });

  it('50 concurrent appends give seqs 1..50 and a valid, unforked chain', async () => {
    // resetTestDatabase gives a pool of 4 (the app role's connection limit), so 50 transactions
    // contend for 4 connections and for the board_head row lock.
    const rows = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        withTransaction(pool, (c) => board.append(c, 'state_change', stateChange(i + 1))),
      ),
    );
    assert.deepEqual(
      rows.map((r) => r.seq).sort((a, b) => a - b),
      Array.from({ length: 50 }, (_, i) => i + 1),
    );
    const listed = await board.list(pool, 0, 500);
    assert.equal(listed.length, 50);
    const v = await board.verifyChain(pool);
    assert.equal(v.ok, true);
    assert.equal(v.length, 50);
  });
});
