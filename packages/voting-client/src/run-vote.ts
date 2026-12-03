// The whole voter flow as one composition, for the simulator and the e2e tests. It calls exactly
// the functions the website calls, in the same order: load and verify the ballot, make sure a
// ready voting key exists, encrypt, sign the cast challenge, cast to all three tiers.
import { checkVote, type CheckLine } from './check.js';
import { castToAllTiers, type CastOutcome } from './cast.js';
import { loadBallotContext, type BallotContext } from './context.js';
import { envRng, type TierRole, type VotingClientEnv } from './env.js';
import {
  buildCastRequest,
  castChallengeFor,
  prepareBallot,
  type AssertionSigner,
  type Choices,
} from './prepare.js';
import { retrying, type RetrySchedule } from './schedule.js';
import { ballotSync, BallotSyncError, completeBallots } from './sync.js';
import { createVotingKey, waitForVotingKeyReady, type CredentialCreator } from './voting-key.js';

export interface VoteDriver {
  /** A voter session at this county. */
  countyId: string;
  electionId: string;
  token: string;
  create: CredentialCreator;
  sign: AssertionSigner;
  rpId: string;
  /** Which active voting-key credential this driver holds, or null (then a new key is made). */
  heldKey(active: readonly string[]): string | null;
  /** Persist a new key BEFORE anything is cast (the simulator: sim-data). */
  onKeyCreated?(credentialId: string): Promise<void>;
  choose(ctx: BallotContext): Choices;
  schedule: RetrySchedule;
  keyReadyPollMs: number;
  keyReadyTimeoutMs: number | null;
  signal?: AbortSignal;
}

export type VoteRunResult =
  | {
      kind: 'cast';
      seq: number;
      tc: string;
      trackingCode: string;
      choices: Choices;
      outcome: CastOutcome;
    }
  | {
      kind: 'already_voted';
      last: { seq: number; tc: string };
      check: Record<TierRole, CheckLine>;
    };

/**
 * loadBallotContext; if the three tiers' newest ballots differ, completeBallots re-sends the
 * missing ones and the context is loaded again (two different ballots under one number: throws
 * BallotSyncError 'ballot_conflict'); if a ballot is already stored -> checkVote and return
 * already_voted; else
 * ensure a ready voting key (heldKey, or createVotingKey + waitForVotingKeyReady);
 * prepareBallot(nextSeq, choose()); sign(castChallengeFor); buildCastRequest; castToAllTiers.
 * Retryable errors of the setup calls are retried with driver.schedule.
 */
export async function runVote(env: VotingClientEnv, d: VoteDriver): Promise<VoteRunResult> {
  const signal = d.signal !== undefined ? { signal: d.signal } : {};
  const who = { countyId: d.countyId, electionId: d.electionId, token: d.token, ...signal };

  let ctx = await retrying(env, d.schedule, d.signal, () => loadBallotContext(env, who));
  // Never encrypt a ballot number some tier already used: first complete any ballot one tier
  // holds and another lacks (exactly what the ballot page does before 'Make your choice').
  const sync = ballotSync(ctx.tierNewest);
  if (sync.kind === 'conflict') {
    throw new BallotSyncError(
      'ballot_conflict',
      'two databases hold different ballots under the same ballot number',
    );
  }
  if (sync.kind === 'behind') {
    await completeBallots(env, {
      electionId: ctx.electionId,
      countyId: ctx.countyId,
      alias: ctx.alias,
      tiers: ctx.tiers,
      newest: ctx.tierNewest,
      schedule: d.schedule,
      ...signal,
    });
    ctx = await retrying(env, d.schedule, d.signal, () => loadBallotContext(env, who));
    if (ballotSync(ctx.tierNewest).kind !== 'in_sync') {
      throw new BallotSyncError('resend_failed', 'the databases still disagree after a re-send');
    }
  }
  if (ctx.lastBallot !== null) {
    const last = ctx.lastBallot;
    const check = await checkVote(env, { countyId: d.countyId, tc: last.tc, ...signal });
    return { kind: 'already_voted', last, check };
  }

  const active = ctx.votingKeys.map((k) => k.credentialId);
  let keyId = d.heldKey(active);
  let ready = keyId !== null && ctx.votingKeys.some((k) => k.credentialId === keyId && k.ready);
  if (keyId === null) {
    const created = await retrying(env, d.schedule, d.signal, () =>
      createVotingKey(env, { ...who, create: d.create }),
    );
    keyId = created.credentialId;
    ready = created.ready;
    await d.onKeyCreated?.(keyId);
  }
  if (!ready) {
    await waitForVotingKeyReady(env, {
      ...who,
      credentialId: keyId,
      pollMs: d.keyReadyPollMs,
      maxWaitMs: d.keyReadyTimeoutMs,
    });
  }

  const prepared = prepareBallot(ctx, {
    seq: ctx.nextSeq,
    choices: d.choose(ctx),
    rng: envRng(env),
  });
  const assertion = await d.sign({
    challenge: castChallengeFor(prepared),
    rpId: d.rpId,
    allowCredentialIds: [keyId],
  });
  const request = buildCastRequest(prepared, assertion);
  const outcome = await castToAllTiers(env, request, { schedule: d.schedule, ...signal });
  return {
    kind: 'cast',
    seq: prepared.seq,
    tc: prepared.tc,
    trackingCode: prepared.trackingCode,
    choices: prepared.choices,
    outcome,
  };
}
