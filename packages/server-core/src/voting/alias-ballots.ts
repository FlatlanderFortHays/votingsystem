// GET /ballots?election=&county=&alias=[&seq=] (every tier, public): an alias's newest ballot here
// and one stored cast request word for word. The browser (and the simulator, through the same
// library) reads every tier's newest (seq, tc) before it encrypts a new ballot, so a ballot the
// county missed never makes the voter's next attempt an equivocation at the state and federal,
// and it can re-send a ballot one tier stored to a tier that missed it: the request is signed by
// the voter's key, so the receiving tier's full intake judges it (DESIGN 11.3, done by the
// client). Public data: the boards and /reconcile/tcs already list every (alias, seq, tc). A row
// whose stored request no longer hashes to its tc is never served (409 stored_ballot_invalid, S03).
import { bytesToB64u } from '@vs/crypto/ledger';
import { ALIAS_BALLOTS_FORMAT, type AliasBallots, type AliasBallotsQuery } from '@vs/shared';
import { withTransaction } from '../db.js';
import type { TierContext } from '../extension.js';
import { HttpError } from '../http.js';
import {
  recordStoredBallotInvalid,
  STORED_BALLOT_COLUMNS,
  verifiedStoredRequest,
  type StoredBallotRowFull,
} from './stored.js';

const READ_ONLY = { isolation: 'repeatable read', readOnly: true } as const;

export async function aliasBallots(ctx: TierContext, q: AliasBallotsQuery): Promise<AliasBallots> {
  if (!ctx.tier.scope.includes(q.county)) {
    throw new HttpError(404, 'county_not_in_scope', `${ctx.tier.id} does not hold this county`);
  }
  const answer = await withTransaction(
    ctx.pool,
    async (client): Promise<AliasBallots | { invalid: StoredBallotRowFull }> => {
      const newest = await client.query<{ seq: number; tc: Buffer }>(
        `SELECT seq, tc FROM ballots WHERE election_id = $1 AND county_id = $2 AND alias = $3
          ORDER BY seq DESC LIMIT 1`,
        [q.election, q.county, q.alias],
      );
      const top = newest.rows[0];
      const seq = q.seq ?? top?.seq;
      let ballot: AliasBallots['ballot'] = null;
      if (seq !== undefined) {
        const { rows } = await client.query<StoredBallotRowFull>(
          `SELECT ${STORED_BALLOT_COLUMNS} FROM ballots
            WHERE election_id = $1 AND county_id = $2 AND alias = $3 AND seq = $4`,
          [q.election, q.county, q.alias, seq],
        );
        const row = rows[0];
        if (row !== undefined) {
          const request = verifiedStoredRequest(row);
          if (request === null) return { invalid: row };
          ballot = {
            seq: row.seq,
            tc: bytesToB64u(Uint8Array.from(row.tc)),
            boardSeq: Number(row.board_seq),
            request,
          };
        }
      }
      return {
        format: ALIAS_BALLOTS_FORMAT,
        tier: ctx.tier.id,
        electionId: q.election,
        countyId: q.county,
        alias: q.alias,
        newest:
          top === undefined ? null : { seq: top.seq, tc: bytesToB64u(Uint8Array.from(top.tc)) },
        ballot,
      };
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
