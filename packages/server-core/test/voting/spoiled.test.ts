// POST /ballots/spoiled (DESIGN 8.5; spec 4.7): an audited tc is stored once with its board entry
// and can never be cast; a cast tc can never be spoiled; only the voter whose ballot it is can
// spoil it (signed by the alias's active voting key, the ballot's proofs bound to the alias:
// THREAT_MODEL S38); the election and scope checks; the per-client limit; and the hosted visitor
// budget, which counts only stored rows.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { SpoiledResponseSchema, type CastRequestWire } from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { createVotingExtension } from '../../src/voting/index.js';
import { FederalSim, identityOf } from '../lifecycle/helpers.js';
import {
  addRosterKey,
  applySim,
  ELECTION,
  expectError,
  expectOk,
  makeCast,
  newWorld,
  post,
  signCast,
  signSpoil,
  startVotingTier,
  T0,
  Voter,
  type VotingTier,
  type World,
} from './helpers.js';

describe('POST /ballots/spoiled', { skip: underHarness() ? false : 'run through npm test' }, () => {
  const world = newWorld();
  let pine: VotingTier;
  const spoil = (body: unknown, tier: VotingTier = pine, headers: Record<string, string> = {}) =>
    post(tier.app, '/ballots/spoiled', body, headers);

  async function freshVoter(): Promise<Voter> {
    const voter = new Voter();
    voter.newKey();
    await addRosterKey(pine, voter.rosterBody(ELECTION));
    return voter;
  }

  /** A ballot encrypted for `voter` and never cast (what the audit spoils). */
  const audited = (voter: Voter, o: { electionId?: string; countyId?: string } = {}) =>
    makeCast(world, voter, { seq: 1, ...o });

  before(async () => {
    world.sim.advanceTo('OPEN');
    pine = await startVotingTier(world, 'pine');
    await applySim(pine, world.sim);
  });
  after(async () => {
    await pine?.close();
  });
  beforeEach(() => {
    world.clock.ms = T0;
  });

  it('stores the tc once with a ballot_spoiled entry; a repeat answers the stored row', async () => {
    const voter = await freshVoter();
    const ballot = audited(voter);
    const res = await spoil(signSpoil(voter, ballot));
    const body = SpoiledResponseSchema.parse(expectOk(res));
    assert.equal(body.tier, 'pine');
    assert.equal(body.tc, ballot.tc);
    assert.equal(body.spoiledAt, new Date(T0).toISOString());
    const entry = await pine.board.get(pine.pool, body.boardSeq);
    assert.equal(entry?.entryType, 'ballot_spoiled');
    // The board entry never carries the alias.
    assert.deepEqual(entry?.body, { electionId: ELECTION, countyId: 'pine', tc: ballot.tc });
    const head = await pine.board.head(pine.pool);
    world.clock.ms = T0 + 5000;
    const again = await spoil(signSpoil(voter, ballot));
    assert.equal(again.body, res.body);
    assert.equal((await pine.board.head(pine.pool)).seq, head.seq, 'no new board entry');
  });

  it('a spoiled tc cannot be cast; a cast tc cannot be spoiled (409 already_cast)', async () => {
    const voter = await freshVoter();
    const first = audited(voter);
    expectOk(await spoil(signSpoil(voter, first)));
    expectError(await post(pine.app, '/ballots', first), 409, 'spoiled');
    const req = makeCast(world, voter, { seq: 1 });
    expectOk(await post(pine.app, '/ballots', req));
    expectError(await spoil(signSpoil(voter, req)), 409, 'already_cast');
  });

  it('S38: nobody but the voter can spoil a ballot (an in-flight tc stays castable)', async () => {
    const victim = await freshVoter();
    const attacker = await freshVoter();
    // The victim's ballot, stored at another tier and so public there, not yet here.
    const inFlight = audited(victim);
    // The old unsigned body: refused.
    expectError(
      await spoil({ electionId: ELECTION, countyId: 'pine', tc: inFlight.tc }),
      400,
      'bad_request',
    );
    // The attacker's own alias and key over the victim's ballot: its proofs bind it to the
    // victim's alias, so they fail under the attacker's.
    expectError(
      await spoil(signSpoil(attacker, inFlight, { alias: attacker.alias })),
      400,
      'proof_invalid',
    );
    // The victim's alias with the attacker's key: not the victim's active key.
    expectError(await spoil(signSpoil(attacker, inFlight)), 403, 'credential_not_active');
    // A cast signature is no spoil signature (domain separation).
    const cast = signCast(victim, inFlight);
    const castSigned = { ...signSpoil(victim, inFlight), webauthn: cast.webauthn };
    expectError(await spoil(castSigned), 403, 'assertion_invalid');
    // A tc that is not the hash of the ballot.
    const other = audited(victim);
    expectError(await spoil({ ...signSpoil(victim, inFlight), tc: other.tc }), 400, 'tc_mismatch');
    // An alias not in the roster at all.
    const stranger = new Voter();
    stranger.newKey();
    expectError(await spoil(signSpoil(stranger, audited(stranger))), 403, 'not_in_roster');
    // Nothing was spoiled: the victim's ballot is still cast here.
    expectOk(await post(pine.app, '/ballots', inFlight));
  });

  it('refuses a bad body, an election not open here, outside the window, another county', async () => {
    const voter = await freshVoter();
    expectError(await spoil({ electionId: ELECTION, countyId: 'pine' }), 400, 'bad_request');
    const good = signSpoil(voter, audited(voter));
    expectError(await spoil({ ...good, tc: 'x' }), 400, 'bad_request');
    const forElection = (electionId: string): CastRequestWire => audited(voter, { electionId });
    expectError(
      await spoil(signSpoil(voter, forElection('nowhere-election'))),
      503,
      'election_not_open_yet',
    );
    expectError(
      await spoil(signSpoil(voter, audited(voter, { countyId: 'cedar' }))),
      404,
      'county_not_in_scope',
    );
    world.clock.ms = Date.parse('2026-12-08T00:00:00.000Z');
    expectError(await spoil(good), 409, 'outside_window');
    world.clock.ms = T0;
    const closed: World = {
      ...world,
      sim: new FederalSim(world.cfg, identityOf(world.identities, 'federal'), 'spoil-closed'),
    };
    closed.sim.advanceTo('CLOSED');
    await applySim(pine, closed.sim);
    expectError(await spoil(signSpoil(voter, forElection('spoil-closed'))), 409, 'election_closed');
  });

  it('the per-client limit counts every request (429 after 20)', async () => {
    const limited = await startVotingTier(world, 'pine', {
      reset: false,
      env: { RATE_LIMIT_MULTIPLIER: '1' },
    });
    try {
      for (let i = 0; i < 20; i++) expectError(await spoil({}, limited), 400, 'bad_request');
      expectError(await spoil({}, limited), 429, 'rate_limited');
    } finally {
      await limited.close();
    }
  });

  it('hosted: the visitors share one budget of stored spoils per county; repeats spend nothing', async () => {
    // Production web mode, with the dev origin so the virtual passkey's assertions verify; a
    // budget of 3 stored rows (VISITOR_TOTAL_LIMITS.spoiled is 200 per 10 minutes).
    const prodWorld: World = {
      ...world,
      cfg: { ...world.cfg, web: { ...world.cfg.web, production: world.cfg.web.dev } },
    };
    const hosted = await startVotingTier(prodWorld, 'pine', {
      reset: false,
      env: { RATE_LIMIT_MULTIPLIER: '1', VS_WEB_MODE: 'production' },
      extensions: (ctx) => [
        createVotingExtension(ctx, {
          rosterReceiver: false,
          visitorLimits: { spoiled: { max: 3, windowMs: 600_000 } },
        }),
      ],
    });
    try {
      const visitor = (i: number) => ({ 'cf-connecting-ip': `2001:db8:${i.toString(16)}::1` });
      const voter = await freshVoter();
      const first = signSpoil(voter, audited(voter));
      expectOk(await spoil(first, hosted, visitor(0)));
      // A repeat spends nothing.
      for (let i = 1; i <= 3; i++) expectOk(await spoil(first, hosted, visitor(i)));
      for (let i = 0; i < 2; i++) {
        expectOk(await spoil(signSpoil(voter, audited(voter)), hosted, visitor(100 + i)));
      }
      const blocked = signSpoil(voter, audited(voter));
      expectError(await spoil(blocked, hosted, visitor(500)), 429, 'rate_limited');
      // A local caller (the simulator: no cf-connecting-ip, loopback socket) is not in that bucket.
      expectOk(await spoil(blocked, hosted));
    } finally {
      await hosted.close();
    }
  });
});
