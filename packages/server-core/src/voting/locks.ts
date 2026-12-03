// Transaction-scoped advisory locks for voting writes (spec 4.3), in the two-int form so they
// never collide with ELECTION_LOCK_KEY (one bigint). Lock order everywhere: alias, then tc; a
// spoil takes only the tc lock; applying CLOSED takes neither. Every voting write then appends its
// board entry (which row-locks board_head, the lock every lifecycle apply also takes) BEFORE it
// re-reads the election state, so nothing can commit after CLOSED was applied at the same tier.
import type { PoolClient } from '../db.js';

export const TC_LOCK_CLASS = 4_771_001;
export const ALIAS_LOCK_CLASS = 4_771_002;

/** Serialises every write about one alias of one election (casts, roster changes). */
export async function lockAlias(
  client: PoolClient,
  electionId: string,
  alias: string,
): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock($1::int, hashtext($2 || ':' || $3))", [
    ALIAS_LOCK_CLASS,
    electionId,
    alias,
  ]);
}

/** Serialises a cast and a spoil of the same tracking code. */
export async function lockTc(client: PoolClient, tc: Uint8Array): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock($1::int, hashtext(encode($2::bytea, 'hex')))", [
    TC_LOCK_CLASS,
    Buffer.from(tc),
  ]);
}
