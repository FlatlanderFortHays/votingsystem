// Seeds the simulated DMV (spec 11.5). Runs with the owner pool right after migrations: the app
// role may only read dmv_records. Idempotent (ON CONFLICT DO NOTHING), so every start re-runs it.
// Logs counts only, never a record.
import { dmvSeed, stateLayouts } from '@vs/identities';
import type { AfterMigrationsHook, Queryable } from '@vs/server-core';
import type { JurisdictionsConfig } from '@vs/shared';

export async function seedDmvRecords(
  q: Queryable,
  cfg: JurisdictionsConfig,
  stateId: string,
): Promise<{ inserted: number; total: number }> {
  const layout = stateLayouts(cfg).find((l) => l.stateId === stateId);
  if (layout === undefined) throw new Error(`unknown state "${stateId}"`);
  const records = dmvSeed(layout);
  const col = <K extends keyof (typeof records)[number]>(key: K) => records.map((r) => r[key]);
  const result = await q.query(
    `INSERT INTO dmv_records (licence_number, county_id, given_name, family_name, date_of_birth,
       address_line1, city, postal_code, ssn4)
     SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::date[], $6::text[],
       $7::text[], $8::text[], $9::text[])
     ON CONFLICT (licence_number) DO NOTHING`,
    [
      col('licenceNumber'),
      col('countyId'),
      col('givenName'),
      col('familyName'),
      col('dateOfBirth'),
      col('addressLine1'),
      col('city'),
      col('postalCode'),
      col('ssn4'),
    ],
  );
  const { rows } = await q.query<{ n: string }>('SELECT count(*) AS n FROM dmv_records');
  return { inserted: result.rowCount ?? 0, total: Number(rows[0]?.n ?? 0) };
}

/** The state service's post-migration hook: seed this state's DMV records. */
export const stateAfterMigrations: AfterMigrationsHook = async (ownerPool, ctx) => {
  if (ctx.tier.kind !== 'state') throw new Error(`${ctx.tier.id} is not a state tier`);
  const { inserted, total } = await seedDmvRecords(ownerPool, ctx.jurisdictions, ctx.tier.id);
  ctx.log(`dmv_records: ${inserted} inserted, ${total} total`);
};
