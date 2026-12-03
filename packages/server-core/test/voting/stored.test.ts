// A stored ballot edited by a superuser (THREAT_MODEL S03): the tc COLUMN stays, the stored
// request's ciphertexts change. Check my vote refuses to vouch for it, a re-vote refuses to
// subtract it from the sealed totals, and the reconciler's own-row sweep finds it; each records
// one stored_ballot_invalid alert naming the tc.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { superuserUrlFor, testDb, underHarness } from '@vs/test-harness/env';
import { Reconciler } from '../../src/index.js';
import { sweepStoredBallots } from '../../src/voting/stored.js';
import {
  addRosterKey,
  applySim,
  ELECTION,
  expectError,
  expectOk,
  get,
  makeCast,
  newWorld,
  post,
  startVotingTier,
  Voter,
  type VotingTier,
} from './helpers.js';

describe(
  'stored ballot integrity (S03)',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    const world = newWorld();
    let pine: VotingTier;

    const asSuperuser = async (sql: string, params: unknown[]): Promise<void> => {
      const c = new pg.Client({ connectionString: superuserUrlFor(testDb('county').database) });
      await c.connect();
      try {
        await c.query('SET session_replication_role = replica'); // triggers off: the insider edit
        await c.query(sql, params);
      } finally {
        await c.end();
      }
    };

    const alertsFor = async (tc: string): Promise<number> => {
      const { rows } = await pine.pool.query(
        "SELECT 1 FROM alerts WHERE kind = 'stored_ballot_invalid' AND body->>'tc' = $1",
        [tc],
      );
      return rows.length;
    };

    const totals = async (): Promise<string> => {
      const { rows } = await pine.pool.query<{ t: string }>(
        `SELECT coalesce(string_agg(t::text, '|' ORDER BY t::text), '') AS t FROM totals t`,
      );
      return rows[0]?.t ?? '';
    };

    before(async () => {
      world.sim.advanceTo('OPEN');
      pine = await startVotingTier(world, 'pine');
      await applySim(pine, world.sim);
    });
    after(async () => {
      await pine?.close();
    });

    it('Check my vote, a re-vote and the reconciler sweep all catch an edited ballot', async () => {
      const voter = new Voter();
      voter.newKey();
      await addRosterKey(pine, voter.rosterBody(ELECTION));
      const first = makeCast(world, voter, { seq: 1 });
      expectOk(await post(pine.app, '/ballots', first));
      // An honest row verifies.
      const clean = await sweepStoredBallots(pine.pool, 0, 100);
      assert.deepEqual(clean.bad, []);
      expectOk(await get(pine.app, `/ballots/${first.tc}`));

      // The insider swaps one selection's ciphertext for another's; the tc column is untouched.
      const other = makeCast(world, voter, { seq: 1 }).ballot.contests[0]!.selections[0]!;
      await asSuperuser(
        `UPDATE ballots SET request = jsonb_set(jsonb_set(request,
            '{ballot,contests,0,selections,0,alpha}', to_jsonb($2::text)),
            '{ballot,contests,0,selections,0,beta}', to_jsonb($3::text))
          WHERE alias = $1 AND seq = 1`,
        [voter.alias, other.alpha, other.beta],
      );
      const before = await totals();

      expectError(await get(pine.app, `/ballots/${first.tc}`), 409, 'stored_ballot_invalid');
      assert.equal(await alertsFor(first.tc), 1);

      const revote = makeCast(world, voter, { seq: 2 });
      expectError(await post(pine.app, '/ballots', revote), 409, 'stored_ballot_invalid');
      assert.equal(await totals(), before, 'the edited ballot was not subtracted');
      const { rows } = await pine.pool.query('SELECT 1 FROM ballots WHERE alias = $1', [
        voter.alias,
      ]);
      assert.equal(rows.length, 1, 'the re-vote was not stored');
      assert.equal(await alertsFor(first.tc), 1, 'recorded once');

      const swept = await sweepStoredBallots(pine.pool, 0, 100);
      assert.deepEqual(
        swept.bad.map((r) => [r.alias, r.seq]),
        [[voter.alias, 1]],
      );
      assert.equal(swept.next, 0, 'fewer rows than the limit: the sweep wraps around');

      // The reconciler's sweep records it (here already recorded: no second alert) ...
      const reconciler = new Reconciler({
        tierId: 'pine',
        jurisdictions: world.cfg,
        pool: pine.pool,
        board: pine.board,
        peerBaseUrl: () => 'http://127.0.0.1:9',
        fetch: () => Promise.reject(new Error('no peers in this test')),
        now: world.clock.now,
      });
      await reconciler.runOnce();
      assert.equal(await alertsFor(first.tc), 1);
      // ... and a second edited row it has not seen yet is recorded by the sweep itself.
      const v2 = new Voter();
      v2.newKey();
      await addRosterKey(pine, v2.rosterBody(ELECTION));
      const b2 = makeCast(world, v2, { seq: 1 });
      expectOk(await post(pine.app, '/ballots', b2));
      await asSuperuser(
        `UPDATE ballots SET request = jsonb_set(request, '{seq}', '7') WHERE alias = $1`,
        [v2.alias],
      );
      const report = await reconciler.runOnce();
      assert.deepEqual(
        report.alertsCreated
          .filter((a) => a.kind === 'stored_ballot_invalid')
          .map((a) => ('tc' in a ? a.tc : null)),
        [b2.tc],
      );
      assert.equal(await alertsFor(b2.tc), 1);
    });
  },
);
