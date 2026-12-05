// The simulated DMV check-in and "Lost your passkey?" (DESIGN 5, 6, 20; Phase 5a spec 7.9).
//
// POST /sim/check-in: the voting wizard's "DMV check-in (simulated)" step. In a real election the
// applicant would show an ID at the county office; here the browser proves it holds the
// application's status token (the county itself confirms it, exactly as for POST /sim/my-code) and
// the simulator remembers the check-in in memory. The automatic simulated registrar approves a
// person's own application at once once it is checked in, and otherwise only after
// SIM_AUTO_APPROVE.uncheckedApproveAfterMs (the fallback for sites that never check in).
//
// POST /sim/recovery-check-in: a fresh application whose details re-prove the voter's identity.
// After the county confirmed the token and that the application is still `submitted`, the
// simulated registrar of that county runs the county's recover-account action on it: the county
// finds this county's registration for the current year whose details match, revokes the lost
// passkeys and issues a recovery code (or a first code when the account never had a passkey). The
// code goes ONLY into this answer, to the holder of the application's status token: it is never
// held, stored, logged or shown in the status (unlike my-code's held codes). A refused recovery
// leaves the application `submitted`, so the simulator rejects it as the registrar (best effort)
// and the automatic simulated registrar never approves it either way.
//
// The enrollment passphrase (DESIGN 5, 6): the new site's recovery application carries a NEW
// passphrase key, and its recovery code (16 characters) needs that new passphrase. The page says it
// can show such a code with `acceptLongCodes`, which is forwarded to recover-account only when sent
// (the deployed older site never sends it; its recovery applications carry no key, so their codes
// stay 12 characters). A county refusing with long_code_not_accepted (a key but no opt-in) is passed
// on as 409 with a reload hint, and the vehicle is rejected as for no_registration.
//
// Logs carry the county and the outcome or error code only: never an application id, a token, a
// code or an identity field.
import {
  RecoverAccountResponseSchema,
  SIM_CHECK_IN,
  SIM_CHECK_IN_FORMAT,
  SIM_RECOVERY_FORMAT,
  SimCheckInRequestSchema,
  SimRecoveryCheckInRequestSchema,
  RegistrarActionResponseSchema,
  type RecoverAccountResponse,
  type RegistrarRejectReason,
  type SimCheckInResponse,
  type SimRecoveryResponse,
} from '@vs/shared';
import { WrongSessionError } from './actors.js';
import type { CheckIn, SimContext } from './context.js';
import { InterruptedError } from './errors.js';
import { confirmApplication } from './mycode.js';
import { parseBody, SimHttpError } from './server.js';
import { TierError } from './tiers.js';

/** One try, 10 s: the visitor waits for the answer. */
export const RECOVERY_TIMEOUT_MS = 10_000;

/** The county's refusals of recover-account passed on with the same status and code. */
const RECOVERY_REFUSALS: Readonly<Record<string, string>> = {
  no_registration: 'no registration of this county for the current year matches these details',
  held_for_review: 'the registration is held for a human registrar to review',
  registration_year_passed: 'this application is for a year that has passed; start again',
  invalid_status: 'this application was already decided; start again',
  long_code_not_accepted: 'This page is out of date: reload it and start the recovery again.',
};

/** Refusals after which the vehicle is rejected, with the reason the registrar gives. */
const REJECT_AS: Readonly<Record<string, RegistrarRejectReason>> = {
  no_registration: 'identity_not_verified',
  held_for_review: 'duplicate_application',
  long_code_not_accepted: 'other',
};

/** Drops expired entries (older than SIM_CHECK_IN.ttlMs) and the oldest beyond SIM_CHECK_IN.max. */
export function pruneCheckIns(map: Map<string, CheckIn>, nowMs: number): void {
  for (const [id, entry] of map) {
    if (nowMs - entry.atMs >= SIM_CHECK_IN.ttlMs) map.delete(id);
  }
  for (const id of map.keys()) {
    if (map.size <= SIM_CHECK_IN.max) break;
    map.delete(id);
  }
}

/** Remembers `id` (newest last; the oldest dropped beyond SIM_CHECK_IN.max). */
function rememberCheckIn(map: Map<string, CheckIn>, id: string, entry: CheckIn): void {
  map.delete(id);
  map.set(id, entry);
  pruneCheckIns(map, entry.atMs);
}

/** Whether `id` is checked in at `countyId` now (unexpired). */
export function isCheckedIn(sim: SimContext, id: string, countyId: string): boolean {
  const entry = sim.checkIns.get(id);
  return (
    entry !== undefined &&
    entry.countyId === countyId &&
    sim.now().getTime() - entry.atMs < SIM_CHECK_IN.ttlMs
  );
}

/** Unexpired check-ins held (the status shows the count only). */
export function checkInsWaiting(sim: SimContext): number {
  pruneCheckIns(sim.checkIns, sim.now().getTime());
  return sim.checkIns.size;
}

/**
 * POST /sim/check-in (the caller applied the per-client limit). `clientTag` is the visitor's
 * keyed 8-hex tag in public mode ('local' otherwise), the same one the grant logs carry: never an
 * address, an id, a token or a code.
 */
export async function recordCheckIn(
  sim: SimContext,
  body: unknown,
  signal: AbortSignal,
  clientIp: string | null = null,
  clientTag = 'local',
): Promise<SimCheckInResponse> {
  const request = parseBody(SimCheckInRequestSchema, body);
  const { applicationId, view } = await confirmApplication(sim, request, signal, clientIp);
  const nowMs = sim.now().getTime();
  pruneCheckIns(sim.recoveryVehicles, nowMs);
  // Only a submitted application is checked in; never one used for "Lost your passkey?".
  const checkedIn = view.status === 'submitted' && !sim.recoveryVehicles.has(applicationId);
  if (checkedIn) {
    rememberCheckIn(sim.checkIns, applicationId, { countyId: request.countyId, atMs: nowMs });
    sim.log('info', 'check-in recorded', { county: request.countyId, client: clientTag });
    sim.nudgeApprover();
  }
  return {
    format: SIM_CHECK_IN_FORMAT,
    countyId: request.countyId,
    applicationId,
    status: view.status,
    checkedIn,
  };
}

