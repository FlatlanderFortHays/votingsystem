// Sealed running totals (DESIGN 11.1; spec 4.6): a first ballot adds, a re-vote adds the new
// ballot and subtracts the superseded one; two databases that receive the same ballots in a
// different order hold byte-identical totals rows (so the reconciler's totalsHash agrees); and the
// totals decrypt (with the four trustees' secrets summed) to the ACTIVE ballots' choices only.
// Phase 5b: adjustTotals (the demo's Simulate cheating, as an insider would) changes the sealed
// totals with the intake's own arithmetic: add then remove restores every byte, and a count may
// never go below 0 or touch a row that does not exist.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ciphertextFromBytes, decryptWithSecret, scalarAdd } from '@vs/crypto/ballot';
import { ballotStyleSpecFromManifest } from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { computeReconcileSnapshot, withTransaction, type Pool } from '../../src/index.js';
import { adjustTotals } from '../../src/voting/index.js';
import {
  addRosterKey,
  applySim,
  ELECTION,
  expectOk,
  makeCast,
  manifestOf,
  newWorld,
  post,
  startVotingTier,
  Voter,
  type VotingTier,
} from './helpers.js';

interface TotalsRow {
  contest_id: string;
  option_id: string;
  alpha: Buffer;
  beta: Buffer;
  ballot_count: number;
}

async function totalsRows(pool: Pool): Promise<TotalsRow[]> {
  const { rows } = await pool.query<TotalsRow>(
    `SELECT contest_id, option_id, alpha, beta, ballot_count FROM totals
      WHERE election_id = $1 AND county_id = 'pine' ORDER BY contest_id, option_id`,
    [ELECTION],
  );
  return rows;
}

