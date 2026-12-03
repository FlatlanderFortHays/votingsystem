// Forgetting who voted (DESIGN 10.1 item 5; spec 4.8, THREAT_MODEL S24): when the county applies
// federal's CLOSED record, the same transaction deletes every alias -> voter link of the election
// and every open voting-key ceremony row, and records how many links it deleted on the board
// (alias_links_deleted). The delete trigger refuses this anywhere else: it needs election_state
// CLOSED or later AND a stored CLOSED record (VS004). The lifecycle is linear, so this runs once
// per county and election.
//
// Deleting the links is not enough on its own: the roster's added_at, the ballots' received_at and
// the board entries keep exact alias-side times, and a voter's sign-in session and passkey use are
// minutes before them. So the same transaction also sets every voter's activity times before the
// close (session created_at / last_seen_at / expires_at / revoked_at, the sign-in passkey's
// last_used_at) to the close time and ends every voter session (THREAT_MODEL R-24 lists what still remains).
import type { PoolClient, TierContext } from '@vs/server-core';
import type { RecordAppliedHook } from '@vs/server-core/lifecycle';
import type { SignedElectionRecord } from '@vs/shared';

export async function forgetAliasLinks(
  ctx: TierContext,
  client: PoolClient,
  electionId: string,
): Promise<number> {
  const deleted = await client.query('DELETE FROM alias_links WHERE election_id = $1', [
    electionId,
  ]);
  await client.query(
    "DELETE FROM webauthn_challenges WHERE flow = 'voting_key' AND election_id = $1",
    [electionId],
  );
  const n = deleted.rowCount ?? 0;
  const at = ctx.now();
  await coarsenVoterActivity(client, at);
  await ctx.board.append(client, 'alias_links_deleted', {
    electionId,
    countyId: ctx.tier.id,
    deleted: n,
    at: at.toISOString(),
  });
  return n;
}

/**
 * Every voter's activity time before `at` becomes `at`: sessions (created, last seen, expiry,
 * revoked: every voter session ends now; signing in again is one passkey prompt) and the sign-in
 * passkey's last use. Registrar principals and anything after `at` are untouched.
 */
export async function coarsenVoterActivity(client: PoolClient, at: Date): Promise<void> {
  await client.query(
    `UPDATE sessions SET created_at = $1, last_seen_at = $1, expires_at = $1, revoked_at = $1
      WHERE role = 'voter' AND created_at <= $1`,
    [at],
  );
  await client.query(
    `UPDATE passkeys SET last_used_at = $1
      WHERE last_used_at IS NOT NULL AND last_used_at < $1
        AND principal_id IN (SELECT id FROM principals WHERE role = 'voter')`,
    [at],
  );
}

export function createCloseHook(ctx: TierContext): RecordAppliedHook {
  return async (client: PoolClient, signed: SignedElectionRecord): Promise<void> => {
    if (signed.record.to !== 'CLOSED') return;
    const electionId = signed.record.electionId;
    const deleted = await forgetAliasLinks(ctx, client, electionId);
    ctx.log('info', 'alias links deleted at close', { electionId, deleted });
  };
}
