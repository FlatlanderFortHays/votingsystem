// The first registrar of a county (spec 10.3): a registrar principal plus a one-time
// registrar_bootstrap enrollment code. Needs only a pool, so the admin CLI can call it without
// starting the tier; the database must already be bound to that county.
import { withTransaction, pgErrorCode, type Pool } from '../db.js';
import { insertEnrollmentCode } from './enrollment-codes.js';
import { insertPrincipal } from './principals.js';

export async function bootstrapRegistrar(
  pool: Pool,
  input: { countyId: string; codeTtlMs: number; now?: () => Date },
): Promise<{ principalId: string; code: string; expiresAt: Date }> {
  const now = (input.now ?? ((): Date => new Date()))();
  const unbound = (): Error =>
    new Error(`database is not bound to county ${input.countyId}; start the tier once first`);
  return withTransaction(pool, async (client) => {
    let bound: { tier_id: string; tier_kind: string } | undefined;
    try {
      const { rows } = await client.query<{ tier_id: string; tier_kind: string }>(
        'SELECT tier_id, tier_kind FROM tier_info WHERE id = 1',
      );
      bound = rows[0];
    } catch (error) {
      // No tier_info table: migrations never ran, so the tier never started.
      if (pgErrorCode(error) === '42P01') throw unbound();
      throw error;
    }
    if (!bound || bound.tier_kind !== 'county' || bound.tier_id !== input.countyId) {
      throw unbound();
    }
    const principal = await insertPrincipal(client, {
      countyId: input.countyId,
      role: 'registrar',
    });
    const issued = await insertEnrollmentCode(client, {
      principalId: principal.id,
      purpose: 'registrar_bootstrap',
      now,
      ttlMs: input.codeTtlMs,
    });
    return { principalId: principal.id, code: issued.code, expiresAt: issued.expiresAt };
  });
}
