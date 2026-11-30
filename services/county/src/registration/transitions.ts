// applyStateOutcome (spec 11.4): the one place a state answer (the synchronous /registry response
// or a pulled registry event) changes an application. Ranks only move forward, so the synchronous
// answer and the event stream can race, arrive out of order or repeat without harm.
import type { AuthService, ExtensionLog, PoolClient } from '@vs/server-core';
import type { ApplicationStatus, RegistryEvent, RegistryResponse } from '@vs/shared';
import { insertApplicationEvent, loadApplication } from './store.js';

export type StateOutcome = Pick<
  RegistryResponse | RegistryEvent,
  'status' | 'statewideId' | 'reason'
>;

const RANK: Partial<Record<ApplicationStatus, number>> = {
  approved: 1,
  pending_federal: 2,
  registered: 3,
  pending_review: 4,
};

const FORWARD_FROM: readonly ApplicationStatus[] = ['approved', 'pending_federal', 'registered'];

/** Whether an application in `current` may take the state outcome `target`. */
export function outcomeApplies(
  current: ApplicationStatus,
  target: StateOutcome['status'],
): boolean {
  if (target === 'rejected') return current === 'approved';
  if (!FORWARD_FROM.includes(current)) return false;
  return (RANK[target] ?? 0) > (RANK[current] ?? 0);
}

/**
 * Locks the application row and applies `outcome` if the rank rules allow it; returns whether
 * anything changed. Runs in the caller's transaction.
 *
 * An application that leaves 'registered' (federal flagged it: pending_review) loses its unused
 * enrollment codes in the same transaction, so a code issued while it was registered cannot enroll
 * a passkey afterwards (THREAT_MODEL S10). Passkeys already enrolled stay (the voter can still sign
 * in and see the status; a registrar can revoke them with recovery); eligibility for a roster or a
 * ballot requires status 'registered'.
 */
export async function applyStateOutcome(
  client: PoolClient,
  applicationId: string,
  outcome: StateOutcome,
  options: {
    now: Date;
    auth: Pick<AuthService, 'supersedeEnrollmentCodes'>;
    log?: ExtensionLog;
  },
): Promise<boolean> {
  const row = await loadApplication(client, applicationId, { forUpdate: true });
  if (row === null) {
    options.log?.('warn', 'state outcome for an unknown application ignored', { applicationId });
    return false;
  }
  if (!outcomeApplies(row.status, outcome.status)) return false;
  let statewideId = row.statewideId;
  if (outcome.statewideId !== null) {
    if (statewideId === null) {
      statewideId = outcome.statewideId;
    } else if (statewideId !== outcome.statewideId) {
      options.log?.('error', 'state outcome with a different statewide id ignored', {
        applicationId,
        status: outcome.status,
      });
      return false;
    }
  }
  const reason = outcome.reason;
  await client.query(
    `UPDATE applications SET status = $2, reason = $3, statewide_id = $4, updated_at = $5
     WHERE id = $1`,
    [applicationId, outcome.status, reason, statewideId, options.now],
  );
  await insertApplicationEvent(client, {
    applicationId,
    status: outcome.status,
    reason,
    actor: 'state',
    registrarId: null,
    at: options.now,
  });
  if (row.principalId !== null && outcome.status !== 'registered') {
    const { superseded } = await options.auth.supersedeEnrollmentCodes(client, {
      principalId: row.principalId,
    });
    if (superseded > 0) {
      options.log?.('info', 'open enrollment codes superseded: application left registered', {
        applicationId,
        status: outcome.status,
        superseded,
      });
    }
  }
  return true;
}
