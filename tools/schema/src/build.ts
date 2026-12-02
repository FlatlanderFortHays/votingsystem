// Builds one tier database from its migrations and reads its schema back (DESIGN 13.3). Used by
// `npm run schema:generate` (a throwaway cluster) and by the schema test (the test databases).
import pg from 'pg';
import { COUNTY_MIGRATION_DIRS } from '@vs/county/migrations';
import { FEDERAL_MIGRATION_DIRS } from '@vs/federal/migrations';
import { createPool, runMigrations } from '@vs/server-core';
import { STATE_MIGRATION_DIRS } from '@vs/state/migrations';
import { introspectSchema, type SchemaSnapshot, type TierKind } from './introspect.js';

export const MIGRATION_DIRS: Record<TierKind, readonly string[]> = {
  county: COUNTY_MIGRATION_DIRS,
  state: STATE_MIGRATION_DIRS,
  federal: FEDERAL_MIGRATION_DIRS,
};

/** Migrates the database at ownerUrl as its owner (connection limit 2: one connection at a time)
 *  and reads its schema back. */
export async function migrateAndIntrospect(
  ownerUrl: string,
  kind: TierKind,
): Promise<SchemaSnapshot> {
  const pool = createPool(ownerUrl, 1);
  try {
    await runMigrations(pool, { dirs: MIGRATION_DIRS[kind] });
  } finally {
    await pool.end();
  }
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    return await introspectSchema(client, kind);
  } finally {
    await client.end();
  }
}
