// Casting (DESIGN 10.4): the identical request goes to the county, its state and federal in
// parallel; each answer is checked against that tier's PINNED key and the tracking code computed
// in this page. No answer, a timeout, a 5xx or a 429 is retried with the same bytes (the intake is
// idempotent); a wrong confirmation is reported to the tiers that confirmed.
import type { CastRequestWire, SignedConfirmation } from '@vs/shared';
import { parseSignedConfirmation, verifyConfirmation, type ConfirmFailure } from './confirm.js';
import {
  throwIfAborted,
  tiersForCounty,
  TIER_ROLES,
  type TierRole,
  type VotingClientEnv,
} from './env.js';
import { AbortedError } from './errors.js';
import { ANY_JSON, tierRequest } from './http.js';
import { sendMismatchReport, type MismatchReport } from './mismatch.js';
import { withRetry, type RetrySchedule } from './schedule.js';

export type LineState =
  'waiting' | 'sending' | 'retrying' | 'confirmed' | 'mismatch' | 'refused' | 'gave_up';

export const FINAL_LINE_STATES: readonly LineState[] = [
  'confirmed',
  'mismatch',
  'refused',
  'gave_up',
];

export interface TierLine {
  role: TierRole;
  tierId: string;
  state: LineState;
  attempt: number; // sends so far
  nextRetryAt: number | null; // epoch ms while retrying
  boardSeq: number | null; // confirmed
  /** confirmed: the confirmation; mismatch: the parsed evidence, if the answer had that shape. */
  signed: SignedConfirmation | null;
  /** refused / mismatch reason / the last retry's cause. */
  problem: { code: string; message: string } | null;
}

export interface CastOutcome {
  lines: Record<TierRole, TierLine>;
  allConfirmed: boolean;
  reports: MismatchReport[];
}

export const CONFIRM_FAILURE_TEXT: Readonly<Record<ConfirmFailure, string>> = {
  malformed: 'The answer is not a signed confirmation.',
  bad_signature: "The confirmation's signature does not verify with this tier's pinned key.",
  wrong_tier: 'The confirmation names another tier.',
  tc_mismatch: 'The confirmation names a different tracking code than the ballot this page cast.',
  field_mismatch: 'The confirmation names a different election, county, alias or ballot number.',
};

function copyLine(l: TierLine): TierLine {
  return { ...l, problem: l.problem === null ? null : { ...l.problem } };
}

export function copyLines(lines: Readonly<Record<TierRole, TierLine>>): Record<TierRole, TierLine> {
  return {
    county: copyLine(lines.county),
    state: copyLine(lines.state),
    federal: copyLine(lines.federal),
  };
}

export function isFinalLine(l: TierLine): boolean {
  return FINAL_LINE_STATES.includes(l.state);
}

/**
 * Sends `request` (one JSON.stringify, identical bytes to every tier and on every retry) to the
 * county's three tiers in parallel. Resolves when every line is final and every mismatch report
 * finished. Abort while anything is in flight -> rejects with AbortedError.
 */
export async function castToAllTiers(
  env: VotingClientEnv,
  request: CastRequestWire,
  o: {
    schedule: RetrySchedule;
    signal?: AbortSignal;
    onUpdate?: (lines: Readonly<Record<TierRole, TierLine>>) => void;
    onReport?: (r: MismatchReport) => void;
  },
): Promise<CastOutcome> {
  throwIfAborted(o.signal);
  const tiers = tiersForCounty(env.cfg, request.countyId);
  const raw = JSON.stringify(request);
  const signal = o.signal !== undefined ? { signal: o.signal } : {};
  const blank = (role: TierRole): TierLine => ({
    role,
    tierId: tiers[role],
    state: 'waiting',
    attempt: 0,
    nextRetryAt: null,
    boardSeq: null,
    signed: null,
    problem: null,
  });
  const lines: Record<TierRole, TierLine> = {
    county: blank('county'),
    state: blank('state'),
    federal: blank('federal'),
  };
  const set = (role: TierRole, patch: Partial<TierLine>): void => {
    lines[role] = { ...lines[role], ...patch };
    o.onUpdate?.(copyLines(lines));
  };

  const runTier = async (role: TierRole): Promise<TierLine> => {
    const tierId = tiers[role];
    try {
      const r = await withRetry(
        env,
        o.schedule,
        o.signal,
        () =>
          tierRequest(env, tierId, {
            method: 'POST',
            path: '/ballots',
            rawBody: raw,
            schema: ANY_JSON,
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
        const check = verifyConfirmation(
          env.cfg,
          {
            tierId,
            electionId: request.electionId,
            countyId: request.countyId,
            alias: request.alias,
            seq: request.seq,
            tc: request.tc,
          },
          r.value,
        );
        if (check.ok) {
          set(role, {
            state: 'confirmed',
            boardSeq: check.confirmation.boardSeq,
            signed: check.signed,
            problem: null,
            nextRetryAt: null,
          });
        } else {
          set(role, {
            state: 'mismatch',
            signed: parseSignedConfirmation(r.value),
            problem: { code: check.reason, message: CONFIRM_FAILURE_TEXT[check.reason] },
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
      // Not a tier answer at all (e.g. this build cannot reach the tier): final.
      set(role, {
        state: 'refused',
        problem: {
          code: 'client_error',
          message: error instanceof Error ? error.message : 'The request could not be sent.',
        },
        nextRetryAt: null,
      });
    }
    return lines[role];
  };

  const finals = {
    county: runTier('county'),
    state: runTier('state'),
    federal: runTier('federal'),
  } satisfies Record<TierRole, Promise<TierLine>>;

  const reports: MismatchReport[] = [];
  const addReport = (r: MismatchReport): void => {
    reports.push(r);
    o.onReport?.(r);
  };
  const claim = {
    electionId: request.electionId,
    countyId: request.countyId,
    alias: request.alias,
    seq: request.seq,
    tc: request.tc,
  };

  const reportTasks = TIER_ROLES.map(async (accused) => {
    const line = await finals[accused];
    if (line.state !== 'mismatch') return;
    const others = TIER_ROLES.filter((r) => r !== accused);
    const evidence = line.signed;
    if (evidence === null) {
      for (const to of others) addReport({ accused, to, outcome: 'no_evidence', code: null });
      return;
    }
    await Promise.all(
      others.map(async (to) => {
        const other = await finals[to];
        if (other.state !== 'confirmed') return; // only a tier that confirmed can judge it
        addReport(
          await sendMismatchReport(env, {
            accused,
            to,
            toTierId: tiers[to],
            claim,
            reported: evidence,
            timeoutMs: o.schedule.timeoutMs,
            ...signal,
          }),
        );
      }),
    );
  });

  // An abort while a line or a report is still in flight rejects above (AbortedError). Once every
  // line is final the outcome is returned even if the signal fired meanwhile: a ballot confirmed
  // at all three tiers must never be reported as "aborted" (the caller would lose it).
  await Promise.all([finals.county, finals.state, finals.federal, ...reportTasks]);
  const final = copyLines(lines);
  const allConfirmed = TIER_ROLES.every(
    (role) =>
      final[role].state === 'confirmed' && final[role].signed?.confirmation.tc === request.tc,
  );
  return { lines: final, allConfirmed, reports };
}
