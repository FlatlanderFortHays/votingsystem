// Concurrency (spec 4.3, 4.5): parallel casts never deadlock and keep the board a valid chain; the
// alias and tc locks decide races between two ballots of one (alias, seq) and between a cast and a
// spoil of one tc; and a cast racing an applied CLOSED is either stored before it or refused after
// it (the serialisation rule: the board append queues on board_head, then the state is re-read).
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { underHarness } from '@vs/test-harness/env';
import { FederalSim, identityOf } from '../lifecycle/helpers.js';
import {
  addRosterKey,
  applySim,
  ELECTION,
  makeCast,
  newWorld,
  post,
  signSpoil,
  startVotingTier,
  Voter,
  type VotingTier,
  type World,
} from './helpers.js';

describe('voting concurrency', { skip: underHarness() ? false : 'run through npm test' }, () => {
  const world = newWorld();
  let pine: VotingTier;

  async function freshVoter(w: World = world): Promise<Voter> {
    const voter = new Voter();
    voter.newKey();
    await addRosterKey(pine, voter.rosterBody(w.sim.electionId));
    return voter;
  }

  before(async () => {
    world.sim.advanceTo('OPEN');
    pine = await startVotingTier(world, 'pine');
    await applySim(pine, world.sim);
  });
  after(async () => {
    await pine?.close();
  });

  it('20 parallel casts for 20 aliases: all stored, no deadlock, the board verifies', async () => {
    const voters = await Promise.all(Array.from({ length: 20 }, () => freshVoter()));
    const requests = voters.map((v) => makeCast(world, v, { seq: 1 }));
    const answers = await Promise.all(requests.map((r) => post(pine.app, '/ballots', r)));
    for (const res of answers) assert.equal(res.statusCode, 200, res.body);
    const { rows } = await pine.pool.query(
      'SELECT ballot_count, submission_count FROM counters WHERE election_id = $1',
      [ELECTION],
    );
    assert.deepEqual(rows[0], { ballot_count: 20, submission_count: 20 });
    const chain = await pine.board.verifyChain(pine.pool);
    assert.equal(chain.ok, true);
  });

  it('two ballots for one (alias, seq) in parallel: one stored, one 409 equivocation', async () => {
    for (let i = 0; i < 3; i++) {
      const voter = await freshVoter();
      const [x, y] = [makeCast(world, voter, { seq: 1 }), makeCast(world, voter, { seq: 1 })];
      const answers = await Promise.all([x, y].map((r) => post(pine.app, '/ballots', r)));
      const codes = answers.map((r) => r.statusCode).sort();
      assert.deepEqual(codes, [200, 409]);
      const refused = answers.find((r) => r.statusCode === 409);
      assert.equal((refused?.json() as { error: string }).error, 'equivocation');
    }
  });

  it('a cast and a spoil of one tc in parallel: exactly one wins', async () => {
    for (let i = 0; i < 4; i++) {
      const voter = await freshVoter();
      const req = makeCast(world, voter, { seq: 1 });
      const [castRes, spoilRes] = await Promise.all([
        post(pine.app, '/ballots', req),
        post(pine.app, '/ballots/spoiled', signSpoil(voter, req)),
      ]);
      if (castRes.statusCode === 200) {
        assert.equal(spoilRes.statusCode, 409, spoilRes.body);
        assert.equal((spoilRes.json() as { error: string }).error, 'already_cast');
      } else {
        assert.equal(spoilRes.statusCode, 200, spoilRes.body);
        assert.equal(castRes.statusCode, 409, castRes.body);
        assert.equal((castRes.json() as { error: string }).error, 'spoiled');
      }
    }
  });

  it('a cast racing an applied CLOSED is stored before it or refused after it', async () => {
    const outcomes: string[] = [];
    for (let i = 0; i < 4; i++) {
      const w: World = {
        ...world,
        sim: new FederalSim(world.cfg, identityOf(world.identities, 'federal'), `vote-race-${i}`),
      };
      w.sim.advanceTo('OPEN');
      await applySim(pine, w.sim);
      const voter = await freshVoter(w);
      const req = makeCast(w, voter, { seq: 1 });
      w.sim.step(); // CLOSED
      const [castRes] = await Promise.all([
        post(pine.app, '/ballots', req),
        new Promise((r) => setTimeout(r, i * 3)).then(() => applySim(pine, w.sim)),
      ]);
      const closedSeq = await pine.pool.query<{ seq: string }>(
        `SELECT seq FROM board_entries WHERE entry_type = 'state_change'
            AND body->>'electionId' = $1 AND body->>'to' = 'CLOSED'`,
        [w.sim.electionId],
      );
      const closedAt = Number(closedSeq.rows[0]?.seq);
      const stored = await pine.pool.query<{ board_seq: string }>(
        'SELECT board_seq FROM ballots WHERE election_id = $1',
        [w.sim.electionId],
      );
      if (castRes.statusCode === 200) {
        assert.equal(stored.rows.length, 1);
        assert.ok(Number(stored.rows[0]?.board_seq) < closedAt, 'stored before CLOSED was applied');
        outcomes.push('stored');
      } else {
        assert.equal(castRes.statusCode, 409, castRes.body);
        assert.equal((castRes.json() as { error: string }).error, 'election_closed');
        assert.equal(stored.rows.length, 0);
        outcomes.push('refused');
      }
    }
    const chain = await pine.board.verifyChain(pine.pool);
    assert.equal(chain.ok, true, outcomes.join(','));
  });
});
