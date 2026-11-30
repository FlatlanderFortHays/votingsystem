// Stored passkeys (public keys only). Counters are stored for the record, never enforced.
import type { PasskeyView } from '@vs/shared';
import type { PoolClient, Queryable } from '../db.js';
import type { VerifiedCredential } from './webauthn.js';

export const MAX_ACTIVE_PASSKEYS = 10;

export interface ActivePasskey {
  credentialId: string;
  transports: string[];
}

export async function listActivePasskeys(
  q: Queryable,
  principalId: string,
  lock = false,
): Promise<ActivePasskey[]> {
  const { rows } = await q.query<{ credential_id: string; transports: string[] }>(
    `SELECT credential_id, transports FROM passkeys
      WHERE principal_id = $1 AND status = 'active'
      ORDER BY created_at, credential_id${lock ? ' FOR UPDATE' : ''}`,
    [principalId],
  );
  return rows.map((r) => ({ credentialId: r.credential_id, transports: r.transports }));
}

export async function passkeyExists(q: Queryable, credentialId: string): Promise<boolean> {
  const { rows } = await q.query('SELECT 1 FROM passkeys WHERE credential_id = $1', [credentialId]);
  return rows.length > 0;
}

export async function insertPasskey(
  client: PoolClient,
  input: { principalId: string; credential: VerifiedCredential; now: Date; boardSeq: number },
): Promise<void> {
  const c = input.credential;
  await client.query(
    `INSERT INTO passkeys (credential_id, principal_id, public_key, algorithm, sign_count, transports,
       device_type, backed_up, aaguid, created_at, enroll_board_seq)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      c.credentialId,
      input.principalId,
      Buffer.from(c.publicKey),
      c.algorithm,
      c.counter,
      c.transports,
      c.deviceType,
      c.backedUp,
      c.aaguid,
      input.now,
      input.boardSeq,
    ],
  );
}

export interface PasskeyForLogin {
  credentialId: string;
  publicKey: Uint8Array;
  transports: string[];
  status: 'active' | 'revoked';
  principalId: string;
}

export async function findPasskeyForLogin(
  q: Queryable,
  credentialId: string,
): Promise<PasskeyForLogin | null> {
  const { rows } = await q.query<{
    credential_id: string;
    public_key: Buffer;
    transports: string[];
    status: string;
    principal_id: string;
  }>(
    'SELECT credential_id, public_key, transports, status, principal_id FROM passkeys WHERE credential_id = $1',
    [credentialId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    credentialId: row.credential_id,
    publicKey: Uint8Array.from(row.public_key),
    transports: row.transports,
    status: row.status as 'active' | 'revoked',
    principalId: row.principal_id,
  };
}

/** Records a successful assertion; false when the passkey was revoked in the meantime. */
export async function recordPasskeyUse(
  client: PoolClient,
  credentialId: string,
  counter: number,
  now: Date,
): Promise<boolean> {
  const result = await client.query(
    "UPDATE passkeys SET sign_count = $2, last_used_at = $3 WHERE credential_id = $1 AND status = 'active'",
    [credentialId, counter, now],
  );
  return result.rowCount === 1;
}

export async function listPasskeyViews(q: Queryable, principalId: string): Promise<PasskeyView[]> {
  const { rows } = await q.query<{
    credential_id: string;
    created_at: Date;
    last_used_at: Date | null;
    device_type: string;
    backed_up: boolean;
    transports: string[];
  }>(
    `SELECT credential_id, created_at, last_used_at, device_type, backed_up, transports
       FROM passkeys WHERE principal_id = $1 AND status = 'active'
      ORDER BY created_at, credential_id`,
    [principalId],
  );
  return rows.map((r) => ({
    credentialId: r.credential_id,
    createdAt: r.created_at.toISOString(),
    lastUsedAt: r.last_used_at === null ? null : r.last_used_at.toISOString(),
    deviceType: r.device_type as 'singleDevice' | 'multiDevice',
    backedUp: r.backed_up,
    transports: r.transports,
  }));
}
