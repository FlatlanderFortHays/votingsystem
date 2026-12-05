// The contract between authn (createAuthService) and its consumers: county registration (voters
// and registrars) and federal's election routes (election admins). Auth runs at county and federal
// tiers only; each tier type's migrations restrict the roles and purposes its database accepts
// (county 0101: voter, registrar; federal 0302: admin). Types only.
import type { FastifyRequest } from 'fastify';
import type { EnrollmentPurpose, PrincipalRole } from '@vs/shared';
import type { PoolClient, Queryable } from '../db.js';
import type { TierExtension } from '../extension.js';
import type { TierIdentity } from '../identity.js';

export type { EnrollmentPurpose, PrincipalRole };

/** What writes a v2 (keyed) enrollment-code hash: the tier identity (DESIGN 6, 9). */
export type EnrollmentCodeHasher = Pick<TierIdentity, 'enrollmentCodeHash'>;

/** A code cancelled by the county itself after PASSPHRASE_MAX_FAILURES wrong passphrase proofs. */
export interface EnrollmentCodeCancelled {
  codeId: string;
  principalId: string;
  /** The passphrase key the code was bound to (the application that owns it records the event). */
  passphraseKeyId: string;
  reason: 'passphrase_failures';
  at: Date;
}

/** Optional callbacks a tier gives createAuthService (county: the application event). */
export interface AuthHooks {
  /**
   * Runs in the transaction that cancelled the code (committed with it), inside a savepoint: if it
   * throws, only its own writes are rolled back, an error is logged, and the failure count and the
   * cancellation still commit. It should not throw for a missing application. It may return a
   * function to run after the commit (e.g. a log line that must not claim a rolled-back write).
   */
  onEnrollmentCodeCancelled?(
    client: PoolClient,
    event: EnrollmentCodeCancelled,
  ): Promise<void | (() => void)>;
}

export interface SessionInfo {
  sessionId: string; // uuid
  principalId: string; // uuid
  role: PrincipalRole;
  countyId: string; // always ctx.tier.id (the tier id; 'federal' for an election admin)
  label: string;
  createdAt: Date;
  expiresAt: Date; // absolute expiry
  idleExpiresAt: Date;
}

export interface IssuedEnrollmentCode {
  // Display form XXXX-XXXX-XXXX, or XXXX-XXXX-XXXX-XXXX for a code bound to a passphrase key; the
  // only time it exists in clear.
  code: string;
  expiresAt: Date;
  purpose: EnrollmentPurpose;
}

export interface PrincipalSummary {
  activePasskeys: number;
  activeCodeExpiresAt: Date | null; // latest usable code (unused, unsuperseded, unexpired, attempts < 5)
}

/**
 * Implemented by createAuthService (authn); consumed by county registration and by federal's
 * election lifecycle routes.
 */
export interface AuthService {
  /** The authn HTTP routes (§9.1); register it on the county or federal app. */
  readonly extension: TierExtension;
  /**
   * Reads `Authorization: Bearer <token>`. Throws HttpError:
   *   401 'unauthenticated'  missing/malformed header, unknown token, disabled principal
   *   401 'session_expired'  revoked, idle-expired or absolutely expired
   *   403 'forbidden'        role not in `roles`, or session county != this tier
   * On success it refreshes last_seen_at when it is >= 60 s old.
   */
  requireSession(request: FastifyRequest, roles: readonly PrincipalRole[]): Promise<SessionInfo>;
  /** New principal at this tier (random user handle and label). Runs in the caller's transaction. */
  createPrincipal(
    client: PoolClient,
    input: { role: PrincipalRole },
  ): Promise<{ principalId: string }>;
  /**
   * Supersedes the principal's unused codes and issues a new one, stored under the tier's keyed
   * hash (v2). purpose 'initial' | 'recovery' need a voter; 'registrar_bootstrap' needs a
   * registrar; 'admin_bootstrap' needs an admin (ROLE_FOR_PURPOSE). Otherwise, or for an unknown /
   * disabled principal, it throws Error (a programming error, not an HTTP error).
   *
   * `passphraseKeyId` (voter purposes only; Error for a staff purpose): the code is a mailed letter
   * bound to that passphrase key: 16 characters, MAILED_CODE_TTL_MS (14 days), and enrolling needs
   * a proof of the passphrase. Absent or null: 12 characters, env.enrollmentCodeTtlMs, code alone.
   */
  issueEnrollmentCode(
    client: PoolClient,
    input: { principalId: string; purpose: EnrollmentPurpose; passphraseKeyId?: string | null },
  ): Promise<IssuedEnrollmentCode>;
  /**
   * Revokes every active passkey (one credential_revoke board entry if any were active), revokes all
   * the principal's sessions and supersedes its unused codes. Runs in the caller's transaction.
   */
  revokeAllPasskeys(
    client: PoolClient,
    input: { principalId: string; reason: 'recovery' | 'admin' },
  ): Promise<{ revoked: number }>;
  /**
   * Supersedes the principal's unused enrollment codes (none can start or finish a ceremony
   * afterwards), e.g. when its registration leaves 'registered'. Runs in the caller's transaction.
   */
  supersedeEnrollmentCodes(
    client: PoolClient,
    input: { principalId: string },
  ): Promise<{ superseded: number }>;
  /** One entry per requested id (zeros / null for unknown ids). */
  describePrincipals(
    q: Queryable,
    principalIds: readonly string[],
  ): Promise<Map<string, PrincipalSummary>>;
}
