// The count step at a follower (Phase 5b spec 7.3.3, 10.2), on the real test database with a stub
// federal: the basis is re-checked and stored with its board entry right after the TALLYING
// record; a differently signed basis later is logged as equivocation and the stored one kept; each
// trustee's shares are verified here and stored for this tier's scope only (one board entry per
// trustee); a false share refuses that trustee alone (nothing stored for it, GET /results says
// refused); results are counted (the stub's encrypted choices), disputed (own totals not the agreed
// ones) or withheld; a county with no ballots counts zeros without shares; a second pass, a restart
// and runForElection racing the loop write every row once; logs carry no title or team name.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { encodePoint, BASE_POINT, decodePoint } from '@vs/crypto/ballot';
import { countBasisHash } from '@vs/crypto/election';
import type { CountView, DecryptionShareWire } from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import {
  COUNT_BACKOFF_BASE_MS,
  COUNT_BACKOFF_MAX_MS,
  COUNT_IDLE_PASSES,
  CountMemory,
  createCountExtension,
  listStoredResults,
  readTierResults,
  runCountSync,
} from '../../src/count/index.js';
import { boardSummary, type Follower } from '../lifecycle/helpers.js';
import {
  basisCounty,
  buildBasis,
  castCounty,
  countView,
  countyData,
  digestOf,
  ELECTION,
  honestCounties,
  honestSummaries,
  makeWorld,
  signBasis,
  startCountFollower,
  stubWorld,
  trusteeShares,
  type CountWorld,
} from './helpers.js';

async function counts(f: Follower): Promise<Record<string, number>> {
  const { rows } = await f.pool.query<Record<string, number>>(
    `SELECT (SELECT count(*)::int FROM count_basis) AS basis,
            (SELECT count(*)::int FROM decryption_shares) AS shares,
            (SELECT count(*)::int FROM results) AS results,
            (SELECT count(*)::int FROM board_entries) AS board`,
  );
  return rows[0]!;
}

function assertNoNames(world: CountWorld, f: Follower): void {
  const text = JSON.stringify(f.logs);
  assert.ok(!text.includes(world.manifest.title ?? world.cfg.ballotTemplate.title));
  for (const c of world.cfg.ballotTemplate.contests) {
    for (const o of c.options) assert.ok(!text.includes(o.label), `log names ${o.label}`);
  }
}

function tamper(shares: DecryptionShareWire[], index = 0): DecryptionShareWire[] {
  const copy = structuredClone(shares);
  const s = copy[index]!;
  s.share = encodePoint(decodePoint(s.share).add(BASE_POINT));
  return copy;
}

