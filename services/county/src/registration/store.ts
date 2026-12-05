// SQL for applications, application_events and sync_cursors. Applications hold PII: nothing here
// logs a row, and only the registrar view (identityOf) ever turns PII back into a wire object.
// Phase 5a: every application belongs to one registration year; one voter account (principal)
// spans years (at most one application per account and year), and the app role can never change
// an application's year. The enrollment passphrase: an application may carry a passphrase key
// (passphrase_key_id, set at INSERT only); a voter code is bound to the key of the application it
// is issued for (see passphraseKeyForAccount and the registrar routes).
import { bytesToB64u, concatBytes, lpUtf8, sha256 } from '@vs/crypto/ledger';
import type { PoolClient, PrincipalSummary, Queryable } from '@vs/server-core';
import {
  APPLICATION_REGISTRATION_FORMAT,
  MAX_VOTER_REGISTRATIONS,
  VOTER_REGISTRATIONS_FORMAT,
  type AccountKind,
  type ApplicationReason,
  type ApplicationRegistrationView,
  type ApplicationStatus,
  type ApplicationStatusView,
  type IdentityInput,
  type RegistrarApplication,
  type VoterRegistrationsView,
  type VoterRegistrationView,
} from '@vs/shared';

export const STATUS_TOKEN_TAG = 'vs/status-token/v1';

export function statusTokenHash(tokenBytes: Uint8Array): Uint8Array {
  return sha256(concatBytes(lpUtf8(STATUS_TOKEN_TAG), tokenBytes));
}

/** 'county': the county itself (a code cancelled after too many wrong passphrases). */
export type EventActor = 'applicant' | 'registrar' | 'state' | 'county';
/**
 * 'status_change', a registrar action on a voter's credentials (status unchanged), or the county
 * cancelling a code after PASSPHRASE_MAX_FAILURES wrong passphrases (status unchanged).
 */
export type EventAction =
  'status_change' | 'enrollment_code_issued' | 'passkey_recovery' | 'enrollment_code_cancelled';
/** An event's reason: the application's reason, or why the county cancelled a code. */
export type EventReason = ApplicationReason | 'passphrase_failures';

export interface ApplicationRow {
  id: string;
  countyId: string;
  status: ApplicationStatus;
  reason: ApplicationReason | null;
  identity: IdentityInput;
  submittedAt: Date;
  updatedAt: Date;
  decidedAt: Date | null;
  decidedBy: string | null;
  statewideId: string | null;
  principalId: string | null;
  registrationYear: number;
  /** The passphrase key filed with the application (null: a legacy application, the old site). */
  passphraseKeyId: string | null;
}

interface DbRow {
  id: string;
  county_id: string;
  status: ApplicationStatus;
  reason: ApplicationReason | null;
  given_name: string;
  family_name: string;
  date_of_birth: string;
  address_line1: string;
  city: string;
  postal_code: string;
  licence_number: string;
  ssn4: string;
  submitted_at: Date;
  updated_at: Date;
  decided_at: Date | null;
  decided_by: string | null;
  statewide_id: string | null;
  principal_id: string | null;
  registration_year: number;
  passphrase_key_id: string | null;
}

// date_of_birth::text: pg would otherwise build a local-time Date and could shift the day.
const COLUMNS = `id, county_id, status, reason, given_name, family_name,
  date_of_birth::text AS date_of_birth, address_line1, city, postal_code, licence_number, ssn4,
  submitted_at, updated_at, decided_at, decided_by, statewide_id, principal_id, registration_year,
  passphrase_key_id`;

function toRow(r: DbRow): ApplicationRow {
  return {
    id: r.id,
    countyId: r.county_id,
    status: r.status,
    reason: r.reason,
    identity: {
      givenName: r.given_name,
      familyName: r.family_name,
      dateOfBirth: r.date_of_birth,
      addressLine1: r.address_line1,
      city: r.city,
      postalCode: r.postal_code,
      licenceNumber: r.licence_number,
      ssn4: r.ssn4,
    },
    submittedAt: r.submitted_at,
    updatedAt: r.updated_at,
    decidedAt: r.decided_at,
    decidedBy: r.decided_by,
    statewideId: r.statewide_id,
    principalId: r.principal_id,
    registrationYear: r.registration_year,
    passphraseKeyId: r.passphrase_key_id,
  };
}

