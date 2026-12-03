// POST /ballots/spoiled (DESIGN 8.5; spec 4.7): a tracking code the voter audited. It can never be
// cast afterwards (intake step 6), and a tc already cast can never be spoiled. The request carries
// the audited ballot's ciphertexts and a WebAuthn assertion by the alias's ACTIVE voting key over
// computeSpoilChallenge(electionId, alias, tc), never the revealed randomness (which next to the
// alias would publish a likely choice). The checks mirror the intake's steps 1-5: OPEN and inside
// the window, county in scope, the active key in the roster, tc = H(ballot) and the signature, and
// the ballot's proofs under the alias. The proofs bind the ballot (so its tc) to that alias, so
// only the voter who encrypted a ballot can spoil it: a tc seen on a public board cannot be
// spoiled by anyone else at a tier the cast has not reached yet (THREAT_MODEL S38). The board
// entry stays {electionId, countyId, tc}; the alias is not stored with it.
import { bytesToB64u, computeSpoilChallenge, computeTrackingCode } from '@vs/crypto/ledger';
import type { SpoiledRequest, SpoiledResponse } from '@vs/shared';
import { withTransaction, type PoolClient } from '../db.js';
import type { TierContext } from '../extension.js';
import { HttpError } from '../http.js';
import { requireOpenElection, requireStateAfterAppend, scrubbedError } from './gate.js';
import { BALLOT_FAILURE, checkBallotStyleAndProofs } from './intake.js';
import { lockTc } from './locks.js';
import { requireActiveVotingKey, requireVotingKeyAssertion } from './voter-sig.js';

export interface SpoilOutcome {
  /** false: the tc was already spoiled here (the stored row answers; nothing is spent). */
  stored: boolean;
  response: SpoiledResponse;
}

async function storedSpoil(
  client: PoolClient,
  tierId: string,
  tc: Uint8Array,
): Promise<SpoiledResponse | null> {
  const { rows } = await client.query<{
    election_id: string;
    county_id: string;
    board_seq: string;
    spoiled_at: Date;
  }>('SELECT election_id, county_id, board_seq, spoiled_at FROM spoiled_ballots WHERE tc = $1', [
    Buffer.from(tc),
  ]);
  const row = rows[0];
  if (row === undefined) return null;
  return {
    tier: tierId,
    electionId: row.election_id,
    countyId: row.county_id,
    tc: bytesToB64u(tc),
    boardSeq: Number(row.board_seq),
    spoiledAt: row.spoiled_at.toISOString(),
  };
}

/** The voter's checks (intake steps 1-5 with the spoil challenge); throws an HttpError. */
async function precheckSpoil(ctx: TierContext, req: SpoiledRequest): Promise<Uint8Array> {
  const open = await requireOpenElection(ctx.pool, req.electionId, ctx.now());
  if (!ctx.tier.scope.includes(req.countyId)) {
    throw new HttpError(404, 'county_not_in_scope', `${ctx.tier.id} does not hold this county`);
  }
  const key = await requireActiveVotingKey(ctx, {
    electionId: req.electionId,
    countyId: req.countyId,
    alias: req.alias,
    credentialId: req.webauthn.credentialId,
  });
  const tc = computeTrackingCode(req.ballot);
  if (bytesToB64u(tc) !== req.tc) {
    throw new HttpError(400, 'tc_mismatch', 'tc is not the hash of the ballot');
  }
  const challenge = computeSpoilChallenge({ electionId: req.electionId, alias: req.alias, tc });
  await requireVotingKeyAssertion(ctx, key, req.webauthn, challenge);
  const failure = checkBallotStyleAndProofs(req, open.manifest);
  if (failure !== null) {
    const [code, message] = BALLOT_FAILURE[failure];
    throw new HttpError(400, code, message);
  }
  return tc;
}

/** The voter's checks, then one transaction under the tc lock. */
export async function spoilTrackingCode(
  ctx: TierContext,
  req: SpoiledRequest,
): Promise<SpoilOutcome> {
  let tc: Uint8Array;
  try {
    tc = await precheckSpoil(ctx, req);
  } catch (error) {
    throw scrubbedError(error);
  }
  try {
    return await withTransaction(ctx.pool, async (client): Promise<SpoilOutcome> => {
      await lockTc(client, tc);
      const existing = await storedSpoil(client, ctx.tier.id, tc);
      if (existing !== null) return { stored: false, response: existing };
      const cast = await client.query('SELECT 1 FROM ballots WHERE tc = $1', [Buffer.from(tc)]);
      if ((cast.rowCount ?? 0) > 0) {
        throw new HttpError(409, 'already_cast', 'a ballot with this tracking code was cast');
      }
      const entry = await ctx.board.append(client, 'ballot_spoiled', {
        electionId: req.electionId,
        countyId: req.countyId,
        tc: req.tc,
      });
      await requireStateAfterAppend(client, req.electionId);
      const spoiledAt = new Date(ctx.now().getTime());
      await client.query(
        `INSERT INTO spoiled_ballots (tc, election_id, county_id, board_seq, spoiled_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [Buffer.from(tc), req.electionId, req.countyId, entry.seq, spoiledAt],
      );
      return {
        stored: true,
        response: {
          tier: ctx.tier.id,
          electionId: req.electionId,
          countyId: req.countyId,
          tc: req.tc,
          boardSeq: entry.seq,
          spoiledAt: spoiledAt.toISOString(),
        },
      };
    });
  } catch (error) {
    throw scrubbedError(error);
  }
}
