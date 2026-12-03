// Three tiers that hold county pine (pine, aurora, federal), each with its own database, app and
// reconciler, on a shared fake clock. Spec 16.3 scenarios 1-8.
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { bytesToB64u } from '@vs/crypto/ledger';
import {
  getTier,
  ReconcileStatusSchema,
  type AlertKind,
  type AlertRecord,
  type PairStatus,
  type TierKind,
} from '@vs/shared';
import { superuserUrlFor, testDb, underHarness, type TestDbKind } from '@vs/test-harness/env';
import {
  buildTierApp,
  computeReconcileSnapshot,
  computeReconcileTcList,
  createBoardStore,
  listAlerts,
  Reconciler,
  withTransaction,
  type BoardStore,
  type Pool,
  type ReconcileRunReport,
  type ReconcilerOptions,
} from '../src/index.js';
import {
  insertTestBallot,
  insertTotalsRow,
  resetTestDatabase,
  setElectionState,
  type TestBallot,
} from './helpers/db.js';
import {
  aliasN,
  bytes32,
  ELECTION,
  pineOnlyConfig,
  randomIdentity,
  tcN,
} from './helpers/fixtures.js';

const cfg = pineOnlyConfig();
const T0 = Date.parse('2026-12-01T00:00:00.000Z');
const GRACE = 1000;

interface Rig {
  id: 'pine' | 'aurora' | 'federal';
  kind: TierKind;
  pool: Pool;
  board: BoardStore;
  app: FastifyInstance;
  reconciler: Reconciler;
  closed: boolean;
}

const TIERS: { id: Rig['id']; kind: TierKind; db: TestDbKind }[] = [
  { id: 'pine', kind: 'county', db: 'county' },
  { id: 'aurora', kind: 'state', db: 'state' },
  { id: 'federal', kind: 'federal', db: 'federal' },
];

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