describe(
  'count step at a follower',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    it('stores the basis, verifies and stores shares per trustee, counts, and stays idempotent', async () => {
      const world = makeWorld();
      const f = await startCountFollower(world, 'county');
      try {
        const basis = buildBasis(world, honestCounties(world));
        const signed = signBasis(world, basis);
        const basisHash = countBasisHash(basis);
        const memory = new CountMemory();

        // Pass 1: the basis only (no shares uploaded yet).
        let view: CountView = countView(world, signed, basisHash, null);
        let peers = stubWorld(world, view);
        let report = await runCountSync({ ctx: f.ctx, peers, memory });
        assert.equal(report.elections.length, 1);
        assert.equal(report.elections[0]!.basis, 'stored');
        assert.deepEqual(report.elections[0]!.results, []);
        const board = await boardSummary(f.pool);
        const tallying = board.findIndex(([t, to]) => t === 'state_change' && to === 'TALLYING');
        assert.ok(tallying > 0);
        assert.deepEqual(board[tallying + 1], ['count_basis', null]);
        assert.equal((await readTierResults(f.ctx, memory, ELECTION)).basis.status, 'accepted');

        // Pass 2: federal now serves a different, validly signed basis: equivocation, kept.
        const forged = structuredClone(basis);
        forged.counties[0]!.observations[0].asOf = '2026-12-01T06:59:59.000Z';
        view = countView(world, signBasis(world, forged), countBasisHash(forged), null);
        peers = stubWorld(world, view);
        report = await runCountSync({ ctx: f.ctx, peers, memory });
        assert.equal(report.elections[0]!.basis, 'kept');
        assert.deepEqual(report.elections[0]!.refusal, {
          reason: 'basis_conflict',
          countyId: null,
        });
        assert.ok(
          f.logs.some(
            (l) =>
              l.level === 'error' && l.message === 'count: federal signed a different count basis',
          ),
        );
        assert.equal((await counts(f)).basis, 1);

        // Pass 3: all shares, one trustee's with a false share: that trustee alone is refused.
        const shares = trusteeShares(world, basis);
        const liar = world.manifest.trustees[1]!.trusteeId;
        const lying = new Map(shares);
        lying.set(liar, tamper(shares.get(liar)!));
        view = countView(world, signed, basisHash, lying);
        peers = stubWorld(world, view);
        report = await runCountSync({ ctx: f.ctx, peers, memory });
        const r3 = report.elections[0]!;
        assert.deepEqual(
          r3.sharesStored,
          world.manifest.trustees.map((t) => t.trusteeId).filter((id) => id !== liar),
        );
        assert.deepEqual(r3.sharesRefused, [{ trusteeId: liar, reason: 'invalid_share' }]);
        assert.deepEqual(r3.results, []);
        const { rows: liarRows } = await f.pool.query(
          'SELECT 1 FROM decryption_shares WHERE trustee_id = $1',
          [liar],
        );
        assert.equal(liarRows.length, 0);
        const results3 = await readTierResults(f.ctx, memory, ELECTION);
        assert.deepEqual(
          results3.shares.find((s) => s.trusteeId === liar),
          { trusteeId: liar, status: 'refused', reason: 'invalid_share', boardSeq: null },
        );
        // Scope only: pine's targets, one board entry per trustee.
        const { rows: counties } = await f.pool.query<{ county_id: string }>(
          'SELECT DISTINCT county_id FROM decryption_shares',
        );
        assert.deepEqual(
          counties.map((r) => r.county_id),
          ['pine'],
        );
        const { rows: entries } = await f.pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM board_entries WHERE entry_type = 'decryption_share'",
        );
        assert.equal(entries[0]!.n, world.manifest.trustees.length - 1);

        // Pass 4: the honest shares: pine is counted, exactly its encrypted choices.
        view = countView(world, signed, basisHash, shares);
        peers = stubWorld(world, view);
        report = await runCountSync({ ctx: f.ctx, peers, memory });
        assert.deepEqual(report.elections[0]!.sharesStored, [liar]);
        assert.deepEqual(report.elections[0]!.results, [{ countyId: 'pine', status: 'counted' }]);
        const stored = await listStoredResults(f.pool, ELECTION);
        assert.equal(stored.length, 1);
        assert.equal(stored[0]!.body.status, 'counted');
        assert.deepEqual(stored[0]!.body.contests, countyData(world, 'pine').expected);
        assert.equal(stored[0]!.body.basisHash, basisHash);
        assert.equal(stored[0]!.body.tier, 'pine');
        const after = await readTierResults(f.ctx, memory, ELECTION);
        assert.ok(after.shares.every((s) => s.status === 'stored'));
        assert.equal(after.results.length, 1);

        // A second pass and a restart (fresh memory) change nothing.
        const before = await counts(f);
        report = await runCountSync({ ctx: f.ctx, peers, memory });
        assert.deepEqual(report.elections, []);
        report = await runCountSync({ ctx: f.ctx, peers, memory: new CountMemory() });
        assert.deepEqual(report.elections, []);
        assert.deepEqual(await counts(f), before);
        assert.ok((await f.ctx.board.verifyChain(f.pool)).ok);
        assertNoNames(world, f);
      } finally {
        await f.close();
      }
    });

    it('publishes disputed when its own totals are not the agreed ones', async () => {
      const world = makeWorld();
      // Pine's database was stuffed: one more ballot than the state and federal hold.
      const honest = countyData(world, 'pine');
      const stuffed = castCounty(world.manifest, 'pine', 5);
      const f = await startCountFollower(world, 'county', { pine: stuffed });
      try {
        const counties = honestCounties(world);
        const h = digestOf(ELECTION, honest);
        counties[0] = basisCounty(world, 'pine', [digestOf(ELECTION, stuffed), h, h], [honest]);
        assert.equal(counties[0]!.outcome, 'two_of_three');
        assert.equal(counties[0]!.oddTier, 'pine');
        const basis = buildBasis(world, counties);
        const basisHash = countBasisHash(basis);
        const view = countView(
          world,
          signBasis(world, basis),
          basisHash,
          trusteeShares(world, basis),
        );
        const report = await runCountSync({ ctx: f.ctx, peers: stubWorld(world, view) });
        assert.equal(report.elections[0]!.basis, 'stored');
        assert.deepEqual(report.elections[0]!.results, [{ countyId: 'pine', status: 'disputed' }]);
        const [r] = await listStoredResults(f.pool, ELECTION);
        assert.equal(r!.body.reason, 'totals_differ');
        assert.equal(r!.body.contests, null);
        assert.equal(r!.body.totalsHash, digestOf(ELECTION, stuffed).totalsHash);
        assert.equal(r!.body.ballotCount, 5);
        const results = await readTierResults(f.ctx, new CountMemory(), ELECTION);
        assert.equal(results.basis.checks[0]!.ownTotals, 'differs');
      } finally {
        await f.close();
      }
    });

    it('publishes withheld for a withheld county, with no shares needed', async () => {
      const world = makeWorld();
      const f = await startCountFollower(world, 'county');
      try {
        const counties = honestCounties(world);
        const d = digestOf(ELECTION, countyData(world, 'pine'));
        counties[0] = basisCounty(world, 'pine', ['unreachable', 'unreachable', d], []);
        const basis = buildBasis(world, counties);
        const view = countView(world, signBasis(world, basis), countBasisHash(basis), null);
        const memory = new CountMemory();
        const report = await runCountSync({ ctx: f.ctx, peers: stubWorld(world, view), memory });
        assert.deepEqual(report.elections[0]!.results, [{ countyId: 'pine', status: 'withheld' }]);
        const [r] = await listStoredResults(f.pool, ELECTION);
        assert.equal(r!.body.reason, 'too_few_observations');
        assert.equal(r!.body.ballotCount, countyData(world, 'pine').ballots);
        const results = await readTierResults(f.ctx, memory, ELECTION);
        assert.ok(results.shares.every((s) => s.status === 'not_needed'));
      } finally {
        await f.close();
      }
    });

    it('counts zeros for a county with no ballots, without any share', async () => {
      const world = makeWorld({ pine: 0 });
      const f = await startCountFollower(world, 'county');
      try {
        const basis = buildBasis(world, honestCounties(world));
        const view = countView(world, signBasis(world, basis), countBasisHash(basis), null);
        const report = await runCountSync({ ctx: f.ctx, peers: stubWorld(world, view) });
        assert.deepEqual(report.elections[0]!.results, [{ countyId: 'pine', status: 'counted' }]);
        const [r] = await listStoredResults(f.pool, ELECTION);
        assert.ok(r!.body.contests!.every((c) => c.options.every((o) => o.count === 0)));
        assert.equal((await counts(f)).shares, 0);
      } finally {
        await f.close();
      }
    });

    it('a state counts both its counties; runForElection racing the loop writes each row once', async () => {
      const world = makeWorld();
      const f = await startCountFollower(world, 'state');
      try {
        const basis = buildBasis(world, honestCounties(world));
        const shares = trusteeShares(world, basis);
        const view = countView(world, signBasis(world, basis), countBasisHash(basis), shares);
        const count = createCountExtension(f.ctx, { peers: stubWorld(world, view) });
        await Promise.all([
          count.runOnce!(),
          count.runForElection(ELECTION),
          count.runForElection(ELECTION),
          count.runOnce!(),
        ]);
        const n = await counts(f);
        assert.equal(n.basis, 1);
        assert.equal(n.results, 2);
        const targets = shares.get('federal')!.filter((s) => s.countyId !== 'harbor').length;
        assert.equal(n.shares, targets * world.manifest.trustees.length);
        const results = await listStoredResults(f.pool, ELECTION);
        for (const countyId of ['pine', 'cedar']) {
          const r = results.find((x) => x.countyId === countyId);
          assert.equal(r?.body.status, 'counted');
          assert.deepEqual(r?.body.contests, countyData(world, countyId).expected);
          assert.equal(r?.body.tier, 'aurora');
        }
        const { rows } = await f.pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM board_entries WHERE entry_type = 'count_basis'",
        );
        assert.equal(rows[0]!.n, 1);
        assertNoNames(world, f);
      } finally {
        await f.close();
      }
    });

    it('postpones while federal is unreachable and waits for the TALLYING record', async () => {
      const world = makeWorld();
      const f = await startCountFollower(world, 'county');
      try {
        const basis = buildBasis(world, honestCounties(world));
        const view = countView(world, signBasis(world, basis), countBasisHash(basis), null);
        const peers = stubWorld(world, view);
        peers.set('federal', `/elections/${ELECTION}/count`, 'timeout');
        let report = await runCountSync({ ctx: f.ctx, peers });
        assert.equal(report.elections[0]!.basis, 'skipped');
        const summaries = honestSummaries(world);
        const down = stubWorld(
          world,
          view,
          new Map([...summaries].filter(([id]) => id !== 'federal')),
        );
        report = await runCountSync({ ctx: f.ctx, peers: down });
        assert.equal(report.elections[0]!.basis, 'postponed');
        assert.equal((await counts(f)).basis, 0);
        // An election without a stored record 5 here is not counted yet.
        report = await runCountSync({ ctx: f.ctx, peers, electionId: 'not-tallying-here' });
        assert.equal(report.elections[0]!.basis, 'skipped');
        assert.ok(f.logs.some((l) => l.message === 'count: waiting for the TALLYING record'));
      } finally {
        await f.close();
      }
    });
  },
);