describe('sealed running totals', { skip: underHarness() ? false : 'run through npm test' }, () => {
  const world = newWorld();
  let pine: VotingTier;
  let aurora: VotingTier;
  const a = new Voter();
  const b = new Voter();

  before(async () => {
    world.sim.advanceTo('OPEN');
    pine = await startVotingTier(world, 'pine');
    aurora = await startVotingTier(world, 'aurora');
    await applySim(pine, world.sim);
    await applySim(aurora, world.sim);
    for (const v of [a, b]) {
      v.newKey();
      const here = await addRosterKey(pine, v.rosterBody(ELECTION));
      await addRosterKey(aurora, v.rosterBody(ELECTION), here.countyBoardSeq);
    }
  });
  after(async () => {
    await pine?.close();
    await aurora?.close();
  });

  const secret = (): bigint => world.sim.trustees.reduce((s, t) => scalarAdd(s, t.secret), 0n);

  function decrypted(rows: TotalsRow[]): Map<string, number> {
    const s = secret();
    return new Map(
      rows.map((r) => [
        `${r.contest_id}/${r.option_id}`,
        decryptWithSecret(
          ciphertextFromBytes({ alpha: Uint8Array.from(r.alpha), beta: Uint8Array.from(r.beta) }),
          s,
          10,
        ),
      ]),
    );
  }

  it('first ballot, then a re-vote; arrival order does not change a byte; totals decrypt to the active ballots', async () => {
    const manifest = manifestOf(world);
    const style = ballotStyleSpecFromManifest(manifest, 'pine');
    const president = style.contests[0]!;
    const [x, y] = [president.options[0]!, president.options[1]!];
    const a1 = makeCast(world, a, { seq: 1, choices: { [president.contestId]: x } });
    const b1 = makeCast(world, b, { seq: 1, choices: { [president.contestId]: y } });
    const a2 = makeCast(world, a, { seq: 2, choices: { [president.contestId]: y } });

    // First ballot at pine.
    expectOk(await post(pine.app, '/ballots', a1));
    let rows = await totalsRows(pine.pool);
    assert.equal(
      rows.length,
      style.contests.reduce((n, c) => n + c.options.length, 0),
    );
    assert.ok(rows.every((r) => r.ballot_count === 1));
    let counts = decrypted(rows);
    assert.equal(counts.get(`${president.contestId}/${x}`), 1);
    assert.equal(counts.get(`${president.contestId}/${y}`), 0);

    // pine: a1, b1, a2.   aurora: b1, a1, a2.
    expectOk(await post(pine.app, '/ballots', b1));
    expectOk(await post(pine.app, '/ballots', a2));
    for (const req of [b1, a1, a2]) expectOk(await post(aurora.app, '/ballots', req));

    rows = await totalsRows(pine.pool);
    const there = await totalsRows(aurora.pool);
    assert.deepEqual(rows, there, 'byte-identical totals rows at both databases');
    assert.ok(
      rows.every((r) => r.ballot_count === 2),
      'two active ballots',
    );
    const here = await computeReconcileSnapshot(pine.pool, 'pine', ELECTION, 'pine');
    const peer = await computeReconcileSnapshot(aurora.pool, 'aurora', ELECTION, 'pine');
    assert.equal(here.totalsHash, peer.totalsHash);
    assert.equal(here.activeSetHash, peer.activeSetHash);
    assert.equal(here.submissionSetHash, peer.submissionSetHash);

    counts = decrypted(rows);
    assert.equal(counts.get(`${president.contestId}/${x}`), 0, "a1's choice was superseded");
    assert.equal(counts.get(`${president.contestId}/${y}`), 2);
    for (const contest of style.contests.slice(1)) {
      assert.equal(counts.get(`${contest.contestId}/${contest.options[0]}`), 2);
      for (const option of contest.options.slice(1)) {
        assert.equal(counts.get(`${contest.contestId}/${option}`), 0);
      }
    }
    for (const pool of [pine.pool, aurora.pool]) {
      const { rows: c } = await pool.query(
        'SELECT ballot_count, submission_count FROM counters WHERE election_id = $1',
        [ELECTION],
      );
      assert.deepEqual(c[0], { ballot_count: 2, submission_count: 3 });
    }
  });

  async function countersOf(pool: Pool): Promise<unknown> {
    const { rows } = await pool.query(
      `SELECT ballot_count, submission_count FROM counters
        WHERE election_id = $1 AND county_id = 'pine'`,
      [ELECTION],
    );
    return rows[0];
  }

  it('adjustTotals: adding then removing ballots gives byte-identical rows and counters', async () => {
    const manifest = manifestOf(world);
    const president = ballotStyleSpecFromManifest(manifest, 'pine').contests[0]!;
    const before = await totalsRows(pine.pool);
    const countersBefore = await countersOf(pine.pool);
    const extra = [new Voter(), new Voter(), new Voter()].map((v) => {
      v.newKey();
      return makeCast(world, v, {
        seq: 1,
        choices: { [president.contestId]: president.options[2]! },
      }).ballot;
    });
    await withTransaction(pine.pool, (c) =>
      adjustTotals(c, {
        electionId: ELECTION,
        countyId: 'pine',
        add: extra,
        remove: [],
        ballotCountDelta: 3,
        submissionCountDelta: 3,
        now: new Date(),
      }),
    );
    const stuffed = await totalsRows(pine.pool);
    assert.ok(stuffed.every((r) => r.ballot_count === 5));
    const counts = decrypted(stuffed);
    assert.equal(counts.get(`${president.contestId}/${president.options[1]}`), 2);
    assert.equal(counts.get(`${president.contestId}/${president.options[2]}`), 3);
    assert.deepEqual(await countersOf(pine.pool), { ballot_count: 5, submission_count: 6 });
    // The peer that did not take the extra ballots now holds other totals.
    const here = await computeReconcileSnapshot(pine.pool, 'pine', ELECTION, 'pine');
    const peer = await computeReconcileSnapshot(aurora.pool, 'aurora', ELECTION, 'pine');
    assert.notEqual(here.totalsHash, peer.totalsHash);

    await withTransaction(pine.pool, (c) =>
      adjustTotals(c, {
        electionId: ELECTION,
        countyId: 'pine',
        add: [],
        remove: extra,
        ballotCountDelta: -3,
        submissionCountDelta: -3,
        now: new Date(),
      }),
    );
    const after = await totalsRows(pine.pool);
    assert.deepEqual(
      after.map((r) => [r.contest_id, r.option_id, r.alpha, r.beta, r.ballot_count]),
      before.map((r) => [r.contest_id, r.option_id, r.alpha, r.beta, r.ballot_count]),
    );
    assert.deepEqual(await countersOf(pine.pool), countersBefore);
    const restored = await computeReconcileSnapshot(pine.pool, 'pine', ELECTION, 'pine');
    assert.equal(restored.totalsHash, peer.totalsHash);
  });

  it('adjustTotals: a negative count, an unknown row or mixed ballot styles are refused (rolled back)', async () => {
    const manifest = manifestOf(world);
    const president = ballotStyleSpecFromManifest(manifest, 'pine').contests[0]!;
    const before = await totalsRows(pine.pool);
    const countersBefore = await countersOf(pine.pool);
    const v = new Voter();
    v.newKey();
    const ballot = makeCast(world, v, {
      seq: 1,
      choices: { [president.contestId]: president.options[0]! },
    }).ballot;
    const base = {
      electionId: ELECTION,
      countyId: 'pine',
      add: [],
      remove: [],
      submissionCountDelta: 0,
      now: new Date(),
    };
    // Removing more ballots than the totals hold.
    await assert.rejects(
      withTransaction(pine.pool, (c) =>
        adjustTotals(c, { ...base, remove: [ballot], ballotCountDelta: -3 }),
      ),
      /below 0/,
    );
    // Counters below 0.
    await assert.rejects(
      withTransaction(pine.pool, (c) =>
        adjustTotals(c, { ...base, ballotCountDelta: 0, submissionCountDelta: -100 }),
      ),
      /below 0/,
    );
    // A county with no totals rows: nothing to remove from.
    await assert.rejects(
      withTransaction(pine.pool, (c) =>
        adjustTotals(c, { ...base, countyId: 'cedar', remove: [ballot], ballotCountDelta: -1 }),
      ),
      /no totals row/,
    );
    // Ballots of different (contest, option) sets.
    const cedarVoter = new Voter();
    cedarVoter.newKey();
    const cedarBallot = makeCast(world, cedarVoter, { seq: 1, countyId: 'cedar' }).ballot;
    await assert.rejects(
      withTransaction(pine.pool, (c) =>
        adjustTotals(c, { ...base, add: [ballot, cedarBallot], ballotCountDelta: 2 }),
      ),
      /different/,
    );
    assert.deepEqual(await totalsRows(pine.pool), before);
    assert.deepEqual(await countersOf(pine.pool), countersBefore);
  });
});
