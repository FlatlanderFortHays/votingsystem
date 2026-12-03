// After an audit (DESIGN 8.5) the audited ballot's tracking code is posted as spoiled to all three
// tiers, so a ballot whose randomness is known can never be cast (THREAT_MODEL S36). The request
// carries the ciphertexts and the voting passkey's signature over the spoil challenge, so only
// this voter can spoil this ballot (S38); never the revealed randomness (spec deviation 9).
import { b64uToBytes, computeSpoilChallenge } from '@vs/crypto';
import { SpoiledRequestSchema, SpoiledResponseSchema, type SpoiledRequest } from '@vs/shared';
import { throwIfAborted, tiersForCounty, type TierRole, type VotingClientEnv } from './env.js';
import { AbortedError } from './errors.js';
import { tierRequest } from './http.js';
import type { PreparedBallot, WebAuthnAssertion } from './prepare.js';
import { withRetry, type RetrySchedule } from './schedule.js';

/** The 32 bytes the voting passkey signs to spoil an audited ballot (domain 'vs/spoil/v1'). */
export function spoilChallengeFor(
  p: Pick<PreparedBallot, 'electionId' | 'alias' | 'tc'>,
): Uint8Array {
  return computeSpoilChallenge({
    electionId: p.electionId,
    alias: p.alias,
    tc: b64uToBytes(p.tc, 32),
  });
}

/** The spoil request (validated with SpoiledRequestSchema): never the ballot's secrets. */
export function buildSpoilRequest(
  p: Pick<PreparedBallot, 'electionId' | 'countyId' | 'alias' | 'ballot' | 'tc'>,
  a: WebAuthnAssertion,
): SpoiledRequest {
  const parsed = SpoiledRequestSchema.safeParse({
    electionId: p.electionId,
    countyId: p.countyId,
    alias: p.alias,
    ballot: p.ballot,
    tc: p.tc,
    webauthn: {
      credentialId: a.credentialId,
      authenticatorData: a.authenticatorData,
      clientDataJSON: a.clientDataJSON,
      signature: a.signature,
    },
  });
  if (!parsed.success) throw new Error('the spoil request is not valid');
  return parsed.data;
}

export type SpoilState = 'sending' | 'retrying' | 'spoiled' | 'refused' | 'gave_up';

export interface SpoilLine {
  role: TierRole;
  tierId: string;
  state: SpoilState;
  attempt: number;
  nextRetryAt: number | null;
  boardSeq: number | null;
  problem: { code: string; message: string } | null;
}

function copy(lines: Record<TierRole, SpoilLine>): Record<TierRole, SpoilLine> {
  const one = (l: SpoilLine): SpoilLine => ({
    ...l,
    problem: l.problem === null ? null : { ...l.problem },
  });
  return { county: one(lines.county), state: one(lines.state), federal: one(lines.federal) };
}

/** POST /ballots/spoiled (one buildSpoilRequest) to all three tiers in parallel, with the cast's retry rules. */
export async function postSpoiled(
  env: VotingClientEnv,
  p: SpoiledRequest,
  o: {
    schedule: RetrySchedule;
    signal?: AbortSignal;
    onUpdate?: (l: Readonly<Record<TierRole, SpoilLine>>) => void;
  },
): Promise<Record<TierRole, SpoilLine>> {
  throwIfAborted(o.signal);
  const tiers = tiersForCounty(env.cfg, p.countyId);
  const raw = JSON.stringify(p);
  const signal = o.signal !== undefined ? { signal: o.signal } : {};
  const blank = (role: TierRole): SpoilLine => ({
    role,
    tierId: tiers[role],
    state: 'sending',
    attempt: 0,
    nextRetryAt: null,
    boardSeq: null,
    problem: null,
  });
  const lines: Record<TierRole, SpoilLine> = {
    county: blank('county'),
    state: blank('state'),
    federal: blank('federal'),
  };
  const set = (role: TierRole, patch: Partial<SpoilLine>): void => {
    lines[role] = { ...lines[role], ...patch };
    o.onUpdate?.(copy(lines));
  };

  const runTier = async (role: TierRole): Promise<void> => {
    const tierId = tiers[role];
    try {
      const r = await withRetry(
        env,
        o.schedule,
        o.signal,
        () =>
          tierRequest(env, tierId, {
            method: 'POST',
            path: '/ballots/spoiled',
            rawBody: raw,
            schema: SpoiledResponseSchema,
            timeoutMs: o.schedule.timeoutMs,
            ...signal,
          }),
        {
          onAttempt: (attempt) => set(role, { state: 'sending', attempt, nextRetryAt: null }),
          onRetry: (_attempt, error, nextAt) =>
            set(role, {
              state: 'retrying',
              nextRetryAt: nextAt,
              problem: { code: error.code, message: error.message },
            }),
        },
      );
      if (r.ok) {
        if (r.value.tc !== p.tc || r.value.tier !== tierId) {
          set(role, {
            state: 'refused',
            problem: { code: 'bad_response', message: `tier ${tierId}: unexpected answer` },
            nextRetryAt: null,
          });
        } else {
          set(role, {
            state: 'spoiled',
            boardSeq: r.value.boardSeq,
            problem: null,
            nextRetryAt: null,
          });
        }
      } else {
        set(role, {
          state: r.final,
          problem: { code: r.error.code, message: r.error.message },
          nextRetryAt: null,
        });
      }
    } catch (error) {
      if (error instanceof AbortedError) throw error;
      set(role, {
        state: 'refused',
        problem: {
          code: 'client_error',
          message: error instanceof Error ? error.message : 'The request could not be sent.',
        },
        nextRetryAt: null,
      });
    }
  };

  await Promise.all([runTier('county'), runTier('state'), runTier('federal')]);
  return copy(lines);
}
