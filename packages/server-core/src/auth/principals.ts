// Passkey principals (voters and registrars of one county). A principal holds no PII: a random
// user handle and a random label are all WebAuthn ever sees.
import type { PrincipalRole } from '@vs/shared';
import type { PoolClient, Queryable } from '../db.js';
import { newId, newPrincipalLabel, newUserHandle } from './tokens.js';

export interface PrincipalRow {
  id: string;
  role: PrincipalRole;
  countyId: string;
  userHandle: Uint8Array;
  label: string;
  status: 'active' | 'disabled';
}

interface PrincipalDbRow {
  id: string;
  role: string;
  county_id: string;
  user_handle: Buffer;
  label: string;
  status: string;
}

export const PRINCIPAL_COLUMNS = 'id, role, county_id, user_handle, label, status';

export function toPrincipal(row: PrincipalDbRow): PrincipalRow {
  return {
    id: row.id,
    role: row.role as PrincipalRole,
    countyId: row.county_id,
    userHandle: Uint8Array.from(row.user_handle),
    label: row.label,
    status: row.status as 'active' | 'disabled',
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export async function insertPrincipal(
  client: PoolClient,
  input: { countyId: string; role: PrincipalRole },
): Promise<PrincipalRow> {
  const row: PrincipalRow = {
    id: newId(),
    role: input.role,
    countyId: input.countyId,
    userHandle: newUserHandle(),
    label: newPrincipalLabel(input.countyId, input.role),
    status: 'active',
  };
  await client.query(
    'INSERT INTO principals (id, role, county_id, user_handle, label) VALUES ($1, $2, $3, $4, $5)',
    [row.id, row.role, row.countyId, Buffer.from(row.userHandle), row.label],
  );
  return row;
}

/**
 * Loads one principal. `lock` takes FOR NO KEY UPDATE so concurrent enrollments for the same
 * principal serialise (the 10-passkey limit) without blocking foreign-key checks.
 */
export async function loadPrincipal(
  q: Queryable,
  principalId: string,
  lock = false,
): Promise<PrincipalRow | null> {
  if (!isUuid(principalId)) return null;
  const { rows } = await q.query<PrincipalDbRow>(
    `SELECT ${PRINCIPAL_COLUMNS} FROM principals WHERE id = $1${lock ? ' FOR NO KEY UPDATE' : ''}`,
    [principalId],
  );
  const row = rows[0];
  return row ? toPrincipal(row) : null;
}

export async function countActivePasskeys(q: Queryable, principalId: string): Promise<number> {
  const { rows } = await q.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM passkeys WHERE principal_id = $1 AND status = 'active'",
    [principalId],
  );
  return rows[0]?.n ?? 0;
}
