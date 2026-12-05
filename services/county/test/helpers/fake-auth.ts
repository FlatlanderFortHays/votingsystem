// A test AuthService without WebAuthn (spec 11.10). Sessions are `Authorization: Bearer
// fake-<role>-<principalId>`; principals, codes and passkeys are real rows (the FKs need them), so
// describePrincipals / revokeAllPasskeys behave like the real thing on the real tables. Codes are
// stored like the real ones: under the tier's keyed hash (v2), 16 characters and 14 days when bound
// to a passphrase key (DESIGN 6).
import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { bytesToB64u, randomBytes } from '@vs/crypto/ledger';
import {
  HttpError,
  withTransaction,
  type AuthService,
  type IssuedEnrollmentCode,
  type PoolClient,
  type PrincipalSummary,
  type Queryable,
  type SessionInfo,
  type TierContext,
} from '@vs/server-core';
import { MAILED_CODE_TTL_MS } from '@vs/server-core/auth';
import {
  crockfordFromRandomBytes,
  ENROLLMENT_CODE_CHARS,
  formatEnrollmentCode,
  LONG_ENROLLMENT_CODE_CHARS,
  type EnrollmentPurpose,
  type PrincipalRole,
} from '@vs/shared';

const FAKE_RE = /^Bearer fake-(voter|registrar)-([0-9a-f-]{36})$/;

export interface FakeAuth extends AuthService {
  /** The Authorization header value for a principal. */
  header(role: PrincipalRole, principalId: string): string;
  /** A registrar principal (at another county if `countyId` is given) and its header. */
  createRegistrar(countyId?: string): Promise<{ principalId: string; authorization: string }>;
  /** An active passkey row (with its credential_enroll board entry) for a principal. */
  addPasskey(principalId: string): Promise<string>;
  /** Makes every later requireSession for this principal fail with session_expired. */
  expire(principalId: string): void;
}

