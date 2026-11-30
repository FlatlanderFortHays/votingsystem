import type { TierKind } from '@vs/shared';
import type { Pool } from './db.js';

// The first service to start on a database claims it; any other tier pointed at the same database
// later refuses to start, so one tier's service cannot write into another tier's ledger.
export async function bindDatabaseToTier(
  pool: Pool,
  tierId: string,
  kind: TierKind,
): Promise<void> {
  await pool.query(
    'INSERT INTO tier_info (id, tier_id, tier_kind) VALUES (1, $1, $2) ON CONFLICT (id) DO NOTHING',
    [tierId, kind],
  );
  const { rows } = await pool.query<{ tier_id: string; tier_kind: string }>(
    'SELECT tier_id, tier_kind FROM tier_info WHERE id = 1',
  );
  const row = rows[0];
  if (!row) throw new Error('tier_info row is missing after insert');
  if (row.tier_id !== tierId || row.tier_kind !== kind) {
    throw new Error(
      `database is bound to ${row.tier_kind}:${row.tier_id}, refusing to start as ${kind}:${tierId}`,
    );
  }
}
