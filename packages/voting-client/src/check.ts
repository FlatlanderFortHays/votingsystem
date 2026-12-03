// Check my vote (DESIGN 10.5): ask the county's three tiers what they hold for a tracking code.
// Works from a receipt, needs no login, and keeps working after close (the data is public).
import { B64U32_RE, BallotCheckSchema } from '@vs/shared';
import { verifyConfirmation } from './confirm.js';
import {
  throwIfAborted,
  tiersForCounty,
  TIER_ROLES,
  type TierRole,
  type VotingClientEnv,
} from './env.js';
import { AbortedError, TierCallError } from './errors.js';
import { DEFAULT_TIMEOUT_MS, tierRequest } from './http.js';

export type CheckState =
  'active' | 'superseded' | 'spoiled' | 'not_found' | 'invalid' | 'unreachable' | 'error';

export interface CheckLine {
  role: TierRole;
  tierId: string;
  state: CheckState;
  seq: number | null;
  boardSeq: number | null;
  problem: string | null; // a code or a short reason; never a tc or an alias
}

/**
 * GET /ballots/:tc at the county's three tiers in parallel (one try each, 15 s). 'invalid': the
 * answer fails BallotCheckSchema, names another tier/tc/county, or its confirmation fails
 * verifyConfirmation against that tier's PINNED key. 404 -> 'not_found'.
 */
export async function checkVote(
  env: VotingClientEnv,
  i: { countyId: string; tc: string; signal?: AbortSignal },
): Promise<Record<TierRole, CheckLine>> {
  throwIfAborted(i.signal);
  if (!B64U32_RE.test(i.tc)) throw new RangeError('tc must be a canonical base64url 32-byte value');
  const tiers = tiersForCounty(env.cfg, i.countyId);

  const one = async (role: TierRole): Promise<CheckLine> => {
    const tierId = tiers[role];
    const line = (
      state: CheckState,
      problem: string | null,
      seq: number | null = null,
      boardSeq: number | null = null,
    ): CheckLine => ({ role, tierId, state, seq, boardSeq, problem });
    try {
      const answer = await tierRequest(env, tierId, {
        method: 'GET',
        path: `/ballots/${encodeURIComponent(i.tc)}`,
        schema: BallotCheckSchema,
        timeoutMs: DEFAULT_TIMEOUT_MS,
        ...(i.signal !== undefined ? { signal: i.signal } : {}),
      });
      if (answer.tier !== tierId) return line('invalid', 'wrong_tier');
      if (answer.tc !== i.tc) return line('invalid', 'tc_mismatch');
      if (answer.countyId !== i.countyId) return line('invalid', 'wrong_county');
      if (answer.confirmation === null) {
        return line(answer.status, null, null, answer.boardSeq);
      }
      const c = answer.confirmation.confirmation;
      const check = verifyConfirmation(
        env.cfg,
        {
          tierId,
          electionId: answer.electionId,
          countyId: i.countyId,
          alias: c.alias,
          seq: c.seq,
          tc: i.tc,
        },
        answer.confirmation,
      );
      if (!check.ok) return line('invalid', check.reason);
      return line(answer.status, null, c.seq, answer.boardSeq);
    } catch (error) {
      if (error instanceof AbortedError) throw error;
      if (error instanceof TierCallError) {
        if (error.kind === 'bad_response') return line('invalid', 'bad_response');
        if (error.kind === 'network' || error.kind === 'timeout') {
          return line('unreachable', error.code);
        }
        if (error.status === 404) return line('not_found', error.code);
        return line('error', error.code);
      }
      return line('error', 'client_error');
    }
  };

  const [county, state, federal] = await Promise.all(TIER_ROLES.map(one));
  return { county: county!, state: state!, federal: federal! };
}