export function createFakeAuth(ctx: TierContext): FakeAuth {
  const expired = new Set<string>();

  const insertPrincipal = async (
    q: Queryable,
    role: PrincipalRole,
    countyId: string,
  ): Promise<string> => {
    const id = randomUUID();
    await q.query(
      'INSERT INTO principals (id, role, county_id, user_handle, label) VALUES ($1, $2, $3, $4, $5)',
      [
        id,
        role,
        countyId,
        Buffer.from(randomBytes(32)),
        `${countyId}-${role}-${crockfordFromRandomBytes(randomBytes(8)).toLowerCase()}`,
      ],
    );
    return id;
  };

  const roleOf = async (
    q: Queryable,
    principalId: string,
  ): Promise<{ role: PrincipalRole; status: string } | null> => {
    const { rows } = await q.query<{ role: PrincipalRole; status: string }>(
      'SELECT role, status FROM principals WHERE id = $1',
      [principalId],
    );
    return rows[0] ?? null;
  };

  const auth: FakeAuth = {
    extension: { name: 'fake-auth', register: () => undefined },

    async requireSession(
      request: FastifyRequest,
      roles: readonly PrincipalRole[],
    ): Promise<SessionInfo> {
      const header = request.headers.authorization;
      const m = typeof header === 'string' ? FAKE_RE.exec(header) : null;
      if (m === null) throw new HttpError(401, 'unauthenticated');
      const role = m[1] as PrincipalRole;
      const principalId = m[2] as string;
      const { rows } = await ctx.pool.query<{
        role: PrincipalRole;
        county_id: string;
        status: string;
        label: string;
      }>('SELECT role, county_id, status, label FROM principals WHERE id = $1', [principalId]);
      const p = rows[0];
      if (p === undefined || p.status !== 'active' || p.role !== role) {
        throw new HttpError(401, 'unauthenticated');
      }
      if (expired.has(principalId)) throw new HttpError(401, 'session_expired');
      if (!roles.includes(p.role) || p.county_id !== ctx.tier.id) {
        throw new HttpError(403, 'forbidden');
      }
      const now = ctx.now();
      return {
        sessionId: randomUUID(),
        principalId,
        role: p.role,
        countyId: p.county_id,
        label: p.label,
        createdAt: now,
        expiresAt: new Date(now.getTime() + ctx.env.sessionAbsoluteMs),
        idleExpiresAt: new Date(now.getTime() + ctx.env.sessionIdleMs),
      };
    },

    async createPrincipal(client: PoolClient, input: { role: PrincipalRole }) {
      return { principalId: await insertPrincipal(client, input.role, ctx.tier.id) };
    },

    async issueEnrollmentCode(
      client: PoolClient,
      input: { principalId: string; purpose: EnrollmentPurpose; passphraseKeyId?: string | null },
    ): Promise<IssuedEnrollmentCode> {
      const p = await roleOf(client, input.principalId);
      if (p === null || p.status !== 'active') throw new Error('unknown or disabled principal');
      const needed: PrincipalRole = input.purpose === 'registrar_bootstrap' ? 'registrar' : 'voter';
      if (p.role !== needed) throw new Error(`purpose ${input.purpose} needs a ${needed}`);
      const keyId = input.passphraseKeyId ?? null;
      if (keyId !== null && needed !== 'voter')
        throw new Error('a staff code cannot need a passphrase');
      const now = ctx.now();
      await client.query(
        `UPDATE enrollment_codes SET superseded_at = $2
         WHERE principal_id = $1 AND used_at IS NULL AND superseded_at IS NULL`,
        [input.principalId, now],
      );
      const canonical = crockfordFromRandomBytes(
        randomBytes(keyId !== null ? LONG_ENROLLMENT_CODE_CHARS : ENROLLMENT_CODE_CHARS),
      );
      const expiresAt = new Date(
        now.getTime() + (keyId !== null ? MAILED_CODE_TTL_MS : ctx.env.enrollmentCodeTtlMs),
      );
      await client.query(
        `INSERT INTO enrollment_codes (id, principal_id, code_hash, purpose, created_at, expires_at,
           code_hash_version, passphrase_key_id)
         VALUES ($1, $2, $3, $4, $5, $6, 2, $7)`,
        [
          randomUUID(),
          input.principalId,
          Buffer.from(ctx.identity.enrollmentCodeHash(canonical)),
          input.purpose,
          now,
          expiresAt,
          keyId,
        ],
      );
      return { code: formatEnrollmentCode(canonical), expiresAt, purpose: input.purpose };
    },

    async revokeAllPasskeys(
      client: PoolClient,
      input: { principalId: string; reason: 'recovery' | 'admin' },
    ) {
      const p = await roleOf(client, input.principalId);
      if (p === null) throw new Error('unknown principal');
      const now = ctx.now();
      const { rows } = await client.query<{ credential_id: string }>(
        `SELECT credential_id FROM passkeys WHERE principal_id = $1 AND status = 'active'
         FOR UPDATE`,
        [input.principalId],
      );
      if (rows.length > 0) {
        const entry = await ctx.board.append(client, 'credential_revoke', {
          countyId: ctx.tier.id,
          role: p.role,
          reason: input.reason,
          credentials: rows.length,
        });
        await client.query(
          `UPDATE passkeys SET status = 'revoked', revoked_at = $2, revoke_reason = $3,
             revoke_board_seq = $4
           WHERE principal_id = $1 AND status = 'active'`,
          [input.principalId, now, input.reason, entry.seq],
        );
      }
      await client.query(
        'UPDATE sessions SET revoked_at = $2 WHERE principal_id = $1 AND revoked_at IS NULL',
        [input.principalId, now],
      );
      await client.query(
        `UPDATE enrollment_codes SET superseded_at = $2
         WHERE principal_id = $1 AND used_at IS NULL AND superseded_at IS NULL`,
        [input.principalId, now],
      );
      return { revoked: rows.length };
    },

    async supersedeEnrollmentCodes(client: PoolClient, input: { principalId: string }) {
      if ((await roleOf(client, input.principalId)) === null) throw new Error('unknown principal');
      const result = await client.query(
        `UPDATE enrollment_codes SET superseded_at = $2
         WHERE principal_id = $1 AND used_at IS NULL AND superseded_at IS NULL`,
        [input.principalId, ctx.now()],
      );
      return { superseded: result.rowCount ?? 0 };
    },

    async describePrincipals(q: Queryable, principalIds: readonly string[]) {
      const out = new Map<string, PrincipalSummary>();
      for (const id of principalIds) out.set(id, { activePasskeys: 0, activeCodeExpiresAt: null });
      if (principalIds.length === 0) return out;
      const { rows } = await q.query<{ id: string; n: string; exp: Date | null }>(
        `SELECT p.id,
           (SELECT count(*) FROM passkeys k WHERE k.principal_id = p.id AND k.status = 'active') AS n,
           (SELECT max(c.expires_at) FROM enrollment_codes c
             WHERE c.principal_id = p.id AND c.used_at IS NULL AND c.superseded_at IS NULL
               AND c.expires_at > $2 AND c.attempts < 5) AS exp
         FROM principals p WHERE p.id = ANY($1::uuid[])`,
        [[...principalIds], ctx.now()],
      );
      for (const r of rows)
        out.set(r.id, { activePasskeys: Number(r.n), activeCodeExpiresAt: r.exp });
      return out;
    },

    header(role, principalId) {
      return `Bearer fake-${role}-${principalId}`;
    },

    async createRegistrar(countyId = ctx.tier.id) {
      const principalId = await insertPrincipal(ctx.pool, 'registrar', countyId);
      return { principalId, authorization: auth.header('registrar', principalId) };
    },

    async addPasskey(principalId) {
      return withTransaction(ctx.pool, async (client) => {
        const p = await roleOf(client, principalId);
        if (p === null) throw new Error('unknown principal');
        const entry = await ctx.board.append(client, 'credential_enroll', {
          countyId: ctx.tier.id,
          role: p.role,
          via: 'enrollment_code',
        });
        const credentialId = bytesToB64u(randomBytes(32));
        await client.query(
          `INSERT INTO passkeys (credential_id, principal_id, public_key, algorithm, device_type,
             backed_up, aaguid, created_at, enroll_board_seq)
           VALUES ($1, $2, $3, -7, 'multiDevice', true, $4, $5, $6)`,
          [
            credentialId,
            principalId,
            Buffer.from(randomBytes(77)),
            '00000000-0000-0000-0000-000000000000',
            ctx.now(),
            entry.seq,
          ],
        );
        return credentialId;
      });
    },

    expire(principalId) {
      expired.add(principalId);
    },
  };
  return auth;
}