/**
 * POST /sim/recovery-check-in (the caller applied the per-client limit). The county records the
 * recovery under the simulator's registrar account only, so every log line here names the
 * visitor by `clientTag` (as recordCheckIn): that is how a recovery is tied to a client.
 */
export async function recoveryCheckIn(
  sim: SimContext,
  body: unknown,
  signal: AbortSignal,
  clientIp: string | null = null,
  clientTag = 'local',
): Promise<SimRecoveryResponse> {
  const request = parseBody(SimRecoveryCheckInRequestSchema, body);
  const countyId = request.countyId;
  const { applicationId, view } = await confirmApplication(sim, request, signal, clientIp);
  if (view.status !== 'submitted') {
    throw new SimHttpError(
      409,
      'not_submitted',
      'this application was already decided; start again',
    );
  }
  const session = sim.registrars.get(countyId);
  if (session === undefined) {
    throw new SimHttpError(
      503,
      'not_ready',
      `the simulated registrar of ${countyId} is not signed in yet; try again shortly`,
    );
  }
  // From now on this application is a recovery vehicle: never checked in, never auto-approved.
  const nowMs = sim.now().getTime();
  sim.checkIns.delete(applicationId);
  rememberCheckIn(sim.recoveryVehicles, applicationId, { countyId, atMs: nowMs });

  let answer: RecoverAccountResponse;
  try {
    answer = await session.call(
      {
        method: 'POST',
        path: `/registrar/applications/${applicationId}/recover-account`,
        body: {
          identityReverified: true,
          ...(request.acceptLongCodes === true ? { acceptLongCodes: true } : {}),
        },
        schema: RecoverAccountResponseSchema,
        once: true,
        maxTries: 1,
        timeoutMs: RECOVERY_TIMEOUT_MS,
      },
      signal,
    );
  } catch (error) {
    if (error instanceof TierError && error.status === 409 && error.errorCode !== null) {
      const text = RECOVERY_REFUSALS[error.errorCode];
      if (text !== undefined) {
        sim.log('info', 'recovery refused', {
          county: countyId,
          code: error.errorCode,
          client: clientTag,
        });
        const rejectAs = REJECT_AS[error.errorCode];
        if (rejectAs !== undefined) {
          await rejectVehicle(sim, countyId, applicationId, rejectAs, signal);
        }
        throw new SimHttpError(409, error.errorCode, text);
      }
    }
    if (error instanceof TierError && error.status === 429) {
      throw new SimHttpError(
        429,
        'rate_limited',
        'too many recoveries at this county; try again later',
        error.retryAfterMs ?? 60_000,
      );
    }
    if (
      error instanceof TierError ||
      error instanceof InterruptedError ||
      error instanceof WrongSessionError
    ) {
      sim.log('warn', 'recovery not run', {
        county: countyId,
        client: clientTag,
        status: error instanceof TierError ? error.status : null,
        code:
          error instanceof TierError
            ? (error.errorCode ?? error.code)
            : error instanceof WrongSessionError
              ? 'wrong_session'
              : 'interrupted',
      });
      throw new SimHttpError(503, 'tier_unavailable', `${countyId} could not run the recovery now`);
    }
    throw error;
  }
  if (answer.countyId !== countyId || answer.applicationId.toLowerCase() !== applicationId) {
    sim.log('warn', 'recovery answer does not match the request', {
      county: countyId,
      client: clientTag,
    });
    throw new SimHttpError(
      503,
      'tier_unavailable',
      `${countyId} gave an answer for another application`,
    );
  }
  sim.log(
    'info',
    answer.outcome === 'revoked_held'
      ? 'recovery: passkeys revoked, held'
      : 'recovery code released',
    { county: countyId, outcome: answer.outcome, client: clientTag },
  );
  return {
    format: SIM_RECOVERY_FORMAT,
    countyId,
    applicationId,
    outcome: answer.outcome,
    enrollmentCode:
      answer.enrollmentCode === null
        ? null
        : { code: answer.enrollmentCode.code, expiresAt: answer.enrollmentCode.expiresAt },
  };
}

/**
 * A refused recovery leaves its application `submitted`: the simulated registrar rejects it (one
 * try), so nobody approves it later by mistake. A failure is only logged.
 */
async function rejectVehicle(
  sim: SimContext,
  countyId: string,
  applicationId: string,
  reason: RegistrarRejectReason,
  signal: AbortSignal,
): Promise<void> {
  const session = sim.registrars.get(countyId);
  if (session === undefined) return;
  try {
    await session.call(
      {
        method: 'POST',
        path: `/registrar/applications/${applicationId}/reject`,
        body: { reason },
        schema: RegistrarActionResponseSchema,
        once: true,
        maxTries: 1,
        timeoutMs: RECOVERY_TIMEOUT_MS,
      },
      signal,
    );
  } catch (error) {
    if (
      !(error instanceof TierError) &&
      !(error instanceof InterruptedError) &&
      !(error instanceof WrongSessionError)
    ) {
      throw error;
    }
    sim.log('warn', 'recovery application not rejected', {
      county: countyId,
      code: error instanceof TierError ? (error.errorCode ?? error.code) : 'interrupted',
    });
  }
}
