// Server-side WebAuthn challenges (spec 1.4): 32 random bytes, single use (consumed before the
// response is verified), short-lived, and bound to the flow and to what started the ceremony.
import type { PoolClient, Queryable } from '../db.js';
import { newChallenge, newId } from './tokens.js';

// 'voting_key' (Phase 4b): the per-election voting passkey ceremony at a county; bound to the
// session and the election, never to an alias.
export type ChallengeFlow = 'register' | 'login' | 'voting_key';

/** Expired challenges older than this are deleted opportunistically. */
export const CHALLENGE_RETENTION_MS = 3_600_000;

export interface ConsumedChallenge {
  id: string;
  flow: ChallengeFlow;
  challenge: Uint8Array;
  principalId: string | null;
  enrollmentCodeId: string | null;
  sessionId: string | null;
  electionId: string | null;
}

export async function deleteStaleChallenges(q: Queryable, now: Date): Promise<void> {
  await q.query('DELETE FROM webauthn_challenges WHERE expires_at < $1', [
    new Date(now.getTime() - CHALLENGE_RETENTION_MS),
  ]);
}

/**
 * Deletes the open (unused) register challenges started by this session or enrollment code, so
 * each holds at most one outstanding challenge: repeated options calls cannot grow the table or
 * stockpile live challenges.
 */
export async function deleteOpenRegisterChallenges(
  q: Queryable,
  startedBy: { sessionId: string } | { enrollmentCodeId: string },
): Promise<void> {
  const [column, id] =
    'sessionId' in startedBy
      ? ['session_id', startedBy.sessionId]
      : ['enrollment_code_id', startedBy.enrollmentCodeId];
  await q.query(
    `DELETE FROM webauthn_challenges WHERE ${column} = $1 AND flow = 'register' AND used_at IS NULL`,
    [id],
  );
}

/**
 * Deletes this session's open (unused) voting_key challenges, so a session holds at most one
 * outstanding voting-key ceremony.
 */
export async function deleteOpenVotingKeyChallenges(
  q: Queryable,
  sessionId: string,
): Promise<void> {
  await q.query(
    "DELETE FROM webauthn_challenges WHERE session_id = $1 AND flow = 'voting_key' AND used_at IS NULL",
    [sessionId],
  );
}

export interface NewChallengeInput {
  flow: ChallengeFlow;
  principalId?: string;
  enrollmentCodeId?: string;
  sessionId?: string;
  /** voting_key only (required there). */
  electionId?: string;
  now: Date;
  ttlMs: number;
}

export async function insertChallenge(
  client: PoolClient | Queryable,
  input: NewChallengeInput,
): Promise<{ id: string; challenge: Uint8Array }> {
  const id = newId();
  const challenge = newChallenge();
  await client.query(
    'INSERT INTO webauthn_challenges (id, flow, challenge, principal_id, enrollment_code_id, session_id, created_at, expires_at, election_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
    [
      id,
      input.flow,
      Buffer.from(challenge),
      input.principalId ?? null,
      input.enrollmentCodeId ?? null,
      input.sessionId ?? null,
      input.now,
      new Date(input.now.getTime() + input.ttlMs),
      input.electionId ?? null,
    ],
  );
  return { id, challenge };
}

/**
 * Marks the challenge used and returns it, or null when it is unknown, of another flow, already
 * used or expired. Runs as its own statement (autocommit) so the challenge stays consumed even
 * when the verification that follows fails.
 */
export async function consumeChallenge(
  q: Queryable,
  id: string,
  flow: ChallengeFlow,
  now: Date,
): Promise<ConsumedChallenge | null> {
  const { rows } = await q.query<{
    id: string;
    flow: string;
    challenge: Buffer;
    principal_id: string | null;
    enrollment_code_id: string | null;
    session_id: string | null;
    election_id: string | null;
  }>(
    `UPDATE webauthn_challenges SET used_at = $3
      WHERE id = $1 AND flow = $2 AND used_at IS NULL AND expires_at > $3
      RETURNING id, flow, challenge, principal_id, enrollment_code_id, session_id, election_id`,
    [id, flow, now],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    flow: row.flow as ChallengeFlow,
    challenge: Uint8Array.from(row.challenge),
    principalId: row.principal_id,
    enrollmentCodeId: row.enrollment_code_id,
    sessionId: row.session_id,
    electionId: row.election_id,
  };
}
