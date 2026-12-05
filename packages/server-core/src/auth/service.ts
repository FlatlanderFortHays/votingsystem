// createAuthService: the AuthService a county tier hands to its registration routes (contract.ts),
// plus the authn HTTP routes as a TierExtension.
import type { FastifyRequest } from 'fastify';
import type { EnrollmentPurpose, PrincipalRole } from '@vs/shared';
import type { PoolClient, Queryable } from '../db.js';
import type { TierContext } from '../extension.js';
import type {
  AuthHooks,
  AuthService,
  IssuedEnrollmentCode,
  PrincipalSummary,
  SessionInfo,
} from './contract.js';
import {
  ENROLLMENT_CODE_MAX_ATTEMPTS,
  insertEnrollmentCode,
  MAILED_CODE_TTL_MS,
  ROLE_FOR_PURPOSE,
  supersedeOpenCodes,
} from './enrollment-codes.js';
import { insertPrincipal, isUuid, loadPrincipal } from './principals.js';
import { createAuthRoutes } from './routes.js';
import { resolveSession, revokePrincipalSessions } from './sessions.js';

/**
 * `hooks` (optional): the tier's callbacks, e.g. the county's application event when a code is
 * cancelled after too many wrong passphrases. Federal passes none.
 */
export function createAuthService(ctx: TierContext, hooks: AuthHooks = {}): AuthService {
  async function requireSession(
    request: FastifyRequest,
    roles: readonly PrincipalRole[],
  ): Promise<SessionInfo> {
    return resolveSession(ctx.pool, {
      authorization: request.headers.authorization,
      roles,
      tierId: ctx.tier.id,
      now: ctx.now(),
      idleMs: ctx.env.sessionIdleMs,
    });
  }

  async function createPrincipal(
    client: PoolClient,
    input: { role: PrincipalRole },
  ): Promise<{ principalId: string }> {
    const row = await insertPrincipal(client, { countyId: ctx.tier.id, role: input.role });
    return { principalId: row.id };
  }

  async function issueEnrollmentCode(
    client: PoolClient,
    input: { principalId: string; purpose: EnrollmentPurpose; passphraseKeyId?: string | null },
  ): Promise<IssuedEnrollmentCode> {
    const requiredRole = ROLE_FOR_PURPOSE[input.purpose];
    if (requiredRole === undefined) throw new Error(`unknown enrollment purpose ${input.purpose}`);
    const passphraseKeyId = input.passphraseKeyId ?? null;
    if (passphraseKeyId !== null && input.purpose !== 'initial' && input.purpose !== 'recovery') {
      throw new Error(`issueEnrollmentCode: a ${input.purpose} code cannot need a passphrase`);
    }
    const principal = await loadPrincipal(client, input.principalId, true);
    if (!principal || principal.countyId !== ctx.tier.id) {
      throw new Error('issueEnrollmentCode: unknown principal');
    }
    if (principal.status !== 'active') throw new Error('issueEnrollmentCode: principal disabled');
    if (principal.role !== requiredRole) {
      throw new Error(
        `issueEnrollmentCode: a ${input.purpose} code needs a ${requiredRole}, not a ${principal.role}`,
      );
    }
    // With a passphrase key the code is a mailed letter (16 characters, 14 days); without one it
    // is handed over (12 characters, env.enrollmentCodeTtlMs). Both are stored keyed (v2).
    return insertEnrollmentCode(client, {
      principalId: principal.id,
      purpose: input.purpose,
      now: ctx.now(),
      ttlMs: passphraseKeyId !== null ? MAILED_CODE_TTL_MS : ctx.env.enrollmentCodeTtlMs,
      hasher: ctx.identity,
      passphraseKeyId,
    });
  }

  async function revokeAllPasskeys(
    client: PoolClient,
    input: { principalId: string; reason: 'recovery' | 'admin' },
  ): Promise<{ revoked: number }> {
    const principal = await loadPrincipal(client, input.principalId, true);
    if (!principal || principal.countyId !== ctx.tier.id) {
      throw new Error('revokeAllPasskeys: unknown principal');
    }
    const now = ctx.now();
    const { rows } = await client.query<{ credential_id: string }>(
      "SELECT credential_id FROM passkeys WHERE principal_id = $1 AND status = 'active' FOR UPDATE",
      [principal.id],
    );
    const revoked = rows.length;
    if (revoked > 0) {
      const entry = await ctx.board.append(client, 'credential_revoke', {
        countyId: ctx.tier.id,
        role: principal.role,
        reason: input.reason,
        credentials: revoked,
      });
      await client.query(
        `UPDATE passkeys SET status = 'revoked', revoked_at = $2, revoke_reason = $3, revoke_board_seq = $4
          WHERE principal_id = $1 AND status = 'active'`,
        [principal.id, now, input.reason, entry.seq],
      );
    }
    await revokePrincipalSessions(client, principal.id, now);
    await supersedeOpenCodes(client, principal.id, now);
    return { revoked };
  }

  async function supersedeEnrollmentCodes(
    client: PoolClient,
    input: { principalId: string },
  ): Promise<{ superseded: number }> {
    // Lock order: principal first (as issueEnrollmentCode, revokeAllPasskeys and the ceremonies).
    const principal = await loadPrincipal(client, input.principalId, true);
    if (!principal || principal.countyId !== ctx.tier.id) {
      throw new Error('supersedeEnrollmentCodes: unknown principal');
    }
    return { superseded: await supersedeOpenCodes(client, principal.id, ctx.now()) };
  }

  async function describePrincipals(
    q: Queryable,
    principalIds: readonly string[],
  ): Promise<Map<string, PrincipalSummary>> {
    const out = new Map<string, PrincipalSummary>();
    for (const id of principalIds) out.set(id, { activePasskeys: 0, activeCodeExpiresAt: null });
    const ids = [...new Set(principalIds.filter(isUuid))];
    if (ids.length === 0) return out;
    const { rows } = await q.query<{
      id: string;
      active_passkeys: number;
      code_expires_at: Date | null;
    }>(
      `SELECT p.id,
              (SELECT count(*)::int FROM passkeys k
                WHERE k.principal_id = p.id AND k.status = 'active') AS active_passkeys,
              (SELECT max(c.expires_at) FROM enrollment_codes c
                WHERE c.principal_id = p.id AND c.used_at IS NULL AND c.superseded_at IS NULL
                  AND c.expires_at > $2 AND c.attempts < $3) AS code_expires_at
         FROM principals p
        WHERE p.id = ANY($1::uuid[])`,
      [ids, ctx.now(), ENROLLMENT_CODE_MAX_ATTEMPTS],
    );
    for (const row of rows) {
      out.set(row.id, {
        activePasskeys: row.active_passkeys,
        activeCodeExpiresAt: row.code_expires_at,
      });
    }
    return out;
  }

  return {
    extension: createAuthRoutes(ctx, requireSession, hooks),
    requireSession,
    createPrincipal,
    issueEnrollmentCode,
    revokeAllPasskeys,
    supersedeEnrollmentCodes,
    describePrincipals,
  };
}
