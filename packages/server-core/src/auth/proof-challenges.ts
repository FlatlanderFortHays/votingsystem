// One-time challenges for the enrollment passphrase proof (DESIGN 6): 32 random bytes, stored only
// as a tagged hash, PASSPHRASE_CHALLENGE_TTL_MS (120 s), bound to one enrollment code, at most one
// open per code, single use. Every caller holds the code row's lock (principal, then code, then the
// challenge: the lock order everywhere), so issuing and spending never interleave for one code.
import { equalBytes, randomBytes } from '@vs/crypto/ledger';
import { PASSPHRASE_CHALLENGE_TTL_MS } from '@vs/shared';
import type { PoolClient } from '../db.js';
import { CHALLENGE_RETENTION_MS } from './challenges.js';
import { hashProofChallenge, newId } from './tokens.js';

const PROOF_CHALLENGE_BYTES = 32;

export interface IssuedProofChallenge {
  id: string;
  challenge: Uint8Array; // in clear only in the answer that issues it
  expiresAt: Date;
}

/**
 * Deletes expired challenges older than an hour (any code) and this code's open ones, then inserts
 * a fresh one. `expiresAt` is computed in JS from `now` (never SQL now()), so its milliseconds
 * round-trip exactly into the signed payload.
 */
export async function issueProofChallenge(
  client: PoolClient,
  input: { codeId: string; now: Date },
): Promise<IssuedProofChallenge> {
  await client.query('DELETE FROM enrollment_proof_challenges WHERE expires_at < $1', [
    new Date(input.now.getTime() - CHALLENGE_RETENTION_MS),
  ]);
  await client.query(
    'DELETE FROM enrollment_proof_challenges WHERE enrollment_code_id = $1 AND used_at IS NULL',
    [input.codeId],
  );
  const id = newId();
  const challenge = randomBytes(PROOF_CHALLENGE_BYTES);
  const expiresAt = new Date(input.now.getTime() + PASSPHRASE_CHALLENGE_TTL_MS);
  await client.query(
    `INSERT INTO enrollment_proof_challenges (id, enrollment_code_id, challenge_hash, created_at,
       expires_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [id, input.codeId, Buffer.from(hashProofChallenge(challenge)), input.now, expiresAt],
  );
  return { id, challenge, expiresAt };
}

/**
 * Spends a challenge of this code. Null when it is unknown or belongs to another code (that row is
 * not touched), already used or expired. Otherwise it is marked used, and the answer is null when
 * the presented bytes do not hash to the stored hash, else its expiry (part of the signed payload).
 */
export async function spendProofChallenge(
  client: PoolClient,
  input: { id: string; codeId: string; challenge: Uint8Array; now: Date },
): Promise<{ expiresAt: Date } | null> {
  // Matched on the code too, so another code's row is neither touched nor locked.
  const { rows } = await client.query<{
    challenge_hash: Buffer;
    expires_at: Date;
    used_at: Date | null;
  }>(
    `SELECT challenge_hash, expires_at, used_at FROM enrollment_proof_challenges
      WHERE id = $1 AND enrollment_code_id = $2 FOR UPDATE`,
    [input.id, input.codeId],
  );
  const row = rows[0];
  if (row === undefined) return null;
  if (row.used_at !== null || row.expires_at.getTime() <= input.now.getTime()) return null;
  await client.query('UPDATE enrollment_proof_challenges SET used_at = $2 WHERE id = $1', [
    input.id,
    input.now,
  ]);
  const matches =
    input.challenge.length === PROOF_CHALLENGE_BYTES &&
    equalBytes(hashProofChallenge(input.challenge), Uint8Array.from(row.challenge_hash));
  return matches ? { expiresAt: row.expires_at } : null;
}