describe('count back-off per election (F5)', () => {
  it('an idle election backs off, doubling up to the cap; progress or a new upload resets it', () => {
    const m = new CountMemory();
    let now = 1_000_000;
    for (let i = 0; i < COUNT_IDLE_PASSES; i++) {
      assert.equal(m.due('e', now), true);
      m.afterPass('e', now, false, 'v1');
    }
    // The next idle pass starts the back-off.
    m.afterPass('e', now, false, 'v1');
    assert.equal(m.due('e', now + COUNT_BACKOFF_BASE_MS - 1), false);
    assert.equal(m.due('e', now + COUNT_BACKOFF_BASE_MS), true);
    m.afterPass('e', now, false, 'v1');
    assert.equal(m.due('e', now + 2 * COUNT_BACKOFF_BASE_MS - 1), false);
    for (let i = 0; i < 20; i++) m.afterPass('e', now, false, 'v1');
    assert.equal(m.due('e', now + COUNT_BACKOFF_MAX_MS - 1), false);
    assert.equal(m.due('e', now + COUNT_BACKOFF_MAX_MS), true);
    // A new upload at federal (what it serves changed) resets it.
    now += COUNT_BACKOFF_MAX_MS;
    m.afterPass('e', now, false, 'v2');
    assert.equal(m.due('e', now), true);
    for (let i = 0; i <= COUNT_IDLE_PASSES; i++) m.afterPass('e', now, false, 'v2');
    assert.equal(m.due('e', now), false);
    // Progress resets it too; other elections are not affected.
    m.afterPass('e', now, true, 'v2');
    assert.equal(m.due('e', now), true);
    assert.equal(m.due('other', now), true);
  });
});
