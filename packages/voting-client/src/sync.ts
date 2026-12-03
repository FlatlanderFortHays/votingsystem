// Before a new ballot is encrypted, the ballot number must be right at ALL THREE tiers, not only
// at the county (DESIGN 10.3 step 6, 10.4). A cast the county missed (it was down while the page
// retried, then the tab was closed) is still stored at the state and federal: a fresh ballot with
// that number would be an equivocation there. A cast only the county stored would make the next
// number out of order at the others. So the page reads every tier's newest (seq, tc) for the alias
// (GET /ballots?election=&county=&alias=), and when one tier is behind it fetches the stored cast
// request word for word from a tier that holds it and re-sends it, unchanged, to all three with
// castToAllTiers (tiers that hold it answer with their stored confirmation; the lagging tier runs
// its full intake on the voter's own signature, so nothing is trusted that was not signed).
import { bytesToB64u, computeTrackingCode } from '@vs/crypto';
import { AliasBallotsSchema, type AliasBallots, type CastRequestWire } from '@vs/shared';
import { castToAllTiers, type CastOutcome, type TierLine } from './cast.js';
import { throwIfAborted, TIER_ROLES, type TierRole, type VotingClientEnv } from './env.js';
import { TierCallError } from './errors.js';
import { tierRequest } from './http.js';
import type { RetrySchedule } from './schedule.js';

export type TierNewest = Record<TierRole, { seq: number; tc: string } | null>;

export type BallotSync =
  /** Every tier holds the same newest ballot (or none). */
  | { kind: 'in_sync'; newest: { seq: number; tc: string } | null }
  /** Some tier is behind the newest ballot `seq`: completeBallots re-sends the missing ones. */
  | { kind: 'behind'; seq: number; lagging: TierRole[] }
  /** Two tiers hold different ballots under one number: nothing here can repair that. */
  | { kind: 'conflict'; seq: number };

/** Why a ballot could not be completed at every tier (codes only, never a tc or an alias). */
export class BallotSyncError extends Error {
  readonly code: 'ballot_conflict' | 'ballot_not_found' | 'ballot_invalid' | 'resend_failed';
  constructor(code: BallotSyncError['code'], message: string) {
    super(message);
    this.name = 'BallotSyncError';
    this.code = code;
  }
}

/** GET /ballots?election=&county=&alias=[&seq=] at one tier, checked against what was asked. */
export async function fetchAliasBallots(
  env: VotingClientEnv,
  tierId: string,
  i: { electionId: string; countyId: string; alias: string; seq?: number; signal?: AbortSignal },
): Promise<AliasBallots> {
  const query = new URLSearchParams({
    election: i.electionId,
    county: i.countyId,
    alias: i.alias,
  });
  if (i.seq !== undefined) query.set('seq', String(i.seq));
  const answer = await tierRequest(env, tierId, {
    method: 'GET',
    path: `/ballots?${query.toString()}`,
    schema: AliasBallotsSchema,
    ...(i.signal !== undefined ? { signal: i.signal } : {}),
  });
  if (
    answer.tier !== tierId ||
    answer.electionId !== i.electionId ||
    answer.countyId !== i.countyId ||
    answer.alias !== i.alias ||
    (i.seq !== undefined && answer.ballot !== null && answer.ballot.seq !== i.seq)
  ) {
    throw new TierCallError(tierId, 'bad_response', 200, 'bad_response');
  }
  return answer;
}

/** Where the three tiers stand for one alias. */
export function ballotSync(newest: TierNewest): BallotSync {
  let top = 0;
  for (const role of TIER_ROLES) top = Math.max(top, newest[role]?.seq ?? 0);
  if (top === 0) return { kind: 'in_sync', newest: null };
  const atTop = TIER_ROLES.map((r) => newest[r]).filter((n) => n !== null && n.seq === top);
  if (new Set(atTop.map((n) => n!.tc)).size > 1) return { kind: 'conflict', seq: top };
  const lagging = TIER_ROLES.filter((r) => (newest[r]?.seq ?? 0) < top);
  if (lagging.length === 0) return { kind: 'in_sync', newest: { seq: top, tc: atTop[0]!.tc } };
  return { kind: 'behind', seq: top, lagging };
}

/**
 * Every ballot number some tier holds and another lacks is fetched word for word from a tier
 * that holds it (its tc recomputed here) and re-sent with castToAllTiers, lowest number first.
 * Resolves with each re-send's outcome once every one confirmed at all three tiers; throws a
 * BallotSyncError when a ballot cannot be fetched, does not hash to its tc, or a re-send did not
 * end confirmed everywhere (each re-send's lines are reported through onCast as they change).
 */
export async function completeBallots(
  env: VotingClientEnv,
  i: {
    electionId: string;
    countyId: string;
    alias: string;
    tiers: Record<TierRole, string>;
    newest: TierNewest;
    schedule: RetrySchedule;
    signal?: AbortSignal;
    onCast?: (seq: number, lines: Readonly<Record<TierRole, TierLine>>) => void;
  },
): Promise<CastOutcome[]> {
  const state = ballotSync(i.newest);
  if (state.kind === 'in_sync') return [];
  if (state.kind === 'conflict') {
    throw new BallotSyncError(
      'ballot_conflict',
      'two databases hold different ballots under the same ballot number',
    );
  }
  const signal = i.signal !== undefined ? { signal: i.signal } : {};
  const from = Math.min(...TIER_ROLES.map((r) => i.newest[r]?.seq ?? 0)) + 1;
  const outcomes: CastOutcome[] = [];
  for (let seq = from; seq <= state.seq; seq++) {
    throwIfAborted(i.signal);
    const source = TIER_ROLES.find((r) => (i.newest[r]?.seq ?? 0) >= seq);
    if (source === undefined) throw new BallotSyncError('ballot_not_found', 'no tier holds it');
    const answer = await fetchAliasBallots(env, i.tiers[source], {
      electionId: i.electionId,
      countyId: i.countyId,
      alias: i.alias,
      seq,
      ...signal,
    });
    const request: CastRequestWire | undefined = answer.ballot?.request;
    if (request === undefined) {
      throw new BallotSyncError(
        'ballot_not_found',
        `the ${source} database lists no ballot #${seq}`,
      );
    }
    if (bytesToB64u(computeTrackingCode(request.ballot)) !== request.tc) {
      throw new BallotSyncError('ballot_invalid', `the ${source} database's copy is not valid`);
    }
    const outcome = await castToAllTiers(env, request, {
      schedule: i.schedule,
      ...signal,
      onUpdate: (lines) => i.onCast?.(seq, lines),
    });
    outcomes.push(outcome);
    if (!outcome.allConfirmed) {
      throw new BallotSyncError(
        'resend_failed',
        `ballot #${seq} could not be confirmed at all three databases`,
      );
    }
  }
  return outcomes;
}
