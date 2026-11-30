import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import {
  b64uToBytes,
  bytesToB64u,
  GENESIS_CURSOR,
  hexToBytes,
  verifyChainSegment,
  type ChainEntry,
} from '@vs/crypto/ledger';
import {
  AlertListSchema,
  BoardHeadSchema,
  BoardPageSchema,
  getTier,
  HealthSchema,
  ReconcileSnapshotSchema,
  ReconcileStatusSchema,
  ReconcileTcListSchema,
  type BoardEntryWire,
} from '@vs/shared';
import { testDb, underHarness } from '@vs/test-harness/env';
import {
  buildTierApp,
  createBoardStore,
  createPool,
  recordAlert,
  type Pool,
} from '../src/index.js';
import { insertTestBallot, resetTestDatabase } from './helpers/db.js';
import { aliasN, ELECTION, randomIdentity, repoConfig, tcN } from './helpers/fixtures.js';

const hexToB64u = (hex: string): string => bytesToB64u(hexToBytes(hex));

describe('tier app', { skip: underHarness() ? false : 'run through npm test' }, () => {
  const cfg = repoConfig();
  const tier = getTier(cfg, 'pine');
  const identity = randomIdentity('pine', 'county');
  const board = createBoardStore(identity);
  let pool: Pool;
  let app: FastifyInstance;

  before(async () => {
    pool = await resetTestDatabase('county');
    app = buildTierApp({
      tier,
      jurisdictions: cfg,
      identity,
      pool,
      board,
      reconciler: null,
      logger: false,
    });
    await app.ready();
  });
  after(async () => {
    await app?.close();
    await pool?.end();
  });

  const get = (url: string) => app.inject({ method: 'GET', url });

  it('GET /health', async () => {
    const res = await get('/health');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(HealthSchema.parse(res.json()), {
      status: 'ok',
      tier: 'pine',
      kind: 'county',
      db: 'ok',
      boardSeq: 0,
    });
  });

  it('GET /board/head on an empty board', async () => {
    const res = await get('/board/head');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(BoardHeadSchema.parse(res.json()), {
      tier: 'pine',
      seq: 0,
      entryHash: 'A'.repeat(43),
      sig: null,
    });
  });

  it('GET /reconcile on an empty county returns the zero snapshot', async () => {
    const res = await get(`/reconcile?election=${ELECTION}&county=pine`);
    assert.equal(res.statusCode, 200);
    const snap = ReconcileSnapshotSchema.parse(res.json());
    assert.equal(snap.tier, 'pine');
    assert.equal(snap.ballotCount, 0);
    assert.equal(snap.submissionCount, 0);
    assert.equal(
      snap.activeSetHash,
      hexToB64u('c9e64ebd24c1df864f10fa84cc83b1e2a0632f3ad337f470502e8e53ab5b87c5'),
    );
    assert.equal(
      snap.submissionSetHash,
      hexToB64u('09e729a0aff038a895a0fd3528aa0e7dcda33c71164d2882f7b27f54ef9ecffd'),
    );
    assert.equal(
      snap.totalsHash,
      hexToB64u('04ff851179be08cac8cada19c18c4248e3fbf6d2447f357118b1996efbbacb28'),
    );
  });

  it('GET /reconcile rejects bad ids and out-of-scope counties', async () => {
    const outOfScope = await get(`/reconcile?election=${ELECTION}&county=cedar`);
    assert.equal(outOfScope.statusCode, 404);
    assert.equal(outOfScope.json().error, 'county_not_in_scope');
    for (const q of [
      'county=pine',
      `election=${ELECTION}`,
      `election=${ELECTION}&county=PINE`,
      `election=Demo&county=pine`,
      `election=${ELECTION}&county=pine&x=1`,
    ]) {
      const res = await get(`/reconcile?${q}`);
      assert.equal(res.statusCode, 400, q);
      assert.equal(res.json().error, 'bad_request');
      const tcs = await get(`/reconcile/tcs?${q}`);
      assert.equal(tcs.statusCode, 400, q);
    }
    assert.equal((await get(`/reconcile/tcs?election=${ELECTION}&county=harbor`)).statusCode, 404);
  });

  it('GET /board pages through entries that chain and parse', async () => {
    for (let i = 1; i <= 5; i++) {
      await insertTestBallot(pool, board, {
        electionId: ELECTION,
        countyId: 'pine',
        alias: aliasN(i),
        seq: 1,
        tc: tcN(i),
      });
    }
    const first = await get('/board?after=0&limit=2');
    assert.equal(first.statusCode, 200);
    const p1 = BoardPageSchema.parse(first.json());
    assert.deepEqual(
      p1.entries.map((e) => e.seq),
      [1, 2],
    );
    assert.equal(p1.head.seq, 5);
    const p2 = BoardPageSchema.parse((await get('/board?after=2')).json());
    assert.deepEqual(
      p2.entries.map((e) => e.seq),
      [3, 4, 5],
    );
    const all: BoardEntryWire[] = BoardPageSchema.parse((await get('/board')).json()).entries;
    assert.equal(all.length, 5);
    const chain: ChainEntry[] = all.map((e) => ({
      seq: e.seq,
      prevHash: b64uToBytes(e.prevHash, 32),
      entryType: e.entryType,
      body: e.body,
      entryHash: b64uToBytes(e.entryHash, 32),
      sig: b64uToBytes(e.sig, 64),
    }));
    const v = verifyChainSegment(chain, identity.publicKey, GENESIS_CURSOR);
    assert.ok(v.ok);
    assert.equal(v.cursor.seq, 5);
    assert.equal(bytesToB64u(v.cursor.hash), p1.head.entryHash);
    assert.deepEqual(BoardPageSchema.parse((await get('/board?after=5')).json()).entries, []);
  });

  it('GET /board validates its query', async () => {
    for (const q of ['after=-1', 'limit=0', 'limit=501', 'limit=x', 'after=1.5', 'bogus=1']) {
      const res = await get(`/board?${q}`);
      assert.equal(res.statusCode, 400, q);
      assert.equal(res.json().error, 'bad_request');
    }
    assert.equal((await get('/board?limit=500')).statusCode, 200);
  });

  it('GET /board/head on a non-empty board', async () => {
    const head = BoardHeadSchema.parse((await get('/board/head')).json());
    const last = await board.get(pool, 5);
    assert.ok(last);
    assert.deepEqual(head, {
      tier: 'pine',
      seq: 5,
      entryHash: bytesToB64u(last.entryHash),
      sig: bytesToB64u(last.sig),
    });
  });

  it('GET /reconcile/tcs lists the ballots in canonical order', async () => {
    const res = await get(`/reconcile/tcs?election=${ELECTION}&county=pine`);
    assert.equal(res.statusCode, 200);
    const list = ReconcileTcListSchema.parse(res.json());
    assert.equal(list.entries.length, 5);
    const aliases = list.entries.map((e) => e.alias);
    const sorted = [...aliases].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    assert.deepEqual(aliases, sorted);
    const snap = ReconcileSnapshotSchema.parse(
      (await get(`/reconcile?election=${ELECTION}&county=pine`)).json(),
    );
    assert.equal(snap.ballotCount, 5);
  });

  it('GET /reconcile/status is empty without a reconciler', async () => {
    const res = await get('/reconcile/status');
    assert.deepEqual(ReconcileStatusSchema.parse(res.json()), { tier: 'pine', pairs: [] });
  });

  it('GET /alerts lists recorded alerts, newest first, with filters', async () => {
    const base = {
      electionId: ELECTION,
      countyId: 'pine',
      observer: 'pine',
      alias: aliasN(1),
      seq: 1,
      detectedAt: '2026-12-01T00:00:40.000Z',
    } as const;
    await recordAlert(pool, board, {
      kind: 'extra_ballot',
      ...base,
      peer: 'aurora',
      tc: bytesToB64u(tcN(1)),
    });
    await recordAlert(pool, board, {
      kind: 'extra_ballot',
      ...base,
      peer: 'federal',
      tc: bytesToB64u(tcN(1)),
    });
    const res = await get('/alerts');
    assert.equal(res.statusCode, 200);
    const list = AlertListSchema.parse(res.json());
    assert.equal(list.tier, 'pine');
    assert.equal(list.alerts.length, 2);
    assert.ok(list.alerts[0]!.id > list.alerts[1]!.id);
    assert.equal(list.alerts[0]!.status, 'open');
    assert.equal(
      AlertListSchema.parse((await get(`/alerts?election=${ELECTION}&county=pine&limit=1`)).json())
        .alerts.length,
      1,
    );
    assert.equal(
      AlertListSchema.parse((await get('/alerts?county=cedar')).json()).alerts.length,
      0,
    );
    assert.equal(
      AlertListSchema.parse((await get('/alerts?election=other-2026')).json()).alerts.length,
      0,
    );
    for (const q of ['limit=0', 'limit=501', 'county=Pine', 'election=_x']) {
      assert.equal((await get(`/alerts?${q}`)).statusCode, 400, q);
    }
  });

  it('unknown routes return a JSON 404', async () => {
    for (const url of ['/nope', '/board/1', '/ballots']) {
      const res = await get(url);
      assert.equal(res.statusCode, 404);
      assert.deepEqual(res.json(), { error: 'not_found' });
    }
    const post = await app.inject({ method: 'POST', url: '/board', payload: {} });
    assert.equal(post.statusCode, 404);
  });

  it('GET /health answers 503 when the database is gone', async () => {
    const deadPool = createPool(testDb('county').app, 1);
    const deadApp = buildTierApp({
      tier,
      jurisdictions: cfg,
      identity,
      pool: deadPool,
      board,
      reconciler: null,
      logger: false,
    });
    try {
      assert.equal((await deadApp.inject({ method: 'GET', url: '/health' })).statusCode, 200);
      await deadPool.end();
      const res = await deadApp.inject({ method: 'GET', url: '/health' });
      assert.equal(res.statusCode, 503);
      assert.deepEqual(HealthSchema.parse(res.json()), {
        status: 'error',
        tier: 'pine',
        kind: 'county',
        db: 'error',
        boardSeq: null,
      });
      const boardRes = await deadApp.inject({ method: 'GET', url: '/board' });
      assert.equal(boardRes.statusCode, 500);
      assert.deepEqual(boardRes.json(), { error: 'internal' });
    } finally {
      await deadApp.close();
    }
  });
});