export async function insertApplication(
  client: PoolClient,
  input: {
    id: string;
    countyId: string;
    identity: IdentityInput;
    statusTokenHash: Uint8Array;
    at: Date;
    registrationYear: number;
    passphraseKeyId?: string | null;
  },
): Promise<void> {
  const i = input.identity;
  await client.query(
    `INSERT INTO applications (id, county_id, status, given_name, family_name, date_of_birth,
       address_line1, city, postal_code, licence_number, ssn4, status_token_hash, submitted_at,
       updated_at, registration_year, passphrase_key_id)
     VALUES ($1, $2, 'submitted', $3, $4, $5::date, $6, $7, $8, $9, $10, $11, $12, $12, $13, $14)`,
    [
      input.id,
      input.countyId,
      i.givenName,
      i.familyName,
      i.dateOfBirth,
      i.addressLine1,
      i.city,
      i.postalCode,
      i.licenceNumber,
      i.ssn4,
      Buffer.from(input.statusTokenHash),
      input.at,
      input.registrationYear,
      input.passphraseKeyId ?? null,
    ],
  );
}

export async function insertApplicationEvent(
  client: PoolClient,
  event: {
    applicationId: string;
    status: ApplicationStatus;
    reason: EventReason | null;
    actor: EventActor;
    registrarId: string | null;
    at: Date;
    action?: EventAction; // default 'status_change'
  },
): Promise<void> {
  await client.query(
    `INSERT INTO application_events (application_id, action, status, reason, actor, registrar_id,
       created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      event.applicationId,
      event.action ?? 'status_change',
      event.status,
      event.reason,
      event.actor,
      event.registrarId,
      event.at,
    ],
  );
}

/**
 * `forUpdate` takes FOR NO KEY UPDATE (as principals do): it serializes the registrar actions and
 * the sync loop on one application exactly as FOR UPDATE would, but does not block the KEY SHARE
 * lock of a foreign-key check. The auth layer's code-cancellation event (an application_events
 * insert, under the principal and code locks) takes that KEY SHARE; with FOR UPDATE here, a
 * registrar action holding the application and waiting for the principal or its codes would
 * deadlock against it. Applications are never deleted and their id never changes.
 */
export async function loadApplication(
  q: Queryable,
  id: string,
  options: { forUpdate?: boolean } = {},
): Promise<ApplicationRow | null> {
  const { rows } = await q.query<DbRow>(
    `SELECT ${COLUMNS} FROM applications WHERE id = $1${options.forUpdate ? ' FOR NO KEY UPDATE' : ''}`,
    [id],
  );
  return rows[0] === undefined ? null : toRow(rows[0]);
}

export async function loadApplicationByStatusToken(
  q: Queryable,
  id: string,
  tokenHash: Uint8Array,
): Promise<ApplicationRow | null> {
  const { rows } = await q.query<DbRow>(
    `SELECT ${COLUMNS} FROM applications WHERE id = $1 AND status_token_hash = $2`,
    [id, Buffer.from(tokenHash)],
  );
  return rows[0] === undefined ? null : toRow(rows[0]);
}

/** The account's newest application (newest registration year). */
export async function loadApplicationByPrincipal(
  q: Queryable,
  principalId: string,
): Promise<ApplicationRow | null> {
  const { rows } = await q.query<DbRow>(
    `SELECT ${COLUMNS} FROM applications WHERE principal_id = $1
     ORDER BY registration_year DESC, submitted_at DESC LIMIT 1`,
    [principalId],
  );
  return rows[0] === undefined ? null : toRow(rows[0]);
}

/**
 * The passphrase key a voter code for this account is bound to: the key of the account's newest
 * REGISTERED application (then the order of loadApplicationByPrincipal), and only when none is
 * registered the newest of any status. A renewal's code needs the renewal's passphrase once the
 * renewal is registered; a renewal held for review (pending_review: federal flagged it, perhaps an
 * impostor's) never decides which passphrase the voter's letters need. Null: no key (a legacy
 * registration), so the code enrolls alone.
 */
export async function passphraseKeyForAccount(
  q: Queryable,
  principalId: string,
): Promise<string | null> {
  const { rows } = await q.query<{ passphrase_key_id: string | null }>(
    `SELECT passphrase_key_id FROM applications WHERE principal_id = $1
     ORDER BY (status = 'registered') DESC, registration_year DESC, submitted_at DESC LIMIT 1`,
    [principalId],
  );
  return rows[0]?.passphrase_key_id ?? null;
}

/** Every application of the account, newest year first (at most MAX_VOTER_REGISTRATIONS). */
export async function listApplicationsByPrincipal(
  q: Queryable,
  principalId: string,
): Promise<ApplicationRow[]> {
  const { rows } = await q.query<DbRow>(
    `SELECT ${COLUMNS} FROM applications WHERE principal_id = $1
     ORDER BY registration_year DESC, submitted_at DESC LIMIT $2`,
    [principalId, MAX_VOTER_REGISTRATIONS],
  );
  return rows.map(toRow);
}

/**
 * Renewal (Phase 5a): the voter account of an earlier year's application with the same licence
 * number in this county, newest year first. The match never leaves this county's database.
 */
export async function findRenewalPrincipal(
  q: Queryable,
  input: { countyId: string; licenceNumber: string; beforeYear: number },
): Promise<string | null> {
  const { rows } = await q.query<{ principal_id: string }>(
    `SELECT principal_id FROM applications
      WHERE county_id = $1 AND licence_number = $2 AND registration_year < $3
        AND principal_id IS NOT NULL
      ORDER BY registration_year DESC, submitted_at DESC, id LIMIT 1`,
    [input.countyId, input.licenceNumber, input.beforeYear],
  );
  return rows[0]?.principal_id ?? null;
}

/** Whether the account already holds an application of `year`. */
export async function principalHoldsYear(
  q: Queryable,
  principalId: string,
  year: number,
): Promise<boolean> {
  const { rowCount } = await q.query(
    'SELECT 1 FROM applications WHERE principal_id = $1 AND registration_year = $2',
    [principalId, year],
  );
  return (rowCount ?? 0) > 0;
}

/** Whether the account holds an application of a year before `year` (a renewal, not new). */
export async function principalHoldsEarlierYear(
  q: Queryable,
  principalId: string,
  year: number,
): Promise<boolean> {
  const { rowCount } = await q.query(
    'SELECT 1 FROM applications WHERE principal_id = $1 AND registration_year < $2 LIMIT 1',
    [principalId, year],
  );
  return (rowCount ?? 0) > 0;
}

export async function listQueue(
  q: Queryable,
): Promise<{ submitted: ApplicationRow[]; recent: ApplicationRow[] }> {
  const submitted = await q.query<DbRow>(
    `SELECT ${COLUMNS} FROM applications WHERE status = 'submitted'
     ORDER BY submitted_at, id LIMIT 100`,
  );
  const recent = await q.query<DbRow>(
    `SELECT ${COLUMNS} FROM applications WHERE status <> 'submitted'
     ORDER BY updated_at DESC, id LIMIT 50`,
  );
  return { submitted: submitted.rows.map(toRow), recent: recent.rows.map(toRow) };
}

/** Applications stuck in 'approved' (the state was unreachable), oldest update first. */
export async function listApproved(q: Queryable, limit: number): Promise<ApplicationRow[]> {
  const { rows } = await q.query<DbRow>(
    `SELECT ${COLUMNS} FROM applications WHERE status = 'approved'
     ORDER BY updated_at, id LIMIT $1`,
    [limit],
  );
  return rows.map(toRow);
}

/** Conditional status change of a submitted application (the registrar's decision). */
export async function decideSubmitted(
  client: PoolClient,
  input: {
    id: string;
    status: 'approved' | 'rejected';
    reason: ApplicationReason | null;
    registrarId: string;
    at: Date;
  },
): Promise<boolean> {
  const { rowCount } = await client.query(
    `UPDATE applications SET status = $2, reason = $3, decided_at = $5, decided_by = $4,
       updated_at = $5
     WHERE id = $1 AND status = 'submitted'`,
    [input.id, input.status, input.reason, input.registrarId, input.at],
  );
  return rowCount === 1;
}

export async function setPrincipal(
  client: PoolClient,
  id: string,
  principalId: string,
  at: Date,
): Promise<void> {
  await client.query('UPDATE applications SET principal_id = $2, updated_at = $3 WHERE id = $1', [
    id,
    principalId,
    at,
  ]);
}

export async function readCursor(q: Queryable, peerId: string): Promise<number> {
  const { rows } = await q.query<{ cursor: string }>(
    'SELECT cursor FROM sync_cursors WHERE peer_tier_id = $1',
    [peerId],
  );
  return rows[0] === undefined ? 0 : Number(rows[0].cursor);
}

export async function writeCursor(
  client: PoolClient,
  peerId: string,
  cursor: number,
  at: Date,
): Promise<void> {
  await client.query(
    `INSERT INTO sync_cursors (peer_tier_id, cursor, updated_at) VALUES ($1, $2, $3)
     ON CONFLICT (peer_tier_id) DO UPDATE
       SET cursor = GREATEST(sync_cursors.cursor, EXCLUDED.cursor), updated_at = EXCLUDED.updated_at`,
    [peerId, cursor, at],
  );
}

// ---- views ----

export function toStatusView(row: ApplicationRow): ApplicationStatusView {
  return {
    applicationId: row.id,
    countyId: row.countyId,
    status: row.status,
    reason: row.reason,
    submittedAt: row.submittedAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toVoterView(row: ApplicationRow): VoterRegistrationView {
  return {
    countyId: row.countyId,
    applicationId: row.id,
    status: row.status,
    reason: row.reason,
    statewideId: row.statewideId,
  };
}

const NO_PRINCIPAL: PrincipalSummary = { activePasskeys: 0, activeCodeExpiresAt: null };

/**
 * GET /applications/:id/registration (Phase 5a; no PII). `account` is shown only once the
 * application is registered or pending_review: 'renewal' when its account holds an earlier year's
 * application (same principal, same passkeys), else 'new'. `renewal` is computed by the caller
 * (principalHoldsEarlierYear); `summary` is the account's (null: no account yet).
 */
export function toRegistrationView(
  row: ApplicationRow,
  o: { renewal: boolean; summary: PrincipalSummary | null },
): ApplicationRegistrationView {
  const shown = row.status === 'registered' || row.status === 'pending_review';
  const account: AccountKind | null = shown
    ? row.principalId !== null && o.renewal
      ? 'renewal'
      : 'new'
    : null;
  return {
    format: APPLICATION_REGISTRATION_FORMAT,
    applicationId: row.id,
    countyId: row.countyId,
    registrationYear: row.registrationYear,
    status: row.status,
    reason: row.reason,
    account,
    passkeyEnrolled:
      account === null ? null : row.principalId !== null && (o.summary?.activePasskeys ?? 0) > 0,
    submittedAt: row.submittedAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** GET /voter/registrations: every application of the account (rows newest year first). */
export function toVoterRegistrationsView(
  countyId: string,
  currentYear: number,
  rows: readonly ApplicationRow[],
): VoterRegistrationsView {
  return {
    format: VOTER_REGISTRATIONS_FORMAT,
    countyId,
    currentYear,
    registrations: rows.slice(0, MAX_VOTER_REGISTRATIONS).map((r) => ({
      applicationId: r.id,
      registrationYear: r.registrationYear,
      status: r.status,
      reason: r.reason,
      statewideId: r.statewideId,
    })),
  };
}

export function toRegistrarView(
  row: ApplicationRow,
  summaries: ReadonlyMap<string, PrincipalSummary>,
): RegistrarApplication {
  const summary =
    row.principalId === null ? NO_PRINCIPAL : (summaries.get(row.principalId) ?? NO_PRINCIPAL);
  return {
    applicationId: row.id,
    countyId: row.countyId,
    status: row.status,
    reason: row.reason,
    identity: { ...row.identity },
    statewideId: row.statewideId,
    submittedAt: row.submittedAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    decidedAt: row.decidedAt === null ? null : row.decidedAt.toISOString(),
    enrollment: {
      principalCreated: row.principalId !== null,
      activePasskeys: summary.activePasskeys,
      activeCodeExpiresAt:
        summary.activeCodeExpiresAt === null ? null : summary.activeCodeExpiresAt.toISOString(),
    },
  };
}

/** Status token wire form (shown once to the applicant). */
export function statusTokenToWire(tokenBytes: Uint8Array): string {
  return bytesToB64u(tokenBytes);
}
