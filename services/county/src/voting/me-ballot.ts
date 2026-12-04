// GET /me/ballot?election= (DESIGN 10.1, 14; spec 4.8): a registered voter's ballot view at their
// county. Issues the alias on the first call while the election is OPEN, then answers with the
// alias, the next ballot number, the active voting key (and whether the state and federal stored
// it), how many voting keys are left, the re-vote limit and the county's stored signed manifest.
// Nothing about the voter is logged. Phase 5a: the election is checked first, then the voter must be
// registered for the election's year (its manifest's year).
import type { FastifyInstance } from 'fastify';
import { bytesToB64u } from '@vs/crypto/ledger';
import { parseOrBadRequest, type Queryable } from '@vs/server-core';
import { requireOpenElection } from '@vs/server-core/voting';
import {
  manifestYear,
  MAX_VOTING_KEYS_PER_ALIAS,
  MY_BALLOT_FORMAT,
  MyBallotQuerySchema,
  type MyBallotResponse,
  type VotingKeyView,
} from '@vs/shared';
import { issueAlias, requireRegisteredFor } from './aliases.js';
import type { CountyVotingDeps } from './extension.js';

/** The alias's active voting key (0 or 1) with its readiness, and how many keys it ever had. */
export async function votingKeysOf(
  q: Queryable,
  electionId: string,
  countyId: string,
  alias: string,
): Promise<{ active: VotingKeyView[]; ever: number }> {
  const { rows } = await q.query<{
    credential_id: string;
    board_seq: string;
    status: string;
    ready: boolean;
  }>(
    `SELECT k.credential_id, k.board_seq, k.status,
            (p.state_acked_at IS NOT NULL AND p.federal_acked_at IS NOT NULL) AS ready
       FROM roster_keys k LEFT JOIN roster_pushes p ON p.county_board_seq = k.county_board_seq
      WHERE k.election_id = $1 AND k.county_id = $2 AND k.alias = $3`,
    [electionId, countyId, alias],
  );
  return {
    active: rows
      .filter((r) => r.status === 'active')
      .map((r) => ({
        credentialId: r.credential_id,
        boardSeq: Number(r.board_seq),
        ready: r.ready === true,
      })),
    ever: rows.length,
  };
}

export function registerMyBallotRoute(app: FastifyInstance, d: CountyVotingDeps): void {
  const { ctx, auth } = d;
  app.get('/me/ballot', async (request): Promise<MyBallotResponse> => {
    d.limit.myBallot(request);
    const session = await auth.requireSession(request, ['voter']);
    d.limit.myBallotAccount(request, session.principalId);
    const { election } = parseOrBadRequest(MyBallotQuerySchema, request.query);
    const open = await requireOpenElection(ctx.pool, election, ctx.now());
    await requireRegisteredFor(ctx.pool, session.principalId, manifestYear(open.manifest));
    const alias = await issueAlias(ctx, session.principalId, election);
    const countyId = ctx.tier.id;
    const keys = await votingKeysOf(ctx.pool, election, countyId, alias);
    const last = await ctx.pool.query<{ seq: number; tc: Buffer }>(
      'SELECT seq, tc FROM ballots WHERE election_id = $1 AND alias = $2 ORDER BY seq DESC LIMIT 1',
      [election, alias],
    );
    const lastRow = last.rows[0];
    return {
      format: MY_BALLOT_FORMAT,
      electionId: election,
      countyId,
      alias,
      nextSeq: (lastRow?.seq ?? 0) + 1,
      lastBallot:
        lastRow === undefined
          ? null
          : { seq: lastRow.seq, tc: bytesToB64u(Uint8Array.from(lastRow.tc)) },
      votingKeys: keys.active.slice(0, 1),
      votingKeysLeft: Math.max(0, MAX_VOTING_KEYS_PER_ALIAS - keys.ever),
      seqLimit: ctx.env.ballotSeqLimit,
      signedManifest: open.signedManifest,
    };
  });
}
