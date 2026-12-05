// One-time enrollment codes (spec 1.4; DESIGN 6): 12 Crockford characters (16 for a voter code
// bound to a passphrase key: a mailed letter), stored only as a hash, single use, expiring, at most
// ENROLLMENT_CODE_MAX_ATTEMPTS ceremonies each, and superseded when the principal gets a new one.
//
// Hash versions: 1 = SHA-256 with a tag (every code issued before the enrollment passphrase; 12
// characters only), 2 = HMAC-SHA256 under the tier's code-hash key (TierIdentity
// .enrollmentCodeHash), which is not in the database. New codes are always version 2; a version 1
// row keeps working until it is used or expires.
import {
  ENROLLMENT_CODE_CHARS,
  LONG_ENROLLMENT_CODE_CHARS,
  PASSPHRASE_MAX_FAILURES,
} from '@vs/shared';
import type { EnrollmentPurpose, PrincipalRole } from '@vs/shared';
import type { PoolClient, Queryable } from '../db.js';
import type { EnrollmentCodeHasher } from './contract.js';
import { hashEnrollmentCode, newEnrollmentCode, newId } from './tokens.js';

/** A code bound to a passphrase key is a mailed letter: it lives 14 days (fixed, not an env var). */
export const MAILED_CODE_TTL_MS = 14 * 86_400_000;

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
  /** Ceremonies started and failed WebAuthn verifications (wrong passphrases are not counted). */
  attempts: number;
  expiresAt: Date;
  usedAt: Date | null;
  supersededAt: Date | null;
  /** Non-null: enrolling needs a proof of this passphrase key (DESIGN 6). */
  passphraseKeyId: string | null;
  /** Wrong passphrase proofs; the code is cancelled (superseded) at PASSPHRASE_MAX_FAILURES. */
  proofFailures: number;
  hashVersion: 1 | 2;
}

interface CodeDbRow {
  id: string;
  principal_id: string;
  purpose: string;
  attempts: number;
  expires_at: Date;
  used_at: Date | null;
  superseded_at: Date | null;
  passphrase_key_id: string | null;
  proof_failures: number;
  code_hash_version: number;
}

const CODE_COLUMNS =
  'id, principal_id, purpose, attempts, expires_at, used_at, superseded_at, passphrase_key_id, proof_failures, code_hash_version';

function toCode(row: CodeDbRow): EnrollmentCodeRow {
  return {
    id: row.id,
    principalId: row.principal_id,
    purpose: row.purpose as EnrollmentPurpose,
    attempts: row.attempts,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
    supersededAt: row.superseded_at,
    passphraseKeyId: row.passphrase_key_id,
    proofFailures: row.proof_failures,
    hashVersion: row.code_hash_version === 2 ? 2 : 1,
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

/**
 * The code row a canonical code (12 or 16 chars) names: its v2 (keyed) hash, or for a 12-character
 * code also its legacy v1 hash. A 16-character code is never looked up as v1. No lock: callers lock
 * the principal first, then the code by id (the lock order everywhere).
 */
export async function findCodeIdByCanonical(
  q: Queryable,
  hasher: EnrollmentCodeHasher,
  canonical: string,
): Promise<{ id: string; principalId: string } | null> {
  const keyed = Buffer.from(hasher.enrollmentCodeHash(canonical));
  const legacy =
    canonical.length === ENROLLMENT_CODE_CHARS ? Buffer.from(hashEnrollmentCode(canonical)) : null;
  const { rows } = await q.query<{ id: string; principal_id: string }>(
    `SELECT id, principal_id FROM enrollment_codes
      WHERE (code_hash_version = 2 AND code_hash = $1)
         OR (code_hash_version = 1 AND $2::bytea IS NOT NULL AND code_hash = $2::bytea)
      LIMIT 1`,
    [keyed, legacy],
  );
  const row = rows[0];
  return row ? { id: row.id, principalId: row.principal_id } : null;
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

/**
 * One wrong passphrase proof, counted while the code row is locked (one statement). The code is
 * cancelled (superseded) by the failure that reaches PASSPHRASE_MAX_FAILURES; `cancelled` is true
 * only for that statement.
 */
export async function recordProofFailure(
  client: PoolClient,
  codeId: string,
  now: Date,
): Promise<{ failures: number; cancelled: boolean }> {
  // `o` is the row as it was before this statement (a self-join sees the old version).
  const { rows } = await client.query<{ proof_failures: number; cancelled: boolean }>(
    `UPDATE enrollment_codes c
        SET proof_failures = c.proof_failures + 1,
            superseded_at = CASE WHEN c.proof_failures + 1 >= $3 THEN coalesce(c.superseded_at, $2)
                                 ELSE c.superseded_at END
       FROM enrollment_codes o
      WHERE c.id = $1 AND o.id = c.id
      RETURNING c.proof_failures, (o.superseded_at IS NULL AND c.superseded_at IS NOT NULL) AS cancelled`,
    [codeId, now, PASSPHRASE_MAX_FAILURES],
  );
  const row = rows[0];
  if (row === undefined) throw new Error('recordProofFailure: unknown code');
  return { failures: row.proof_failures, cancelled: row.cancelled };
}

export interface IssuedCode {
  code: string; // XXXX-XXXX-XXXX, or XXXX-XXXX-XXXX-XXXX with a passphrase key
  expiresAt: Date;
  purpose: EnrollmentPurpose;
}

/**
 * Supersedes the principal's open codes and inserts a new one under the tier's keyed hash (v2):
 * 16 characters bound to `passphraseKeyId` when it is non-null, else 12. The caller has checked
 * that the principal exists, is active and fits the purpose (and that a key goes only with a voter
 * purpose), inside the same transaction, and chooses `ttlMs`.
 */
export async function insertEnrollmentCode(
  client: PoolClient,
  input: {
    principalId: string;
    purpose: EnrollmentPurpose;
    now: Date;
    ttlMs: number;
    hasher: EnrollmentCodeHasher;
    passphraseKeyId: string | null;
  },
): Promise<IssuedCode> {
  await supersedeOpenCodes(client, input.principalId, input.now);
  const chars = input.passphraseKeyId !== null ? LONG_ENROLLMENT_CODE_CHARS : ENROLLMENT_CODE_CHARS;
  const { display, codeHash } = newEnrollmentCode(input.hasher, chars);
  const expiresAt = new Date(input.now.getTime() + input.ttlMs);
  await client.query(
    `INSERT INTO enrollment_codes (id, principal_id, code_hash, purpose, created_at, expires_at,
       code_hash_version, passphrase_key_id)
     VALUES ($1, $2, $3, $4, $5, $6, 2, $7)`,
    [
      newId(),
      input.principalId,
      Buffer.from(codeHash),
      input.purpose,
      input.now,
      expiresAt,
      input.passphraseKeyId,
    ],
  );
  return { code: display, expiresAt, purpose: input.purpose };
}
