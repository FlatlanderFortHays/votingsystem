// Reporting a provable confirmation mismatch (DESIGN 10.4; spec deviation 4): the bad signed
// confirmation goes to a tier that confirmed the ballot, which records an alert only when the
// evidence is validly signed and contradicts the ballot it holds itself.
import {
  MismatchReportResponseSchema,
  type MismatchClaim,
  type SignedConfirmation,
} from '@vs/shared';
import type { TierRole, VotingClientEnv } from './env.js';
import { AbortedError, TierCallError } from './errors.js';
import { tierRequest } from './http.js';

export interface MismatchReport {
  accused: TierRole; // the tier whose confirmation was wrong
  to: TierRole; // the tier the report went to
  outcome: 'recorded' | 'duplicate' | 'refused' | 'unreachable' | 'no_evidence';
  code: string | null;
}

/** POST /alerts/mismatch once (no retry). Never throws except AbortedError. */
export async function sendMismatchReport(
  env: VotingClientEnv,
  i: {
    accused: TierRole;
    to: TierRole;
    toTierId: string;
    claim: MismatchClaim;
    reported: SignedConfirmation;
    timeoutMs: number;
    signal?: AbortSignal;
  },
): Promise<MismatchReport> {
  const base = { accused: i.accused, to: i.to };
  try {
    const answer = await tierRequest(env, i.toTierId, {
      method: 'POST',
      path: '/alerts/mismatch',
      body: { claim: i.claim, reported: i.reported },
      schema: MismatchReportResponseSchema,
      timeoutMs: i.timeoutMs,
      ...(i.signal !== undefined ? { signal: i.signal } : {}),
    });
    return { ...base, outcome: answer.recorded ? 'recorded' : 'duplicate', code: null };
  } catch (error) {
    if (error instanceof AbortedError) throw error;
    if (
      error instanceof TierCallError &&
      error.kind === 'http' &&
      error.status !== null &&
      error.status >= 400 &&
      error.status < 500
    ) {
      return { ...base, outcome: 'refused', code: error.code };
    }
    const code = error instanceof TierCallError ? error.code : 'client_error';
    return { ...base, outcome: 'unreachable', code };
  }
}
