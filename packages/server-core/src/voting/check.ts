// GET /ballots/:tc (DESIGN 10.5; spec 4.7): Check my vote. A stored ballot answers with its
// regenerated signed confirmation (status active iff its seq is the alias's newest), a spoiled tc
// with its spoil entry, anything else 404. Public data (the boards carry the same), so it answers
// in every election state, also after close. A stored row whose request no longer hashes to its tc
// answers 409 stored_ballot_invalid and is recorded as an alert (THREAT_MODEL S03).
import { b64uToBytes } from '@vs/crypto/ledger';
import { BALLOT_CHECK_FORMAT, type BallotCheck } from '@vs/shared';
import { withTransaction } from '../db.js';
import type { TierContext } from '../extension.js';
import { HttpError } from '../http.js';
import { confirmationForRow, signConfirmation } from './confirmation.js';
import {
  recordStoredBallotInvalid,
  verifiedStoredRequest,
  type StoredBallotRowFull,
} from './stored.js';

const READ_ONLY = { isolation: 'repeatable read', readOnly: true } as const;

export async function checkBallot(ctx: TierContext, tcB64u: string): Promise<BallotCheck> {
  const tc = b64uToBytes(tcB64u, 32);
  const answer = await withTransaction(
    ctx.pool,
    async (client): Promise<BallotCheck | { invalid: StoredBallotRowFull }> => {
      const ballot = await client.query<
        StoredBallotRowFull & { received_at: Date; newest: number }
      >(
        `SELECT b.election_id, b.county_id, b.alias, b.seq, b.tc, b.board_seq, b.request,
                b.received_at,
                (SELECT max(n.seq) FROM ballots n
                  WHERE n.election_id = b.election_id AND n.alias = b.alias) AS newest
           FROM ballots b WHERE b.tc = $1`,
        [Buffer.from(tc)],
      );
      const row = ballot.rows[0];
      if (row !== undefined) {
        // Never vouch for a row whose stored request no longer hashes to its tc (S03).
        if (verifiedStoredRequest(row) === null) return { invalid: row };
        const boardSeq = Number(row.board_seq);
        return {
          format: BALLOT_CHECK_FORMAT,
          tier: ctx.tier.id,
          tc: tcB64u,
          electionId: row.election_id,
          countyId: row.county_id,
          status: row.seq === row.newest ? 'active' : 'superseded',
          confirmation: signConfirmation(
            ctx.identity,
            confirmationForRow(ctx.tier.id, {
              electionId: row.election_id,
              countyId: row.county_id,
              alias: row.alias,
              seq: row.seq,
              tc,
              boardSeq,
              receivedAt: row.received_at,
            }),
          ),
          boardSeq,
        };
      }
      const spoiled = await client.query<{
        election_id: string;
        county_id: string;
        board_seq: string;
      }>('SELECT election_id, county_id, board_seq FROM spoiled_ballots WHERE tc = $1', [
        Buffer.from(tc),
      ]);
      const s = spoiled.rows[0];
      if (s !== undefined) {
        return {
          format: BALLOT_CHECK_FORMAT,
          tier: ctx.tier.id,
          tc: tcB64u,
          electionId: s.election_id,
          countyId: s.county_id,
          status: 'spoiled',
          confirmation: null,
          boardSeq: Number(s.board_seq),
        };
      }
      throw new HttpError(404, 'not_found', 'no ballot with this tracking code is stored here');
    },
    READ_ONLY,
  );
  if ('invalid' in answer) {
    await recordStoredBallotInvalid(ctx.pool, ctx.board, ctx.tier.id, ctx.now(), answer.invalid);
    throw new HttpError(
      409,
      'stored_ballot_invalid',
      "this database's stored copy of the ballot does not match its tracking code; " +
        'this was recorded as an alert',
    );
  }
  return answer;
}
