// Passphrase keys (DESIGN 5, 6): the public half of an Ed25519 key the voter's browser derived from
// a passphrase (Argon2id), with its salt and parameters, stored with the application. Never the
// passphrase, never the key's secret half. Append-only (0010); state and federal have the table
// unused. The salt is released only to the holder of a valid, usable code (the challenge route).
import { b64uToBytes, bytesToB64u } from '@vs/crypto/ledger';
import { PASSPHRASE_SALT_BYTES, type PassphraseKdf } from '@vs/shared';
import type { PoolClient, Queryable } from '../db.js';
import { newId } from './tokens.js';

export interface StoredPassphraseKey {
  id: string;
  publicKey: Uint8Array; // 32 bytes
  salt: Uint8Array; // 16 bytes
  kdf: PassphraseKdf; // the parameters with the salt as b64u, as the browser sent them
}

interface KeyDbRow {
  id: string;
  public_key: Buffer;
  salt: Buffer;
  kdf: string;
  kdf_version: number;
  memory_kib: number;
  iterations: number;
  parallelism: number;
}

/**
 * Inserts one key and returns its new id. The caller has checked the public key
 * (isValidPassphrasePublicKey) and the parameters (PassphraseKdfSchema bounds; the table's CHECKs
 * repeat them).
 */
export async function insertPassphraseKey(
  client: PoolClient,
  input: { publicKey: Uint8Array; kdf: PassphraseKdf; now: Date },
): Promise<string> {
  if (input.publicKey.length !== 32) throw new RangeError('passphrase public key must be 32 bytes');
  const salt = b64uToBytes(input.kdf.salt, PASSPHRASE_SALT_BYTES);
  const id = newId();
  await client.query(
    `INSERT INTO passphrase_keys (id, public_key, salt, kdf, kdf_version, memory_kib, iterations,
       parallelism, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      id,
      Buffer.from(input.publicKey),
      Buffer.from(salt),
      input.kdf.algorithm,
      input.kdf.version,
      input.kdf.memoryKiB,
      input.kdf.iterations,
      input.kdf.parallelism,
      input.now,
    ],
  );
  return id;
}

export async function loadPassphraseKey(
  q: Queryable,
  id: string,
): Promise<StoredPassphraseKey | null> {
  const { rows } = await q.query<KeyDbRow>(
    `SELECT id, public_key, salt, kdf, kdf_version, memory_kib, iterations, parallelism
       FROM passphrase_keys WHERE id = $1`,
    [id],
  );
  const row = rows[0];
  if (row === undefined) return null;
  const salt = Uint8Array.from(row.salt);
  return {
    id: row.id,
    publicKey: Uint8Array.from(row.public_key),
    salt,
    kdf: {
      algorithm: row.kdf as PassphraseKdf['algorithm'],
      version: row.kdf_version as PassphraseKdf['version'],
      memoryKiB: row.memory_kib,
      iterations: row.iterations,
      parallelism: row.parallelism as PassphraseKdf['parallelism'],
      salt: bytesToB64u(salt),
    },
  };
}