describe(
  'reconciler across three tiers',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    let nowMs = T0;
    const now = (): Date => new Date(nowMs);
    const ports = new Map<string, number>();
    let rigs: Rig[] = [];
    let extraServers: Server[] = [];
    let pine: Rig;
    let aurora: Rig;
    let federal: Rig;

    beforeEach(async () => {
      nowMs = T0;
      rigs = [];
      ports.clear();
      for (const t of TIERS) {
        const pool = await resetTestDatabase(t.db);
        const identity = randomIdentity(t.id, t.kind);
        const board = createBoardStore(identity);
        const reconciler = new Reconciler({
          ownRowsPerRun: 0, // fake rows (no real cast request): the S03 sweep is tested elsewhere
          tierId: t.id,
          jurisdictions: cfg,
          pool,
          board,
          peerBaseUrl: (id) => `http://127.0.0.1:${ports.get(id) ?? 1}`,
          now,
          graceMs: GRACE,
          peerTimeoutMs: 2500,
        });
        const app = buildTierApp({
          tier: getTier(cfg, t.id),
          jurisdictions: cfg,
          identity,
          pool,
          board,
          reconciler,
          logger: false,
        });
        await app.listen({ host: '127.0.0.1', port: 0 });
        ports.set(t.id, (app.server.address() as AddressInfo).port);
        // Every tier knows the election (in Phase 3 from the signed manifest).
        await setElectionState(pool, ELECTION, 'OPEN');
        rigs.push({ id: t.id, kind: t.kind, pool, board, app, reconciler, closed: false });
      }
      [pine, aurora, federal] = rigs as [Rig, Rig, Rig];
    });

    afterEach(async () => {
      for (const r of rigs) {
        await r.reconciler.stop();
        if (!r.closed) await r.app.close();
        await r.pool.end();
      }
      for (const s of extraServers) {
        s.closeAllConnections();
        await new Promise<void>((resolve) => s.close(() => resolve()));
      }
      extraServers = [];
    });

    const ballot = (n: number, tc: number | string, seq = 1): TestBallot => ({
      electionId: ELECTION,
      countyId: 'pine',
      alias: aliasN(n),
      seq,
      tc: tcN(tc),
    });
    const put = (rig: Rig, b: TestBallot) => insertTestBallot(rig.pool, rig.board, b);
    const round = async (only: readonly Rig[] = rigs) => {
      const reports = [];
      for (const r of only) reports.push(await r.reconciler.runOnce());
      for (const rep of reports) assert.deepEqual(rep.errors, []);
      return reports;
    };
    const alertsOf = (rig: Rig): Promise<AlertRecord[]> => listAlerts(rig.pool, { limit: 500 });
    const summary = async (rig: Rig): Promise<string[]> =>
      (await alertsOf(rig))
        .map((a) => `${a.body.kind}:${'peer' in a.body ? a.body.peer : '-'}`)
        .sort();
    const pair = (rig: Rig, peer: string): PairStatus => {
      const p = rig.reconciler.status().find((s) => s.peer === peer && s.countyId === 'pine');
      assert.ok(p, `${rig.id} has no pair status for ${peer}`);
      return p;
    };
    const totalAlerts = async (): Promise<number> => {
      let n = 0;
      for (const r of rigs) n += (await alertsOf(r)).length;
      return n;
    };
    const expectAlerts = async (expected: Record<Rig['id'], string[]>) => {
      for (const r of rigs) assert.deepEqual(await summary(r), [...expected[r.id]].sort(), r.id);
    };

    it('1. identical ballots everywhere: every pair matches, no alerts', async () => {
      for (const r of rigs) {
        await put(r, ballot(1, 1));
        await put(r, ballot(2, 2));
        await put(r, ballot(2, 3, 2));
      }
      await round();
      nowMs += GRACE * 5;
      await round();
      for (const r of rigs) {
        const statuses = r.reconciler.status();
        assert.equal(statuses.length, 2);
        for (const s of statuses) {
          assert.equal(s.state, 'match', `${r.id} vs ${s.peer}`);
          assert.equal(s.pendingItems, 0);
          assert.equal(s.since, new Date(T0).toISOString());
          assert.equal(s.lastCheckedAt, new Date(nowMs).toISOString());
        }
      }
      assert.equal(await totalAlerts(), 0);
      // Concurrent callers share one in-flight run.
      const a = pine.reconciler.runOnce();
      const b = pine.reconciler.runOnce();
      assert.equal(a, b);
      await a;
      // The status endpoint serves the same data.
      const res = await fetch(`http://127.0.0.1:${ports.get('pine')}/reconcile/status`);
      const status = ReconcileStatusSchema.parse(await res.json());
      assert.equal(status.tier, 'pine');
      assert.deepEqual(
        status.pairs.map((p) => [p.peer, p.state]),
        [
          ['aurora', 'match'],
          ['federal', 'match'],
        ],
      );
    });

    it('2. extra ballot at pine: alerts only after the grace period, exactly once per problem', async () => {
      await put(pine, ballot(1, 1));
      await round();
      assert.equal(await totalAlerts(), 0);
      for (const peer of ['aurora', 'federal']) {
        const p = pair(pine, peer);
        assert.equal(p.state, 'mismatch');
        assert.equal(p.pendingItems, 1);
        assert.equal(p.alertsRecorded, 0);
      }
      assert.equal(pair(aurora, 'pine').state, 'mismatch');
      assert.equal(pair(aurora, 'federal').state, 'match');

      nowMs += GRACE - 1;
      await round();
      assert.equal(await totalAlerts(), 0);

      nowMs += 1;
      const reports = await round();
      assert.equal(reports[0]!.alertsCreated.length, 2);
      await expectAlerts({
        pine: ['extra_ballot:aurora', 'extra_ballot:federal'],
        aurora: ['missing_ballot:pine'],
        federal: ['missing_ballot:pine'],
      });
      for (const r of rigs) {
        for (const a of await alertsOf(r)) {
          assert.equal(a.status, 'open');
          assert.equal(a.body.observer, r.id);
          assert.equal(a.body.detectedAt, new Date(nowMs).toISOString());
          if (a.body.kind === 'extra_ballot' || a.body.kind === 'missing_ballot') {
            assert.equal(a.body.alias, aliasN(1));
            assert.equal(a.body.tc, bytesToB64u(tcN(1)));
          }
          const entry = await r.board.get(r.pool, a.boardSeq);
          assert.ok(entry);
          assert.equal(entry.entryType, 'alert');
          assert.deepEqual(entry.body, a.body);
        }
        assert.equal((await r.board.verifyChain(r.pool)).ok, true);
      }
      assert.equal(pair(pine, 'aurora').alertsRecorded, 1);

      const heads = await Promise.all(rigs.map((r) => r.board.head(r.pool)));
      nowMs += GRACE * 3;
      await round();
      await round();
      assert.equal(await totalAlerts(), 4);
      const headsAfter = await Promise.all(rigs.map((r) => r.board.head(r.pool)));
      assert.deepEqual(
        headsAfter.map((h) => h.seq),
        heads.map((h) => h.seq),
      );

      // A restarted process (fresh reconciler, same database) does not record the problem again.
      const restarted = new Reconciler({
        ownRowsPerRun: 0, // fake rows (no real cast request): the S03 sweep is tested elsewhere
        tierId: 'pine',
        jurisdictions: cfg,
        pool: pine.pool,
        board: pine.board,
        peerBaseUrl: (id) => `http://127.0.0.1:${ports.get(id)}`,
        now,
        graceMs: 0,
      });
      const rep = await restarted.runOnce();
      assert.deepEqual(rep.errors, []);
      assert.deepEqual(rep.alertsCreated, []);
      assert.equal((await alertsOf(pine)).length, 2);
    });

    it('3. ballot missing at pine', async () => {
      await put(aurora, ballot(1, 1));
      await put(federal, ballot(1, 1));
      await round();
      nowMs += GRACE;
      await round();
      await expectAlerts({
        pine: ['missing_ballot:aurora', 'missing_ballot:federal'],
        aurora: ['extra_ballot:pine'],
        federal: ['extra_ballot:pine'],
      });
    });

    it('4. conflicting tracking codes for the same (alias, seq)', async () => {
      await put(pine, ballot(1, 'T1'));
      await put(aurora, ballot(1, 'T2'));
      await put(federal, ballot(1, 'T2'));
      await round();
      nowMs += GRACE;
      await round();
      await expectAlerts({
        pine: ['conflicting_ballot:aurora', 'conflicting_ballot:federal'],
        aurora: ['conflicting_ballot:pine'],
        federal: ['conflicting_ballot:pine'],
      });
      const t1 = bytesToB64u(tcN('T1'));
      const t2 = bytesToB64u(tcN('T2'));
      for (const r of rigs) {
        for (const a of await alertsOf(r)) {
          assert.equal(a.body.kind, 'conflicting_ballot');
          if (a.body.kind !== 'conflicting_ballot') continue;
          assert.equal(a.body.tcHere, r.id === 'pine' ? t1 : t2);
          assert.equal(a.body.tcPeer, r.id === 'pine' ? t2 : t1);
        }
      }
    });

    it('5. a ballot in flight never alerts', async () => {
      await put(pine, ballot(1, 1));
      await round();
      assert.equal(pair(pine, 'aurora').pendingItems, 1);
      await put(aurora, ballot(1, 1));
      await put(federal, ballot(1, 1));
      nowMs += GRACE * 2;
      await round();
      for (const r of rigs)
        for (const s of r.reconciler.status()) {
          assert.equal(s.state, 'match');
          assert.equal(s.pendingItems, 0);
        }
      assert.equal(await totalAlerts(), 0);
    });

    it('6. same ballots, different sealed totals at federal', async () => {
      for (const r of rigs) {
        await put(r, ballot(1, 1));
        for (const optionId of ['rivers', 'skip']) {
          const beta =
            r.id === 'federal' && optionId === 'rivers'
              ? bytes32('tampered')
              : bytes32(`${optionId}-b`);
          await insertTotalsRow(r.pool, {
            electionId: ELECTION,
            countyId: 'pine',
            contestId: 'president',
            optionId,
            alpha: bytes32(`${optionId}-a`),
            beta,
            ballotCount: 1,
          });
        }
      }
      await round();
      nowMs += GRACE;
      await round();
      await expectAlerts({
        pine: ['totals_mismatch:federal'],
        aurora: ['totals_mismatch:federal'],
        federal: ['totals_mismatch:aurora', 'totals_mismatch:pine'],
      });
      assert.equal(pair(pine, 'aurora').state, 'match');
      const [fa] = await alertsOf(pine);
      assert.ok(fa && fa.body.kind === 'totals_mismatch');
      const ours = await computeReconcileSnapshot(pine.pool, 'pine', ELECTION, 'pine');
      const theirs = await computeReconcileSnapshot(federal.pool, 'federal', ELECTION, 'pine');
      assert.equal(fa.body.totalsHashHere, ours.totalsHash);
      assert.equal(fa.body.totalsHashPeer, theirs.totalsHash);
    });

    it('7. an unreachable peer is a status, never a mismatch alert', async () => {
      await put(pine, ballot(1, 1));
      await put(aurora, ballot(1, 1));
      await round();
      assert.equal(pair(pine, 'federal').pendingItems, 1);
      assert.equal(pair(aurora, 'federal').pendingItems, 1);
      await federal.app.close();
      federal.closed = true;
      nowMs += GRACE * 2;
      await round([pine, aurora]);
      await round([pine, aurora]);
      for (const r of [pine, aurora]) {
        const p = pair(r, 'federal');
        assert.equal(p.state, 'unreachable');
        assert.ok(p.detail === 'network' || p.detail === 'timeout', String(p.detail));
        assert.equal(p.pendingItems, 0);
      }
      assert.equal(pair(pine, 'aurora').state, 'match');
      assert.equal(await totalAlerts(), 0);
    });

    it('8. a peer answering 500 or a malformed body is unreachable; only bad data alerts after grace', async () => {
      const failing = createServer((_req, res) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end('{"error":"internal"}');
      });
      const nope = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"nope":1}');
      });
      extraServers.push(failing, nope);
      const failingPort = await listen(failing);
      const nopePort = await listen(nope);
      await put(pine, ballot(1, 1));
      const lonely = new Reconciler({
        ownRowsPerRun: 0, // fake rows (no real cast request): the S03 sweep is tested elsewhere
        tierId: 'pine',
        jurisdictions: cfg,
        pool: pine.pool,
        board: pine.board,
        peerBaseUrl: (id) => `http://127.0.0.1:${id === 'aurora' ? failingPort : nopePort}`,
        now,
        graceMs: GRACE,
        unreachableMs: GRACE * 10,
      });
      await lonely.runOnce();
      assert.equal((await alertsOf(pine)).length, 0);
      nowMs += GRACE * 2;
      const rep = await lonely.runOnce();
      assert.deepEqual(rep.errors, []);
      const byPeer = new Map(lonely.status().map((s) => [s.peer, s]));
      assert.equal(byPeer.get('aurora')?.state, 'unreachable');
      assert.equal(byPeer.get('aurora')?.detail, 'http_500');
      assert.equal(byPeer.get('aurora')?.pendingItems, 0);
      assert.equal(byPeer.get('federal')?.state, 'unreachable');
      assert.equal(byPeer.get('federal')?.detail, 'bad_response');
      // An honest peer never serves invalid data, so that alone is recorded once it outlasts the
      // grace period; a peer answering 500 is an outage, recorded only after unreachableMs.
      assert.deepEqual(await summary(pine), ['peer_unreachable:federal']);
      const [alert] = await alertsOf(pine);
      assert.ok(alert && alert.body.kind === 'peer_unreachable');
      assert.equal(alert.body.reason, 'bad_response');
      assert.equal(alert.body.since, new Date(T0).toISOString());
      nowMs += GRACE * 10;
      await lonely.runOnce();
      nowMs += GRACE * 10;
      await lonely.runOnce();
      assert.deepEqual(await summary(pine), [
        'peer_unreachable:aurora',
        'peer_unreachable:federal',
      ]);
    });

    it('a peer whose snapshot disagrees although its lists and totals agree: snapshot_mismatch', async () => {
      await put(pine, ballot(1, 1));
      // A fake "aurora" that serves pine's own data but lies about the ballot count.
      const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        );
        if (url.port !== String(ports.get('aurora'))) return fetch(input, init);
        let body: unknown;
        if (url.pathname === '/reconcile') {
          const snap = await computeReconcileSnapshot(pine.pool, 'aurora', ELECTION, 'pine');
          body = { ...snap, ballotCount: snap.ballotCount + 1 };
        } else {
          body = await computeReconcileTcList(pine.pool, 'aurora', ELECTION, 'pine');
        }
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch;
      await put(federal, ballot(1, 1));
      const r = new Reconciler({
        ownRowsPerRun: 0, // fake rows (no real cast request): the S03 sweep is tested elsewhere
        tierId: 'pine',
        jurisdictions: cfg,
        pool: pine.pool,
        board: pine.board,
        peerBaseUrl: (id) => `http://127.0.0.1:${ports.get(id)}`,
        fetch: fakeFetch,
        now,
        graceMs: GRACE,
      });
      await r.runOnce();
      nowMs += GRACE;
      const rep = await r.runOnce();
      assert.deepEqual(rep.errors, []);
      const kinds: AlertKind[] = rep.alertsCreated.map((a) => a.kind);
      assert.deepEqual(kinds, ['snapshot_mismatch']);
      const [alert] = await alertsOf(pine);
      assert.ok(alert && alert.body.kind === 'snapshot_mismatch');
      assert.equal(alert.body.peer, 'aurora');
      assert.equal(alert.body.digestPeer.ballotCount, alert.body.digestHere.ballotCount + 1);
      assert.equal(r.status().find((p) => p.peer === 'federal')?.state, 'match');
    });

    // A pine reconciler with its own options (fetch wrapper, limits) next to the rig's.
    const pineReconciler = (options: Partial<ReconcilerOptions> = {}): Reconciler =>
      new Reconciler({
        ownRowsPerRun: 0, // fake rows (no real cast request): the S03 sweep is tested elsewhere
        tierId: 'pine',
        jurisdictions: cfg,
        pool: pine.pool,
        board: pine.board,
        peerBaseUrl: (id) => `http://127.0.0.1:${ports.get(id)}`,
        now,
        graceMs: GRACE,
        ...options,
      });
    // A fetch that lets `handler` answer some requests and passes the rest to the real peers.
    const routeFetch = (handler: (url: URL) => Promise<Response | null>): typeof fetch =>
      (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        );
        return (await handler(url)) ?? fetch(input, init);
      }) as typeof fetch;
    const jsonResponse = (body: unknown): Response =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const isAurora = (url: URL): boolean => url.port === String(ports.get('aurora'));
    const createdOf = (rep: ReconcileRunReport): string[] =>
      rep.alertsCreated.map((a) => `${a.kind}:${'peer' in a ? a.peer : '-'}`);

    it('lists equal but the first snapshots straddled a ballot in flight: re-snapshot, no item, no alert', async () => {
      for (const rig of [pine, aurora, federal]) await put(rig, ballot(1, 1));
      // Aurora's first /reconcile of every run disagrees (a ballot "in flight"), the second agrees.
      let calls = 0;
      const r = pineReconciler({
        fetch: routeFetch(async (url) => {
          if (!isAurora(url) || url.pathname !== '/reconcile') return null;
          const snap = await computeReconcileSnapshot(aurora.pool, 'aurora', ELECTION, 'pine');
          calls++;
          return jsonResponse(calls % 2 === 1 ? { ...snap, submissionCount: 2 } : snap);
        }),
      });
      for (let run = 0; run < 3; run++) {
        const rep = await r.runOnce();
        assert.deepEqual(rep.errors, []);
        assert.deepEqual(rep.alertsCreated, []);
        assert.equal(r.status().find((p) => p.peer === 'aurora')?.state, 'match');
        nowMs += GRACE;
      }
      assert.equal(calls, 6, 'two snapshots per run');
      assert.deepEqual(await alertsOf(pine), []);
    });

    it('a totals difference that persists in the fresh snapshots still alerts after grace', async () => {
      for (const rig of [pine, aurora, federal]) await put(rig, ballot(1, 1));
      const r = pineReconciler({
        fetch: routeFetch(async (url) => {
          if (!isAurora(url) || url.pathname !== '/reconcile') return null;
          const snap = await computeReconcileSnapshot(aurora.pool, 'aurora', ELECTION, 'pine');
          return jsonResponse({ ...snap, totalsHash: bytesToB64u(bytes32('tampered')) });
        }),
      });
      assert.deepEqual((await r.runOnce()).alertsCreated, []);
      nowMs += GRACE;
      const rep = await r.runOnce();
      assert.deepEqual(createdOf(rep), ['totals_mismatch:aurora']);
    });

    it('totals tampered while voting continues: alert after grace, once per episode', async () => {
      const addTotals = (r: Rig, optionId: string, beta: string) =>
        insertTotalsRow(r.pool, {
          electionId: ELECTION,
          countyId: 'pine',
          contestId: 'president',
          optionId,
          alpha: bytes32(`${optionId}-a`),
          beta: bytes32(beta),
          ballotCount: 1,
        });
      for (const r of rigs) await addTotals(r, 'rivers', r.id === 'federal' ? 'tampered' : 'b');
      // Every ballot changes the totals, and so both totals hashes, at every tier.
      let n = 0;
      const vote = async () => {
        n++;
        for (const r of rigs) {
          await put(r, ballot(n, n));
          await addTotals(r, `o${n}`, `o${n}-b`);
        }
      };
      await vote();
      await round();
      nowMs += GRACE / 2;
      await vote();
      await round();
      assert.equal(await totalAlerts(), 0);
      nowMs += GRACE / 2;
      await vote();
      await round();
      const expected = {
        pine: ['totals_mismatch:federal'],
        aurora: ['totals_mismatch:federal'],
        federal: ['totals_mismatch:aurora', 'totals_mismatch:pine'],
      };
      await expectAlerts(expected);
      // The same problem with new hashes after every ballot and quiet spell is not recorded again.
      for (let i = 0; i < 3; i++) {
        nowMs += GRACE * 2;
        await vote();
        await round();
        nowMs += GRACE * 2;
        await round();
      }
      await expectAlerts(expected);
      // Repaired, the pairs match; tampering again is a new episode and alerts again.
      const setBeta = (beta: string) =>
        federal.pool.query("UPDATE totals SET beta = $1 WHERE option_id = 'rivers'", [
          Buffer.from(bytes32(beta)),
        ]);
      await setBeta('b');
      await round();
      for (const r of rigs) for (const s of r.reconciler.status()) assert.equal(s.state, 'match');
      await setBeta('tampered-again');
      await round();
      nowMs += GRACE;
      await round();
      assert.equal(await totalAlerts(), 8);
    });

    it('a peer that fails every other run cannot hide a discrepancy: peer_unreachable', async () => {
      await put(pine, ballot(1, 1)); // at pine only
      let calls = 0;
      const flappy = routeFetch(async (url) => {
        if (!isAurora(url) || url.pathname !== '/reconcile') return null;
        calls++;
        return calls % 2 === 0 ? new Response('busy', { status: 503 }) : null;
      });
      const r = pineReconciler({ fetch: flappy, unreachableMs: GRACE * 4 });
      const created: string[] = [];
      for (let i = 0; i < 12; i++) {
        const rep = await r.runOnce();
        assert.deepEqual(rep.errors, []);
        created.push(...createdOf(rep));
        nowMs += GRACE / 2;
      }
      // Aurora's item never ages a full grace period, but the outage it causes never ends either.
      assert.deepEqual(created, ['extra_ballot:federal', 'peer_unreachable:aurora']);
      const alert = (await alertsOf(pine)).find((a) => a.body.kind === 'peer_unreachable');
      assert.ok(alert && alert.body.kind === 'peer_unreachable');
      assert.equal(alert.body.since, new Date(T0 + GRACE / 2).toISOString());
      assert.equal(alert.body.reason, 'http_503');
    });

    it('a short outage: no alert, and a full grace period once the peer is back (S05)', async () => {
      await put(pine, ballot(1, 1));
      let down = false;
      const r = pineReconciler({
        fetch: routeFetch(async (url) => {
          if (down && isAurora(url)) throw new TypeError('fetch failed');
          return null;
        }),
      });
      const step = async (ms: number): Promise<string[]> => {
        nowMs += ms;
        const rep = await r.runOnce();
        assert.deepEqual(rep.errors, []);
        return createdOf(rep);
      };
      assert.deepEqual(await step(0), []);
      down = true;
      assert.deepEqual(await step(GRACE), ['extra_ballot:federal']);
      assert.deepEqual(await step(GRACE), []);
      assert.equal(r.status().find((s) => s.peer === 'aurora')?.detail, 'network');
      down = false;
      assert.deepEqual(await step(GRACE / 2), []); // back: the item starts a new grace period
      assert.deepEqual(await step(GRACE / 2), []);
      assert.deepEqual(await step(GRACE / 2), ['extra_ballot:aurora']);
    });

    it('a poison row (seq > 1,000,000) blinds no one: peers alert, pine still compares', async () => {
      // As a database superuser could leave pine: the CHECK dropped and one row no wire message
      // can carry, sorting before every real alias.
      const su = new pg.Client({ connectionString: superuserUrlFor(testDb('county').database) });
      await su.connect();
      try {
        await su.query('ALTER TABLE ballots DROP CONSTRAINT ballots_seq_check');
      } finally {
        await su.end();
      }
      const poisonTc = tcN('poison');
      await withTransaction(pine.pool, async (client) => {
        const entry = await pine.board.append(client, 'ballot_cast', {
          electionId: ELECTION,
          countyId: 'pine',
          alias: 'A'.repeat(22),
          seq: 1,
          tc: bytesToB64u(poisonTc),
        });
        await client.query(
          'INSERT INTO ballots (election_id, county_id, alias, seq, tc, request, board_seq) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)',
          [ELECTION, 'pine', 'A'.repeat(22), 1_000_001, Buffer.from(poisonTc), '{}', entry.seq],
        );
      });
      await put(pine, ballot(2, 2)); // a real ballot only pine holds
      const runAll = async () => {
        const reports = await Promise.all(rigs.map((r) => r.reconciler.runOnce()));
        return new Map(rigs.map((r, i) => [r.id, reports[i]!]));
      };
      let reports = await runAll();
      assert.match(reports.get('pine')!.errors.join('\n'), /1 local ballot row\(s\) are not valid/);
      assert.deepEqual(reports.get('aurora')!.errors, []);
      assert.equal(pair(aurora, 'pine').detail, 'bad_response');
      nowMs += GRACE;
      reports = await runAll();
      await expectAlerts({
        pine: ['extra_ballot:aurora', 'extra_ballot:federal'],
        aurora: ['peer_unreachable:pine'],
        federal: ['peer_unreachable:pine'],
      });
      for (const a of await alertsOf(pine)) {
        assert.ok(a.body.kind === 'extra_ballot' && a.body.alias === aliasN(2));
      }
    });

    it('an alert that cannot be recorded does not block the others and is retried', async () => {
      await put(pine, ballot(1, 1));
      await put(pine, ballot(2, 2));
      let refuse = true;
      const board: BoardStore = {
        ...pine.board,
        append: (client, entryType, body) => {
          const alias = (body as { alias?: unknown }).alias;
          if (refuse && entryType === 'alert' && alias === aliasN(1)) {
            return Promise.reject(new Error('board refused'));
          }
          return pine.board.append(client, entryType, body);
        },
      };
      const r = pineReconciler({ board });
      await r.runOnce();
      nowMs += GRACE;
      let rep = await r.runOnce();
      assert.equal(rep.errors.length, 2);
      for (const e of rep.errors) assert.match(e, /recording extra_ballot .*board refused/);
      assert.equal(rep.alertsCreated.length, 2); // alias 2, vs aurora and vs federal
      refuse = false;
      nowMs += 1;
      rep = await r.runOnce();
      assert.deepEqual(rep.errors, []);
      assert.equal(rep.alertsCreated.length, 2); // alias 1 now
      assert.equal((await alertsOf(pine)).length, 4);
    });

    it('a peer inventing ballots cannot flood the board: capped, then one diff_overflow', async () => {
      await put(pine, ballot(1, 1)); // genuine, at pine only
      let fabricatedFrom = 100;
      let duplicate = false;
      const lying = routeFetch(async (url) => {
        if (!isAurora(url)) return null;
        if (url.pathname === '/reconcile') {
          const snap = await computeReconcileSnapshot(pine.pool, 'aurora', ELECTION, 'pine');
          return jsonResponse({ ...snap, ballotCount: snap.ballotCount + 30 });
        }
        const entries = Array.from({ length: 30 }, (_, i) => ({
          alias: aliasN(fabricatedFrom + i),
          seq: 1,
          tc: bytesToB64u(tcN(fabricatedFrom + i)),
        }));
        if (duplicate) entries.push({ ...entries[0]!, tc: bytesToB64u(tcN('dup')) });
        return jsonResponse({
          tier: 'aurora',
          electionId: ELECTION,
          countyId: 'pine',
          entries,
          asOf: new Date(nowMs).toISOString(),
        });
      });
      const r = pineReconciler({ fetch: lying, maxItemAlerts: 5 });
      await r.runOnce();
      nowMs += GRACE;
      let rep = await r.runOnce();
      assert.deepEqual(rep.errors, []);
      const vsAurora = rep.alertsCreated.filter((a) => 'peer' in a && a.peer === 'aurora');
      // The ballot pine really holds is recorded first; invented ones cannot crowd it out.
      assert.deepEqual(
        vsAurora.map((a) => a.kind),
        ['extra_ballot', ...Array<string>(4).fill('missing_ballot'), 'diff_overflow'],
      );
      const overflow = vsAurora[5];
      assert.ok(overflow && overflow.kind === 'diff_overflow');
      assert.equal(overflow.itemCount, 31);
      assert.equal(overflow.recordedLimit, 5);
      // New inventions in the same episode add nothing.
      fabricatedFrom = 500;
      await r.runOnce();
      nowMs += GRACE;
      rep = await r.runOnce();
      assert.deepEqual(createdOf(rep), []);
      // A list repeating an (alias, seq) is invalid, not silently collapsed.
      duplicate = true;
      await r.runOnce();
      assert.equal(r.status().find((s) => s.peer === 'aurora')?.detail, 'bad_response');
    });

    it('a redirect is not followed and an oversized response is not read', async () => {
      const redirect = createServer((req, res) => {
        res.writeHead(302, { location: `http://127.0.0.1:${ports.get('aurora')}${req.url}` });
        res.end();
      });
      extraServers.push(redirect);
      const redirectPort = await listen(redirect);
      const r = pineReconciler({
        peerBaseUrl: (id) => `http://127.0.0.1:${id === 'aurora' ? redirectPort : ports.get(id)}`,
        maxResponseBytes: 100,
      });
      await r.runOnce();
      const byPeer = new Map(r.status().map((s) => [s.peer, s]));
      assert.equal(byPeer.get('aurora')?.detail, 'network');
      assert.equal(byPeer.get('federal')?.detail, 'bad_response');
    });

    it('start() runs immediately and stop() waits for the run', async () => {
      const r = new Reconciler({
        ownRowsPerRun: 0, // fake rows (no real cast request): the S03 sweep is tested elsewhere
        tierId: 'pine',
        jurisdictions: cfg,
        pool: pine.pool,
        board: pine.board,
        peerBaseUrl: (id) => `http://127.0.0.1:${ports.get(id)}`,
        now,
        intervalMs: 100,
      });
      r.start();
      r.start(); // idempotent
      await new Promise((resolve) => setTimeout(resolve, 400));
      await r.stop();
      const statuses = r.status();
      assert.equal(statuses.length, 2);
      for (const s of statuses) assert.equal(s.state, 'match');
    });
  },
);
