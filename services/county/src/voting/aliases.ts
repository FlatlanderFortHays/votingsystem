// The alias -> voter link (DESIGN 10.1; spec 4.8, THREAT_MODEL S24). alias_links is the ONLY table
// at any tier that holds a voter id and an alias together; it is deleted when the county applies
// CLOSED (close.ts). An alias is a random 128-bit value, issued on the voter's first GET /me/ballot
// while the election is OPEN, at most one per voter and election (a unique constraint).
import { bytesToB64u, randomBytes } from '@vs/crypto/ledger';
import { HttpError, withTransaction, type Queryable, type TierContext } from '@vs/server-core';
import { scrubbedError, stateRefusal } from '@vs/server-core/voting';
import type { ElectionState } from '@vs/shared';

export function newAlias(): string {
  return bytesToB64u(randomBytes(16));
}

/** The voter's alias for the election, or null. */
export async function aliasOf(
  q: Queryable,
  principalId: string,
  electionId: string,
): Promise<string | null> {
  const { rows } = await q.query<{ alias: string }>(
    'SELECT alias FROM alias_links WHERE election_id = $1 AND principal_id = $2',
    [electionId, principalId],
  );
  return rows[0]?.alias ?? null;
}

/**
 * Issues the voter's alias on first call (idempotent afterwards). Takes FOR SHARE on the
 * election_state row before inserting, so it either commits before a concurrent CLOSED is applied
 * (whose DELETE then removes the new link) or sees CLOSED and refuses.
 */
export async function issueAlias(
  ctx: TierContext,
  principalId: string,
  electionId: string,
): Promise<string> {
  try {
    return await withTransaction(ctx.pool, async (client) => {
      const { rows } = await client.query<{ state: ElectionState }>(
        'SELECT state FROM election_state WHERE election_id = $1 FOR SHARE',
        [electionId],
      );
      const state = rows[0]?.state ?? null;
      if (state !== 'OPEN') throw stateRefusal(state);
      await client.query(
        `INSERT INTO alias_links (election_id, alias, principal_id) VALUES ($1, $2, $3)
         ON CONFLICT (election_id, principal_id) DO NOTHING`,
        [electionId, newAlias(), principalId],
      );
      const alias = await aliasOf(client, principalId, electionId);
      if (alias === null) throw new Error('voting: no alias after issuing one');
      return alias;
    });
  } catch (error) {
    throw scrubbedError(error);
  }
}

/**
 * 403 not_registered unless the voter's application for `year` (the election's year, Phase 5a:
 * registration is per year) is `registered`. Only such a voter gets an alias and a voting key, so
 * the roster is the per-year eligibility list (intake itself is anonymous).
 */
export async function requireRegisteredFor(
  q: Queryable,
  principalId: string,
  year: number,
): Promise<void> {
  const { rows } = await q.query<{ status: string }>(
    'SELECT status FROM applications WHERE principal_id = $1 AND registration_year = $2',
    [principalId, year],
  );
  if (rows[0]?.status !== 'registered') {
    throw new HttpError(
      403,
      'not_registered',
      `only a voter registered for ${year} can vote in this election`,
    );
  }
}
