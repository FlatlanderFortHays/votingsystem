// The retry/backoff schedule (DESIGN 10.4): a cast, a spoil or a setup call is re-sent unchanged
// after no answer, a timeout, a 5xx or a 429 (the intake is idempotent). Everything else is final.
import { envNow, envSleep, type VotingClientEnv } from './env.js';
import { AbortedError, TierCallError } from './errors.js';

export interface RetrySchedule {
  /** Wait before retry n (n >= 1): delaysMs[min(n - 1, length - 1)]. */
  delaysMs: readonly number[];
  /** Sends per tier including the first; null = until aborted. */
  maxAttempts: number | null;
  /** A 429's retry-after is honoured up to this; wait = max(delay, it). */
  maxRetryAfterMs: number;
  /** Per request. */
  timeoutMs: number;
}

export const BROWSER_RETRY: RetrySchedule = {
  delaysMs: [1000, 2000, 4000, 8000, 15000, 30000],
  maxAttempts: null,
  maxRetryAfterMs: 60000,
  timeoutMs: 15000,
};

export const SIMULATOR_RETRY: RetrySchedule = {
  delaysMs: [500, 1000, 2000, 4000, 8000],
  maxAttempts: 8,
  maxRetryAfterMs: 10000,
  timeoutMs: 15000,
};

export function retryDelayMs(
  s: RetrySchedule,
  retryNumber: number,
  retryAfterMs: number | null,
): number {
  const n = Math.max(1, Math.floor(retryNumber));
  const base =
    s.delaysMs.length === 0 ? 0 : (s.delaysMs[Math.min(n - 1, s.delaysMs.length - 1)] ?? 0);
  if (retryAfterMs === null || !(retryAfterMs > 0)) return base;
  return Math.max(base, Math.min(retryAfterMs, s.maxRetryAfterMs));
}

export type RetryResult<T> =
  | { ok: true; value: T; attempts: number }
  | { ok: false; final: 'refused' | 'gave_up'; error: TierCallError; attempts: number };

export interface RetryHooks {
  /** Before send n (1-based). */
  onAttempt?: (attempt: number) => void;
  /** After a retryable failure of send n; the next send starts at `nextAt` (epoch ms). */
  onRetry?: (attempt: number, error: TierCallError, nextAt: number) => void;
}

/**
 * Runs `send` until it succeeds, fails finally (a non-retryable TierCallError: 'refused'), or the
 * schedule's maxAttempts are used up ('gave_up'). Errors other than TierCallError (AbortedError
 * included) are rethrown.
 */
export async function withRetry<T>(
  env: VotingClientEnv,
  schedule: RetrySchedule,
  signal: AbortSignal | undefined,
  send: () => Promise<T>,
  hooks: RetryHooks = {},
): Promise<RetryResult<T>> {
  for (let attempt = 1; ; attempt++) {
    if (signal?.aborted === true) throw new AbortedError();
    hooks.onAttempt?.(attempt);
    try {
      return { ok: true, value: await send(), attempts: attempt };
    } catch (error) {
      if (!(error instanceof TierCallError)) throw error;
      if (!error.retryable) return { ok: false, final: 'refused', error, attempts: attempt };
      if (schedule.maxAttempts !== null && attempt >= schedule.maxAttempts) {
        return { ok: false, final: 'gave_up', error, attempts: attempt };
      }
      const delay = retryDelayMs(schedule, attempt, error.retryAfterMs);
      hooks.onRetry?.(attempt, error, envNow(env) + delay);
      await envSleep(env, delay, signal);
    }
  }
}

/** withRetry for a setup call: the value, or the final TierCallError thrown. */
export async function retrying<T>(
  env: VotingClientEnv,
  schedule: RetrySchedule,
  signal: AbortSignal | undefined,
  send: () => Promise<T>,
): Promise<T> {
  const r = await withRetry(env, schedule, signal, send);
  if (r.ok) return r.value;
  throw r.error;
}
