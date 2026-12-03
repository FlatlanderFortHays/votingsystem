// POST /alerts/mismatch (spec 4.7, deviation 4; THREAT_MODEL S34): only a provable mismatch is
// recorded: a confirmation validly signed (under the PINNED key) by another of the county's tiers
// that contradicts the ballot this tier holds for the claimed (alias, seq). Recorded once; every
// other report is evidence_invalid or not_verifiable; scope and the per-client limit.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { bytesToB64u, ed25519Keygen, randomBytes } from '@vs/crypto/ledger';
import {
  MismatchReportResponseSchema,
  SignedConfirmationSchema,
  type Confirmation,
  type SignedConfirmation,
} from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { identityFromSecretKey, type TierIdentity } from '../../src/index.js';
import { signConfirmation } from '../../src/voting/index.js';
import { identityOf } from '../lifecycle/helpers.js';
import {
  addRosterKey,
  applySim,
  ELECTION,
  expectError,
  expectOk,
  makeCast,
  newWorld,
  post,
  startVotingTier,
  Voter,
  type VotingTier,
} from './helpers.js';

const randomTc = (): string => bytesToB64u(randomBytes(32));

describe('POST /alerts/mismatch', { skip: underHarness() ? false : 'run through npm test' }, () => {
  const world = newWorld();
  let pine: VotingTier;
  const voter = new Voter();
  let held: SignedConfirmation;

  const report = (body: unknown, tier: VotingTier = pine) =>
    post(tier.app, '/alerts/mismatch', body);
  const claim = (
    over: Partial<{ alias: string; seq: number; tc: string; countyId: string }> = {},
  ) => ({
    electionId: ELECTION,
    countyId: 'pine',
    alias: voter.alias,
    seq: 1,
    tc: held.confirmation.tc,
    ...over,
  });
  const forged = (signer: TierIdentity, over: Partial<Confirmation> = {}): SignedConfirmation =>
    signConfirmation(signer, {
      ...held.confirmation,
      tier: signer.tierId,
      boardSeq: 7,
      tc: randomTc(),
      ...over,
    });

  before(async () => {
    world.sim.advanceTo('OPEN');
    pine = await startVotingTier(world, 'pine');
    await applySim(pine, world.sim);
    voter.newKey();
    await addRosterKey(pine, voter.rosterBody(ELECTION));
    held = SignedConfirmationSchema.parse(
      expectOk(await post(pine.app, '/ballots', makeCast(world, voter, { seq: 1 }))),
    );
  });
  after(async () => {
    await pine?.close();
  });

  it('records a provable mismatch once (a confirmation_mismatch alert on the board)', async () => {
    const aurora = identityOf(world.identities, 'aurora');
    const evidence = forged(aurora);
    const res = await report({ claim: claim(), reported: evidence });
    const body = MismatchReportResponseSchema.parse(expectOk(res));
    assert.equal(body.recorded, true);
    assert.equal(body.tier, 'pine');
    assert.ok(body.alertId !== null && body.boardSeq !== null);
    const entry = await pine.board.get(pine.pool, body.boardSeq!);
    assert.equal(entry?.entryType, 'alert');
    const alert = entry?.body as Record<string, unknown>;
    assert.equal(alert.kind, 'confirmation_mismatch');
    assert.equal(alert.peer, 'aurora');
    assert.equal(alert.observer, 'pine');
    assert.equal(alert.tcCast, held.confirmation.tc);
    assert.deepEqual(alert.confirmation, evidence);
    const again = MismatchReportResponseSchema.parse(
      expectOk(await report({ claim: claim(), reported: evidence })),
    );
    assert.deepEqual(again, { tier: 'pine', recorded: false, alertId: null, boardSeq: null });
  });

  it('a genuine confirmation of ANOTHER ballot proves nothing (409 not_verifiable, no alert)', async () => {
    // Signed confirmations are public (GET /ballots/:tc at any tier), so an honest tier's real
    // confirmation of another voter's ballot, or of another ballot number, must never be
    // accepted as evidence against that tier (THREAT_MODEL S34).
    const federal = identityOf(world.identities, 'federal');
    const other = new Voter();
    const head = await pine.board.head(pine.pool);
    for (const evidence of [
      forged(federal, { alias: other.alias }),
      forged(federal, { seq: 2 }),
      forged(federal, { tc: held.confirmation.tc, seq: 2 }),
      forged(federal, { electionId: 'another-election' }),
    ]) {
      expectError(await report({ claim: claim(), reported: evidence }), 409, 'not_verifiable');
    }
    assert.equal((await pine.board.head(pine.pool)).seq, head.seq, 'no alert was recorded');
  });

  it('evidence_invalid: a non-pinned key, this tier itself, an unknown tier, a tier of another county', async () => {
    const stranger = identityFromSecretKey('aurora', 'state', ed25519Keygen().secretKey);
    const pineSelf = identityOf(world.identities, 'pine');
    const nowhere = identityFromSecretKey('nowhere', 'state', ed25519Keygen().secretKey);
    const borealis = identityOf(world.identities, 'borealis');
    for (const evidence of [
      forged(stranger),
      forged(pineSelf),
      forged(nowhere),
      forged(borealis),
    ]) {
      expectError(await report({ claim: claim(), reported: evidence }), 400, 'evidence_invalid');
    }
    // A valid signature over other bytes than the confirmation shown.
    const tampered = forged(identityOf(world.identities, 'aurora'));
    tampered.confirmation.boardSeq += 1;
    expectError(await report({ claim: claim(), reported: tampered }), 400, 'evidence_invalid');
  });

  it('not_verifiable: nothing held, a claim tc pine does not hold, evidence that agrees', async () => {
    const aurora = identityOf(world.identities, 'aurora');
    const other = new Voter();
    expectError(
      await report({
        claim: claim({ alias: other.alias }),
        reported: forged(aurora, { alias: other.alias }),
      }),
      409,
      'not_verifiable',
    );
    expectError(
      await report({ claim: claim({ tc: randomTc() }), reported: forged(aurora) }),
      409,
      'not_verifiable',
    );
    const honest = forged(aurora, { tc: held.confirmation.tc });
    expectError(await report({ claim: claim(), reported: honest }), 409, 'not_verifiable');
  });

  it('a county out of scope -> 404; a bad body -> 400; the per-client limit (429 after 10)', async () => {
    const aurora = identityOf(world.identities, 'aurora');
    expectError(
      await report({
        claim: claim({ countyId: 'cedar' }),
        reported: forged(aurora, { countyId: 'cedar' }),
      }),
      404,
      'county_not_in_scope',
    );
    expectError(await report({ claim: claim() }), 400, 'bad_request');
    const limited = await startVotingTier(world, 'pine', {
      reset: false,
      env: { RATE_LIMIT_MULTIPLIER: '1' },
    });
    try {
      for (let i = 0; i < 10; i++) expectError(await report({}, limited), 400, 'bad_request');
      expectError(await report({}, limited), 429, 'rate_limited');
    } finally {
      await limited.close();
    }
  });
});
