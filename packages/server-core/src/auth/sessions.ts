// Sessions (spec 1.4, 10.3): an opaque 32-byte bearer token; only its tagged hash is stored.
// Idle expiry from last_seen_at, absolute expiry from creation; role and county scope checked on
// every request.
import type { PrincipalRole, SessionView } from '@vs/shared';
import type { PoolClient, Queryable } from '../db.js';
import { HttpError } from '../http.js';
import type { SessionInfo } from './contract.js';
import type { PrincipalRow } from './principals.js';
import { newId, newSessionToken, sessionTokenHashFromHeader } from './tokens.js';

/** last_seen_at is refreshed at most once per this interval. */
export const SESSION_TOUCH_MS = 60_000;

export interface SessionTimes {
  idleMs: number;
  absoluteMs: number;
}

export async function createSession(
  client: PoolClient,
  input: { principal: PrincipalRow; now: Date; times: SessionTimes },
): Promise<{ token: string; session: SessionInfo }> {
  const { token, tokenHash } = newSessionToken();
  const id = newId();
  const { principal, now } = input;
  const expiresAt = new Date(now.getTime() + input.times.absoluteMs);
  await client.query(
    'INSERT INTO sessions (token_hash, id, principal_id, role, county_id, created_at, last_seen_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $6, $7)',
    [Buffer.from(tokenHash), id, principal.id, principal.role, principal.countyId, now, expiresAt],
  );
  return {
    token,
    session: {
      sessionId: id,
      principalId: principal.id,
      role: principal.role,
      countyId: principal.countyId,
      label: principal.label,
      createdAt: now,
      expiresAt,
      idleExpiresAt: new Date(now.getTime() + input.times.idleMs),
    },
  };
}

interface SessionDbRow {
  id: string;
  principal_id: string;
  role: string;
  county_id: string;
  created_at: Date;
  last_seen_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
  principal_status: string;
  label: string;
}

export interface ResolveSessionInput {
  authorization: string | string[] | undefined;
  roles: readonly PrincipalRole[];
  tierId: string;
  now: Date;
  idleMs: number;
}

/** The checks of AuthService.requireSession, in the spec's order. */
export async function resolveSession(
  q: Queryable,
  input: ResolveSessionInput,
): Promise<SessionInfo> {
  const tokenHash = sessionTokenHashFromHeader(input.authorization);
  if (tokenHash === null) {
    throw new HttpError(401, 'unauthenticated', 'a valid bearer session token is required');
  }
  const { rows } = await q.query<SessionDbRow>(
    `SELECT s.id, s.principal_id, s.role, s.county_id, s.created_at, s.last_seen_at, s.expires_at,
            s.revoked_at, p.status AS principal_status, p.label
       FROM sessions s JOIN principals p ON p.id = s.principal_id
      WHERE s.token_hash = $1`,
    [Buffer.from(tokenHash)],
  );
  const row = rows[0];
  if (!row || row.principal_status !== 'active') {
    throw new HttpError(401, 'unauthenticated', 'unknown session');
  }
  const now = input.now.getTime();
  if (
    row.revoked_at !== null ||
    now >= row.expires_at.getTime() ||
    now >= row.last_seen_at.getTime() + input.idleMs
  ) {
    throw new HttpError(401, 'session_expired', 'the session has ended; log in again');
  }
  const role = row.role as PrincipalRole;
  if (!input.roles.includes(role) || row.county_id !== input.tierId) {
    throw new HttpError(403, 'forbidden', 'this session may not use this endpoint');
  }
  let lastSeen = row.last_seen_at;
  if (now - lastSeen.getTime() >= SESSION_TOUCH_MS) {
    await q.query(
      'UPDATE sessions SET last_seen_at = $2 WHERE id = $1 AND last_seen_at < $2 AND revoked_at IS NULL',
      [row.id, input.now],
    );
    lastSeen = input.now;
  }
  return {
    sessionId: row.id,
    principalId: row.principal_id,
    role,
    countyId: row.county_id,
    label: row.label,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    idleExpiresAt: new Date(lastSeen.getTime() + input.idleMs),
  };
}

/**
 * Whether the session is still live (not revoked, not idle- or absolutely expired) and belongs to
 * the principal. Locks the session row FOR SHARE until the caller's transaction ends. Callers lock
 * the principal first: recovery (revokeAllPasskeys) revokes sessions under that same lock, so a
 * check made under it cannot miss a recovery that committed while the caller waited.
 */
export async function sessionStillValid(
  client: PoolClient,
  input: { sessionId: string; principalId: string; now: Date; idleMs: number },
): Promise<boolean> {
  const { rows } = await client.query<{
    last_seen_at: Date;
    expires_at: Date;
    revoked_at: Date | null;
  }>(
    `SELECT last_seen_at, expires_at, revoked_at FROM sessions
      WHERE id = $1 AND principal_id = $2 FOR SHARE`,
    [input.sessionId, input.principalId],
  );
  const row = rows[0];
  if (!row || row.revoked_at !== null) return false;
  const now = input.now.getTime();
  return now < row.expires_at.getTime() && now < row.last_seen_at.getTime() + input.idleMs;
}

export async function revokeSession(q: Queryable, sessionId: string, now: Date): Promise<void> {
  await q.query('UPDATE sessions SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL', [
    sessionId,
    now,
  ]);
}

export async function revokePrincipalSessions(
  client: PoolClient,
  principalId: string,
  now: Date,
): Promise<number> {
  const result = await client.query(
    'UPDATE sessions SET revoked_at = $2 WHERE principal_id = $1 AND revoked_at IS NULL',
    [principalId, now],
  );
  return result.rowCount ?? 0;
}

export function sessionView(s: SessionInfo): SessionView {
  return {
    role: s.role,
    countyId: s.countyId,
    label: s.label,
    createdAt: s.createdAt.toISOString(),
    expiresAt: s.expiresAt.toISOString(),
    idleExpiresAt: s.idleExpiresAt.toISOString(),
  };
}
