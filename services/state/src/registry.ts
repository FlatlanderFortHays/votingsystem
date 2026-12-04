// The authoritative state registry (DESIGN 5 steps 4-5, spec 1.2, 11.5). The state re-checks the
// DMV (it does not trust the county), dedups within the state, assigns a random statewide id and
// asks federal whether the keyed fingerprint is held elsewhere. PII stays here; federal only ever
// gets {stateId, statewideId, fp, registrationYear}. Phase 5a: the registry is per year. A
// licence number is unique per year (a renewal next year is a new registration with a new random
// statewide id), same-name-and-dob review is per year, and the fingerprint carries the year. A
// registration for a year after this state's current year is refused as retryable (503
// year_not_current: the state has not applied federal's year record yet); one for a passed year is
// rejected (registration_year_passed) without asking the DMV.
import { bytesToB64u } from '@vs/crypto/ledger';
import {
  HttpError,
  withTransaction,
  type PeerClient,
  type PoolClient,
  type Queryable,
  type TierContext,
} from '@vs/server-core';
import { readCurrentYear } from '@vs/server-core/lifecycle';
import {
  FingerprintResponseSchema,
  nameKey,
  type RegistryRequest,
  type RegistryResponse,
  type ReviewReason,
} from '@vs/shared';
import { dmvCheck } from './dmv.js';
import { dmvUnavailable } from './dmv-guard.js';
import { appendRegistryEvent, lockRegistry, type RegistrationStatus } from './events.js';
import { computeFingerprint, statesKeyCheck } from './fingerprint.js';
import { newStatewideId } from './statewide-id.js';

export interface RegistryDeps {
  ctx: TierContext;
  peers: PeerClient;
  statesKey: Uint8Array;
}

export interface RegistrationSummary {
  statewideId: string;
  countyId: string;
  applicationId: string;
  status: RegistrationStatus;
  reason: ReviewReason | null;
  fp: Uint8Array;
  registrationYear: number;
}

interface RegistrationRow {
  statewide_id: string;
  county_id: string;
  application_id: string;
  status: RegistrationStatus;
  review_reason: ReviewReason | null;
  fp: Buffer;
  registration_year: number;
}

const SUMMARY_COLUMNS =
  'statewide_id, county_id, application_id, status, review_reason, fp, registration_year';

function toSummary(row: RegistrationRow): RegistrationSummary {
  return {
    statewideId: row.statewide_id,
    countyId: row.county_id,
    applicationId: row.application_id,
    status: row.status,
    reason: row.review_reason,
    fp: Uint8Array.from(row.fp),
    registrationYear: row.registration_year,
  };
}

export async function findRegistration(
  q: Queryable,
  countyId: string,
  applicationId: string,
): Promise<RegistrationSummary | null> {
  const { rows } = await q.query<RegistrationRow>(
    `SELECT ${SUMMARY_COLUMNS} FROM registrations WHERE county_id = $1 AND application_id = $2`,
    [countyId, applicationId],
  );
  return rows[0] === undefined ? null : toSummary(rows[0]);
}

export async function listPendingFederal(
  q: Queryable,
  limit: number,
): Promise<RegistrationSummary[]> {
  const { rows } = await q.query<RegistrationRow>(
    `SELECT ${SUMMARY_COLUMNS} FROM registrations WHERE status = 'pending_federal'
     ORDER BY created_at, statewide_id LIMIT $1`,
    [limit],
  );
  return rows.map(toSummary);
}

export function toRegistryResponse(reg: RegistrationSummary): RegistryResponse {
  const base = { applicationId: reg.applicationId, statewideId: reg.statewideId };
  if (reg.status === 'pending_review') {
    if (reg.reason === null) throw new Error(`registration ${reg.statewideId} has no reason`);
    return { ...base, status: 'pending_review', reason: reg.reason };
  }
  return { ...base, status: reg.status, reason: null };
}

async function statewideIdTaken(client: PoolClient, id: string): Promise<boolean> {
  const { rowCount } = await client.query('SELECT 1 FROM registrations WHERE statewide_id = $1', [
    id,
  ]);
  return (rowCount ?? 0) > 0;
}

type StoreResult = { kind: 'rejected' } | { kind: 'stored'; registration: RegistrationSummary };

