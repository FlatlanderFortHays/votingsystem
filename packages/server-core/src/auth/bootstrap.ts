// The first registrar of a county and the first election admin at federal (spec 10.3; Phase 3
// spec 12.1): a principal plus a one-time bootstrap enrollment code. Needs only a pool, so the
// admin CLI can call it without starting the tier; the database must already be bound to that tier
// (the tier service binds it on its first start). Further registrars or admins are added the same
// way: each run creates one more principal.
//
// The code is stored under the tier's keyed hash (DESIGN 6), so every caller passes the tier's
// identity as `codeHasher` (the admin CLI and the demo load it from keys/ or TIER_SIGNING_KEY_<ID>,
// as the launcher does). Bootstrap codes stay 12 characters, without a passphrase.
import { withTransaction, pgErrorCode, type Pool, type Queryable } from '../db.js';
import type { EnrollmentCodeHasher } from './contract.js';
import { insertEnrollmentCode } from './enrollment-codes.js';
import { insertPrincipal } from './principals.js';

export interface BootstrapResult {
  principalId: string;
  code: string; // display form XXXX-XXXX-XXXX: the only time it exists in clear
  expiresAt: Date;
}

interface TierBinding {
  tierId: string;
  kind: string;
}

/** The tier_info row; `unbound()` if the migrations never ran (no tier_info table). */
async function readBinding(q: Queryable, unbound: () => Error): Promise<TierBinding | null> {
  try {
    const { rows } = await q.query<{ tier_id: string; tier_kind: string }>(
      'SELECT tier_id, tier_kind FROM tier_info WHERE id = 1',
    );
    const row = rows[0];
    return row ? { tierId: row.tier_id, kind: row.tier_kind } : null;
  } catch (error) {
    // No tier_info table: migrations never ran, so the tier never started.
    if (pgErrorCode(error) === '42P01') throw unbound();
    throw error;
  }
}

/**
 * One transaction: check the binding, insert the principal, issue its bootstrap code. `tierId`
 * null accepts whatever id the database is bound to (federal: there is exactly one federal tier).
 */
async function bootstrap(
  pool: Pool,
  spec: {
    tierId: string | null;
    kind: 'county' | 'federal';
    role: 'registrar' | 'admin';
    purpose: 'registrar_bootstrap' | 'admin_bootstrap';
    unbound: () => Error;
    codeTtlMs: number;
    now: (() => Date) | undefined;
    codeHasher: EnrollmentCodeHasher;
  },
): Promise<BootstrapResult> {
  const now = (spec.now ?? ((): Date => new Date()))();
  return withTransaction(pool, async (client) => {
    const bound = await readBinding(client, spec.unbound);
    if (
      bound === null ||
      bound.kind !== spec.kind ||
      (spec.tierId !== null && bound.tierId !== spec.tierId)
    ) {
      throw spec.unbound();
    }
    // The principal's tier id is the bound id: what the tier's resolveSession compares against.
    const principal = await insertPrincipal(client, { countyId: bound.tierId, role: spec.role });
    const issued = await insertEnrollmentCode(client, {
      principalId: principal.id,
      purpose: spec.purpose,
      now,
      ttlMs: spec.codeTtlMs,
      hasher: spec.codeHasher,
      passphraseKeyId: null,
    });
    return { principalId: principal.id, code: issued.code, expiresAt: issued.expiresAt };
  });
}

/** Unchanged behaviour: a registrar + registrar_bootstrap code at a county-bound database. */
export async function bootstrapRegistrar(
  pool: Pool,
  input: {
    countyId: string;
    codeTtlMs: number;
    now?: () => Date;
    codeHasher: EnrollmentCodeHasher;
  },
): Promise<BootstrapResult> {
  return bootstrap(pool, {
    tierId: input.countyId,
    kind: 'county',
    role: 'registrar',
    purpose: 'registrar_bootstrap',
    unbound: () =>
      new Error(`database is not bound to county ${input.countyId}; start the tier once first`),
    codeTtlMs: input.codeTtlMs,
    now: input.now,
    codeHasher: input.codeHasher,
  });
}

/** An election admin + admin_bootstrap code at the federal-bound database (tier_kind 'federal'). */
export async function bootstrapAdmin(
  pool: Pool,
  input: { codeTtlMs: number; now?: () => Date; codeHasher: EnrollmentCodeHasher },
): Promise<BootstrapResult> {
  return bootstrap(pool, {
    tierId: null,
    kind: 'federal',
    role: 'admin',
    purpose: 'admin_bootstrap',
    unbound: () =>
      new Error('database is not bound to the federal tier; start the tier once first'),
    codeTtlMs: input.codeTtlMs,
    now: input.now,
    codeHasher: input.codeHasher,
  });
}

/** Dispatch on the bound tier: county -> registrar, federal -> admin; state or unbound -> Error. */
export async function bootstrapPrincipal(
  pool: Pool,
  input: { tierId: string; codeTtlMs: number; now?: () => Date; codeHasher: EnrollmentCodeHasher },
): Promise<BootstrapResult & { role: 'registrar' | 'admin' }> {
  const unbound = (): Error =>
    new Error(`database is not bound to tier ${input.tierId}; start the tier once first`);
  const bound = await readBinding(pool, unbound);
  if (bound === null || bound.tierId !== input.tierId) throw unbound();
  if (bound.kind === 'county') {
    const result = await bootstrapRegistrar(pool, {
      countyId: input.tierId,
      codeTtlMs: input.codeTtlMs,
      codeHasher: input.codeHasher,
      ...(input.now !== undefined ? { now: input.now } : {}),
    });
    return { ...result, role: 'registrar' };
  }
  if (bound.kind === 'federal') {
    const result = await bootstrapAdmin(pool, {
      codeTtlMs: input.codeTtlMs,
      codeHasher: input.codeHasher,
      ...(input.now !== undefined ? { now: input.now } : {}),
    });
    return { ...result, role: 'admin' };
  }
  if (bound.kind === 'state') {
    throw new Error(`${input.tierId} is a state tier; state tiers have no admins or registrars`);
  }
  throw unbound();
}
