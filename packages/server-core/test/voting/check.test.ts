// GET /ballots/:tc (DESIGN 10.5; spec 4.7): Check my vote. Active, then superseded after a re-vote
// (with the same signed confirmation the cast answered, byte for byte), spoiled, not found, a bad
// tc, still answering after close, and the per-client limit.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { bytesToB64u, randomBytes, verifyConfirmationSignature } from '@vs/crypto/ledger';
import { BallotCheckSchema } from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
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
  signSpoil,
  startVotingTier,
  Voter,
  type VotingTier,
} from './helpers.js';

describe('GET /ballots/:tc', { skip: underHarness() ? false : 'run through npm test' }, () => {
  const world = newWorld();
  let pine: VotingTier;
  const voter = new Voter();

  before(async () => {
    world.sim.advanceTo('OPEN');
    pine = await startVotingTier(world, 'pine');
    await applySim(pine, world.sim);
    voter.newKey();
    await addRosterKey(pine, voter.rosterBody(ELECTION));
  });
  after(async () => {
    await pine?.close();
  });

  it('active, then superseded; the confirmation is the one the cast answered', async () => {
    const first = makeCast(world, voter, { seq: 1 });
    const castRes = await post(pine.app, '/ballots', first);
    const signed = expectOk(castRes);
    let check = BallotCheckSchema.parse(expectOk(await get(pine.app, `/ballots/${first.tc}`)));
    assert.equal(check.status, 'active');
    assert.equal(check.tier, 'pine');
    assert.deepEqual(check.confirmation, signed);
    assert.equal(JSON.stringify(check.confirmation), castRes.body);
    assert.ok(
      verifyConfirmationSignature(
        check.confirmation!.confirmation,
        check.confirmation!.signature,
        pine.ctx.identity.publicKeyB64u,
      ),
    );
    const second = makeCast(world, voter, { seq: 2 });
    expectOk(await post(pine.app, '/ballots', second));
    check = BallotCheckSchema.parse(expectOk(await get(pine.app, `/ballots/${first.tc}`)));
    assert.equal(check.status, 'superseded');
    check = BallotCheckSchema.parse(expectOk(await get(pine.app, `/ballots/${second.tc}`)));
    assert.equal(check.status, 'active');
    assert.equal(check.confirmation?.confirmation.seq, 2);
  });

  it('spoiled -> status spoiled, no confirmation; unknown -> 404; a bad tc -> 400', async () => {
    const audited = makeCast(world, voter, { seq: 3 });
    const code = audited.tc;
    const spoiled = expectOk(
      await post(pine.app, '/ballots/spoiled', signSpoil(voter, audited)),
    ) as { boardSeq: number };
    const check = BallotCheckSchema.parse(expectOk(await get(pine.app, `/ballots/${code}`)));
    assert.equal(check.status, 'spoiled');
    assert.equal(check.confirmation, null);
    assert.equal(check.boardSeq, spoiled.boardSeq);
    expectError(await get(pine.app, `/ballots/${bytesToB64u(randomBytes(32))}`), 404, 'not_found');
    expectError(await get(pine.app, '/ballots/not-a-tc'), 400, 'bad_request');
  });

  it('keeps answering after close (the data is public on the boards)', async () => {
    const third = makeCast(world, voter, { seq: 3 });
    expectOk(await post(pine.app, '/ballots', third));
    world.sim.step(); // CLOSED
    await applySim(pine, world.sim);
    expectError(
      await post(pine.app, '/ballots', makeCast(world, voter, { seq: 4 })),
      409,
      'election_closed',
    );
    const check = BallotCheckSchema.parse(expectOk(await get(pine.app, `/ballots/${third.tc}`)));
    assert.equal(check.status, 'active');
  });

  it('the per-client limit: 120 per minute', async () => {
    const limited = await startVotingTier(world, 'pine', {
      reset: false,
      env: { RATE_LIMIT_MULTIPLIER: '1' },
    });
    try {
      const url = `/ballots/${bytesToB64u(randomBytes(32))}`;
      for (let i = 0; i < 120; i++) expectError(await get(limited.app, url), 404, 'not_found');
      expectError(await get(limited.app, url), 429, 'rate_limited');
    } finally {
      await limited.close();
    }
  });
});