// Step 2 of POST /registry, under the registry lock.
async function storeRegistration(deps: RegistryDeps, req: RegistryRequest): Promise<StoreResult> {
  const { ctx, statesKey } = deps;
  return withTransaction(ctx.pool, async (client) => {
    await lockRegistry(client);
    const existing = await findRegistration(client, req.countyId, req.applicationId);
    if (existing !== null) return { kind: 'stored', registration: existing };

    const id = req.identity;
    const year = req.registrationYear;
    // One registration per licence number and year (a renewal next year is allowed).
    const licence = await client.query(
      'SELECT 1 FROM registrations WHERE licence_number = $1 AND registration_year = $2',
      [id.licenceNumber, year],
    );
    if ((licence.rowCount ?? 0) > 0) return { kind: 'rejected' };

    const key = nameKey(id.givenName, id.familyName);
    const sameNameDob = await client.query(
      `SELECT 1 FROM registrations
        WHERE registration_year = $3 AND name_key = $1 AND date_of_birth = $2::date LIMIT 1`,
      [key, id.dateOfBirth, year],
    );
    const status: RegistrationStatus =
      (sameNameDob.rowCount ?? 0) > 0 ? 'pending_review' : 'pending_federal';
    const reason: ReviewReason | null = status === 'pending_review' ? 'same_name_and_dob' : null;

    // A new random statewide id every year. 80 random bits make a clash practically impossible;
    // retry once anyway.
    let statewideId = newStatewideId();
    if (await statewideIdTaken(client, statewideId)) {
      statewideId = newStatewideId();
      if (await statewideIdTaken(client, statewideId)) {
        throw new Error('could not allocate a statewide id');
      }
    }
    const fp = computeFingerprint(statesKey, id, year);
    const now = ctx.now();
    await client.query(
      `INSERT INTO registrations (statewide_id, county_id, application_id, given_name, family_name,
         date_of_birth, address_line1, city, postal_code, licence_number, ssn4, name_key, fp, status,
         review_reason, created_at, updated_at, registration_year)
       VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $16,
         $17)`,
      [
        statewideId,
        req.countyId,
        req.applicationId,
        id.givenName,
        id.familyName,
        id.dateOfBirth,
        id.addressLine1,
        id.city,
        id.postalCode,
        id.licenceNumber,
        id.ssn4,
        key,
        Buffer.from(fp),
        status,
        reason,
        now,
        year,
      ],
    );
    await appendRegistryEvent(client, {
      countyId: req.countyId,
      applicationId: req.applicationId,
      statewideId,
      status,
      reason,
      at: now,
    });
    return {
      kind: 'stored',
      registration: {
        statewideId,
        countyId: req.countyId,
        applicationId: req.applicationId,
        status,
        reason,
        fp,
        registrationYear: year,
      },
    };
  });
}

/**
 * Asks federal about one fingerprint. 'unreachable': timeout or network error (federal is down);
 * 'failed': federal answered with an error or a bad response.
 */
export async function sendFingerprint(
  deps: RegistryDeps,
  reg: Pick<RegistrationSummary, 'statewideId' | 'fp' | 'registrationYear'>,
): Promise<'clear' | 'duplicate' | 'unreachable' | 'failed'> {
  const { ctx, peers } = deps;
  const result = await peers.call(ctx.jurisdictions.federal.id, {
    method: 'POST',
    path: '/fingerprints',
    body: {
      stateId: ctx.tier.id,
      statewideId: reg.statewideId,
      fp: bytesToB64u(reg.fp),
      keyCheck: bytesToB64u(statesKeyCheck(deps.statesKey)),
      registrationYear: reg.registrationYear,
    },
    schema: FingerprintResponseSchema,
  });
  if (!result.ok) {
    const mismatch = result.errorCode === 'states_key_mismatch';
    ctx.log(
      mismatch ? 'error' : 'warn',
      mismatch
        ? 'federal refuses our fingerprints: this state runs with a different K_states than the others'
        : 'federal fingerprint check failed; will retry',
      {
        statewideId: reg.statewideId,
        kind: result.kind,
        status: result.status,
        error: result.errorCode,
      },
    );
    return result.kind === 'timeout' || result.kind === 'network' ? 'unreachable' : 'failed';
  }
  if (result.body.statewideId !== reg.statewideId) {
    ctx.log('error', 'federal answered for a different statewide id', {
      statewideId: reg.statewideId,
    });
    return 'failed';
  }
  return result.body.status;
}

