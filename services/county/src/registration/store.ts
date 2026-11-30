// SQL for applications, application_events and sync_cursors. Applications hold PII: nothing here
// logs a row, and only the registrar view (identityOf) ever turns PII back into a wire object.
import { bytesToB64u, concatBytes, lpUtf8, sha256 } from '@vs/crypto/ledger';
import type { PoolClient, PrincipalSummary, Queryable } from '@vs/server-core';
import type {
  ApplicationReason,
  ApplicationStatus,
  ApplicationStatusView,
  IdentityInput,
  RegistrarApplication,
  VoterRegistrationView,
} from '@vs/shared';

export const STATUS_TOKEN_TAG = 'vs/status-token/v1';

export function statusTokenHash(tokenBytes: Uint8Array): Uint8Array {
  return sha256(concatBytes(lpUtf8(STATUS_TOKEN_TAG), tokenBytes));
}

export type EventActor = 'applicant' | 'registrar' | 'state';
/** 'status_change', or a registrar action on a voter's credentials (status unchanged). */
export type EventAction = 'status_change' | 'enrollment_code_issued' | 'passkey_recovery';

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
}

// date_of_birth::text: pg would otherwise build a local-time Date and could shift the day.
const COLUMNS = `id, county_id, status, reason, given_name, family_name,
  date_of_birth::text AS date_of_birth, address_line1, city, postal_code, licence_number, ssn4,
  submitted_at, updated_at, decided_at, decided_by, statewide_id, principal_id`;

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
  },
): Promise<void> {
  const i = input.identity;
  await client.query(
    `INSERT INTO applications (id, county_id, status, given_name, family_name, date_of_birth,
       address_line1, city, postal_code, licence_number, ssn4, status_token_hash, submitted_at,
       updated_at)
     VALUES ($1, $2, 'submitted', $3, $4, $5::date, $6, $7, $8, $9, $10, $11, $12, $12)`,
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
    ],
  );
}

export async function insertApplicationEvent(
  client: PoolClient,
  event: {
    applicationId: string;
    status: ApplicationStatus;
    reason: ApplicationReason | null;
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

export async function loadApplication(
  q: Queryable,
  id: string,
  options: { forUpdate?: boolean } = {},
): Promise<ApplicationRow | null> {
  const { rows } = await q.query<DbRow>(
    `SELECT ${COLUMNS} FROM applications WHERE id = $1${options.forUpdate ? ' FOR UPDATE' : ''}`,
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

export async function loadApplicationByPrincipal(
  q: Queryable,
  principalId: string,
): Promise<ApplicationRow | null> {
  const { rows } = await q.query<DbRow>(
    `SELECT ${COLUMNS} FROM applications WHERE principal_id = $1`,
    [principalId],
  );
  return rows[0] === undefined ? null : toRow(rows[0]);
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
