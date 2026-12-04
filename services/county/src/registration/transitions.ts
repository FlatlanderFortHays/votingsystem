// applyStateOutcome (spec 11.4): the one place a state answer (the synchronous /registry response
// or a pulled registry event) changes an application. Ranks only move forward, so the synchronous
// answer and the event stream can race, arrive out of order or repeat without harm.
import type { AuthService, ExtensionLog, PoolClient } from '@vs/server-core';
import type { ApplicationStatus, RegistryEvent, RegistryResponse } from '@vs/shared';
import {
  findRenewalPrincipal,
  insertApplicationEvent,
  loadApplication,
  principalHoldsYear,
} from './store.js';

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
 *
 * Renewal (Phase 5a): when the outcome makes an application without an account registered or
 * pending_review, the same UPDATE links it to the account of this county's newest earlier-year
 * application with the same licence number (if that account does not already hold this year), so
 * the voter keeps the same account and passkeys. Never another county's: the match is in this
 * county's database.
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
  let principalId = row.principalId;
  if (
    principalId === null &&
    (outcome.status === 'registered' || outcome.status === 'pending_review')
  ) {
    const renewal = await findRenewalPrincipal(client, {
      countyId: row.countyId,
      licenceNumber: row.identity.licenceNumber,
      beforeYear: row.registrationYear,
    });
    if (renewal !== null) {
      if (await principalHoldsYear(client, renewal, row.registrationYear)) {
        // Should be impossible (the state's per-year licence dedup); never link a second one.
        options.log?.('error', 'renewal not linked: the account already holds this year', {
          applicationId,
        });
      } else {
        principalId = renewal;
      }
    }
  }
  await client.query(
    `UPDATE applications SET status = $2, reason = $3, statewide_id = $4, updated_at = $5,
       principal_id = $6
     WHERE id = $1`,
    [applicationId, outcome.status, reason, statewideId, options.now, principalId],
  );
  if (principalId !== null && row.principalId === null) {
    options.log?.('info', 'registration renewed an existing account', {
      applicationId,
      status: outcome.status,
    });
  }
  await insertApplicationEvent(client, {
    applicationId,
    status: outcome.status,
    reason,
    actor: 'state',
    registrarId: null,
    at: options.now,
  });
  if (principalId !== null && outcome.status !== 'registered') {
    const { superseded } = await options.auth.supersedeEnrollmentCodes(client, {
      principalId,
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
