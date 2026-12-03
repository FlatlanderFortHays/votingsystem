// Pushing the county's roster entries to its state and federal (DESIGN 10.1; spec 4.8): a
// tier-signed POST /roster with the board entry exactly as the county signed it. roster_pushes
// records which receiver acknowledged which entry (no alias, no voter id). The voting-key call
// pushes right away; this loop retries whatever is still missing while the election is OPEN.
// Failures are logged with the election id, receiver, HTTP status and error code only.
import {
  BackgroundLoop,
  boardEntryToWire,
  type PeerClient,
  type Queryable,
  type TierContext,
} from '@vs/server-core';
import {
  RosterEntryWireSchema,
  RosterPushResponseSchema,
  type RosterEntryWire,
  type RosterPushResponse,
} from '@vs/shared';

export const ROSTER_PUSH_BATCH = 50;

export type Receiver = 'state' | 'federal';

export interface PushAcks {
  state: boolean;
  federal: boolean;
}

interface PushRow {
  county_board_seq: string;
  election_id: string;
  state_acked_at: Date | null;
  federal_acked_at: Date | null;
}

async function loadEntry(q: Queryable, ctx: TierContext, seq: number): Promise<RosterEntryWire> {
  const row = await ctx.board.get(q, seq);
  if (row === null) throw new Error(`roster push: board entry ${seq} is missing`);
  return RosterEntryWireSchema.parse(boardEntryToWire(row));
}

function acknowledges(
  answer: RosterPushResponse,
  receiverId: string,
  entry: RosterEntryWire,
): boolean {
  return (
    answer.tier === receiverId &&
    answer.countyBoardSeq === entry.seq &&
    answer.electionId === entry.body.electionId &&
    answer.countyId === entry.body.countyId &&
    answer.alias === entry.body.alias
  );
}

/**
 * Pushes one entry to each receiver that has not acknowledged it yet and records each 2xx
 * acknowledgement. Never throws for a peer problem; returns which receivers now hold it.
 */
export async function pushRosterEntry(
  ctx: TierContext,
  peers: PeerClient,
  countyBoardSeq: number,
): Promise<PushAcks> {
  const { rows } = await ctx.pool.query<PushRow>(
    `SELECT county_board_seq, election_id, state_acked_at, federal_acked_at FROM roster_pushes
      WHERE county_board_seq = $1`,
    [countyBoardSeq],
  );
  const row = rows[0];
  if (row === undefined) throw new Error(`roster push: no push row for entry ${countyBoardSeq}`);
  const entry = await loadEntry(ctx.pool, ctx, countyBoardSeq);
  const stateId = ctx.tier.stateId;
  if (stateId === null) throw new Error(`${ctx.tier.id} is not a county tier`);
  const receivers: { which: Receiver; id: string; acked: boolean }[] = [
    { which: 'state', id: stateId, acked: row.state_acked_at !== null },
    { which: 'federal', id: ctx.jurisdictions.federal.id, acked: row.federal_acked_at !== null },
  ];
  const results = await Promise.all(
    receivers.map(async (r): Promise<boolean> => {
      if (r.acked) return true;
      const answer = await peers.call(r.id, {
        method: 'POST',
        path: '/roster',
        body: { entry },
        schema: RosterPushResponseSchema,
      });
      if (!answer.ok || !acknowledges(answer.body, r.id, entry)) {
        ctx.log('warn', 'roster push: not stored yet; will retry', {
          electionId: row.election_id,
          receiver: r.id,
          status: answer.status,
          code: answer.ok ? 'unexpected_answer' : (answer.errorCode ?? answer.kind),
        });
        return false;
      }
      const column = r.which === 'state' ? 'state_acked_at' : 'federal_acked_at';
      await ctx.pool.query(
        `UPDATE roster_pushes SET ${column} = $2 WHERE county_board_seq = $1 AND ${column} IS NULL`,
        [countyBoardSeq, ctx.now()],
      );
      return true;
    }),
  );
  return { state: results[0] === true, federal: results[1] === true };
}

/** One pass of the retry loop: up to 50 unacknowledged entries of OPEN elections, oldest first. */
export async function runRosterPushPass(ctx: TierContext, peers: PeerClient): Promise<number> {
  const { rows } = await ctx.pool.query<{ county_board_seq: string }>(
    `SELECT p.county_board_seq FROM roster_pushes p
       JOIN election_state e ON e.election_id = p.election_id
      WHERE (p.state_acked_at IS NULL OR p.federal_acked_at IS NULL) AND e.state = 'OPEN'
      ORDER BY p.county_board_seq LIMIT $1`,
    [ROSTER_PUSH_BATCH],
  );
  let done = 0;
  for (const r of rows) {
    const acks = await pushRosterEntry(ctx, peers, Number(r.county_board_seq));
    if (acks.state && acks.federal) done++;
  }
  return done;
}

export function createRosterPushLoop(ctx: TierContext, peers: PeerClient): BackgroundLoop {
  return new BackgroundLoop({
    name: 'roster push',
    enabled: ctx.env.rosterPushEnabled,
    intervalMs: ctx.env.rosterPushIntervalMs,
    run: async () => {
      await runRosterPushPass(ctx, peers);
    },
    log: ctx.log,
  });
}
