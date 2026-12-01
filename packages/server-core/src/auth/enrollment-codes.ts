// One-time enrollment codes (spec 1.4): 12 Crockford characters, stored only as a tagged hash,
// single use, expiring, at most ENROLLMENT_CODE_MAX_ATTEMPTS ceremonies each, and superseded when
// the principal gets a new one.
import type { EnrollmentPurpose, PrincipalRole } from '@vs/shared';
import type { PoolClient, Queryable } from '../db.js';
import { newEnrollmentCode, newId } from './tokens.js';

export const ENROLLMENT_CODE_MAX_ATTEMPTS = 5;

/** Which role a code of each purpose may be issued to. */
export const ROLE_FOR_PURPOSE: Readonly<Record<EnrollmentPurpose, PrincipalRole>> = {
  initial: 'voter',
  recovery: 'voter',
  registrar_bootstrap: 'registrar',
  admin_bootstrap: 'admin',
};

export interface EnrollmentCodeRow {
  id: string;
  principalId: string;
  purpose: EnrollmentPurpose;
  attempts: number;
  expiresAt: Date;
  usedAt: Date | null;
  supersededAt: Date | null;
}

interface CodeDbRow {
  id: string;
  principal_id: string;
  purpose: string;
  attempts: number;
  expires_at: Date;
  used_at: Date | null;
  superseded_at: Date | null;
}

const CODE_COLUMNS = 'id, principal_id, purpose, attempts, expires_at, used_at, superseded_at';

function toCode(row: CodeDbRow): EnrollmentCodeRow {
  return {
    id: row.id,
    principalId: row.principal_id,
    purpose: row.purpose as EnrollmentPurpose,
    attempts: row.attempts,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
    supersededAt: row.superseded_at,
  };
}

/** Unused, unsuperseded and unexpired (attempts are checked separately where they apply). */
export function codeIsOpen(code: EnrollmentCodeRow, now: Date): boolean {
  return (
    code.usedAt === null && code.supersededAt === null && code.expiresAt.getTime() > now.getTime()
  );
}

/** Open and with attempts left: may start another ceremony. */
export function codeIsUsable(code: EnrollmentCodeRow, now: Date): boolean {
  return codeIsOpen(code, now) && code.attempts < ENROLLMENT_CODE_MAX_ATTEMPTS;
}

export async function findCodeByHash(
  client: PoolClient,
  codeHash: Uint8Array,
): Promise<EnrollmentCodeRow | null> {
  const { rows } = await client.query<CodeDbRow>(
    `SELECT ${CODE_COLUMNS} FROM enrollment_codes WHERE code_hash = $1 FOR UPDATE`,
    [Buffer.from(codeHash)],
  );
  const row = rows[0];
  return row ? toCode(row) : null;
}

export async function findCodeById(
  q: Queryable,
  id: string,
  lock = false,
): Promise<EnrollmentCodeRow | null> {
  const { rows } = await q.query<CodeDbRow>(
    `SELECT ${CODE_COLUMNS} FROM enrollment_codes WHERE id = $1${lock ? ' FOR UPDATE' : ''}`,
    [id],
  );
  const row = rows[0];
  return row ? toCode(row) : null;
}

export async function incrementCodeAttempts(q: Queryable, id: string): Promise<void> {
  await q.query('UPDATE enrollment_codes SET attempts = attempts + 1 WHERE id = $1', [id]);
}

export async function markCodeUsed(client: PoolClient, id: string, now: Date): Promise<void> {
  await client.query('UPDATE enrollment_codes SET used_at = $2 WHERE id = $1', [id, now]);
}

export async function supersedeOpenCodes(
  client: PoolClient,
  principalId: string,
  now: Date,
): Promise<number> {
  const result = await client.query(
    'UPDATE enrollment_codes SET superseded_at = $2 WHERE principal_id = $1 AND used_at IS NULL AND superseded_at IS NULL',
    [principalId, now],
  );
  return result.rowCount ?? 0;
}

export interface IssuedCode {
  code: string; // XXXX-XXXX-XXXX
  expiresAt: Date;
  purpose: EnrollmentPurpose;
}

/**
 * Supersedes the principal's open codes and inserts a new one. The caller has checked that the
 * principal exists, is active and fits the purpose, inside the same transaction.
 */
export async function insertEnrollmentCode(
  client: PoolClient,
  input: { principalId: string; purpose: EnrollmentPurpose; now: Date; ttlMs: number },
): Promise<IssuedCode> {
  await supersedeOpenCodes(client, input.principalId, input.now);
  const { display, codeHash } = newEnrollmentCode();
  const expiresAt = new Date(input.now.getTime() + input.ttlMs);
  await client.query(
    'INSERT INTO enrollment_codes (id, principal_id, code_hash, purpose, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [newId(), input.principalId, Buffer.from(codeHash), input.purpose, input.now, expiresAt],
  );
  return { code: display, expiresAt, purpose: input.purpose };
}