/**
 * Moves a pending_federal registration to registered (clear) or pending_review /
 * cross_state_match (duplicate), with an event. Returns the registration afterwards (null if it
 * does not exist). A registration that already left pending_federal is left alone.
 */
export async function applyFederalAnswer(
  ctx: TierContext,
  statewideId: string,
  answer: 'clear' | 'duplicate',
): Promise<RegistrationSummary | null> {
  return withTransaction(ctx.pool, async (client) => {
    await lockRegistry(client);
    const status: RegistrationStatus = answer === 'clear' ? 'registered' : 'pending_review';
    const reason: ReviewReason | null = answer === 'clear' ? null : 'cross_state_match';
    const now = ctx.now();
    const updated = await client.query<RegistrationRow>(
      `UPDATE registrations SET status = $2, review_reason = $3, updated_at = $4
       WHERE statewide_id = $1 AND status = 'pending_federal'
       RETURNING ${SUMMARY_COLUMNS}`,
      [statewideId, status, reason, now],
    );
    const row = updated.rows[0];
    if (row !== undefined) {
      await appendRegistryEvent(client, {
        countyId: row.county_id,
        applicationId: row.application_id,
        statewideId,
        status,
        reason,
        at: now,
      });
      return toSummary(row);
    }
    const { rows } = await client.query<RegistrationRow>(
      `SELECT ${SUMMARY_COLUMNS} FROM registrations WHERE statewide_id = $1`,
      [statewideId],
    );
    return rows[0] === undefined ? null : toSummary(rows[0]);
  });
}

/**
 * Sends a pending_federal registration to federal and applies the answer. `reachable` is false
 * when federal could not be reached at all.
 */
export async function checkWithFederal(
  deps: RegistryDeps,
  reg: RegistrationSummary,
): Promise<{ registration: RegistrationSummary; reachable: boolean }> {
  const answer = await sendFingerprint(deps, reg);
  if (answer === 'unreachable') return { registration: reg, reachable: false };
  if (answer === 'failed') return { registration: reg, reachable: true };
  const after = await applyFederalAnswer(deps.ctx, reg.statewideId, answer);
  return { registration: after ?? reg, reachable: true };
}

/** POST /registry (after the signature, scope and countyId checks). */
export async function submitToRegistry(
  deps: RegistryDeps,
  req: RegistryRequest,
): Promise<RegistryResponse> {
  // 0. The year (Phase 5a). A future year: this state has not applied federal's year record yet
  // (the county keeps the application approved and its loop re-submits). A passed year: rejected,
  // no DMV call, nothing stored, unless this very application was already stored (a re-send:
  // answered as stored, as below).
  const current = await readCurrentYear(deps.ctx.pool, deps.ctx);
  if (req.registrationYear > current) {
    throw new HttpError(
      503,
      'year_not_current',
      `this state has not reached ${req.registrationYear} yet (it is in ${current}); try again`,
    );
  }
  if (req.registrationYear < current) {
    const stored = await findRegistration(deps.ctx.pool, req.countyId, req.applicationId);
    if (stored !== null && stored.registrationYear === req.registrationYear) {
      return toRegistryResponse(stored);
    }
    return {
      applicationId: req.applicationId,
      status: 'rejected',
      statewideId: null,
      reason: 'registration_year_passed',
    };
  }
  // 1. The DMV, outside any transaction. No records at all is a fault (503), never a verdict.
  const dmv = await dmvCheck(deps.ctx.pool, req.countyId, req.identity);
  if (dmv === 'unavailable') throw dmvUnavailable(deps.ctx, req.countyId);
  if (dmv === 'no_match') {
    return {
      applicationId: req.applicationId,
      status: 'rejected',
      statewideId: null,
      reason: 'dmv_no_match',
    };
  }
  // 2. Dedup and store.
  const stored = await storeRegistration(deps, req);
  if (stored.kind === 'rejected') {
    return {
      applicationId: req.applicationId,
      status: 'rejected',
      statewideId: null,
      reason: 'already_registered',
    };
  }
  let reg = stored.registration;
  // 3. Federal, with no transaction or pooled client held across the call.
  if (reg.status === 'pending_federal') reg = (await checkWithFederal(deps, reg)).registration;
  // 4. The status at this point.
  return toRegistryResponse(reg);
}
