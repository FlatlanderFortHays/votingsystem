// The roster at every tier (DESIGN 10.1; spec 4.8, 4.9): voting-key public keys under their alias,
// never a name or a voter id. A roster_entry lists the alias's COMPLETE active key set, which in
// this system is exactly one key, so applying an entry revokes the alias's other active keys and
// inserts the new one. The county (its own new roster entry) and the receivers (state, federal:
// their copy of the county's entry) share applyRosterChange, so every tier stores a change the
// same way.
import { b64uToBytes, bytesToB64u } from '@vs/crypto/ledger';
import {
  ROSTER_FORMAT,
  type BoardBody,
  type ElectionState,
  type RosterKeyView,
  type RosterPage,
} from '@vs/shared';
import type { BoardStore } from '../board.js';
import type { PoolClient, Queryable } from '../db.js';
import { HttpError } from '../http.js';
import { requireStateAfterAppend } from './gate.js';

export type RosterEntryBody = BoardBody<'roster_entry'>;

export interface RosterChange {
  /** The roster_entry body this tier appends to its own board (the county's, word for word). */
  body: RosterEntryBody;
  /** The county's board seq of the entry; null at the county itself (its own new seq). */
  countyBoardSeq: number | null;
  /** States the election may be in after the board append (county: OPEN only). */
  accepted: readonly ElectionState[];
}

function onlyCredential(body: RosterEntryBody): RosterEntryBody['credentials'][number] {
  const [credential, ...rest] = body.credentials;
  if (credential === undefined || rest.length > 0) {
    throw new HttpError(400, 'entry_invalid', 'a roster entry carries exactly one voting key');
  }
  return credential;
}

/**
 * Appends this tier's roster_entry (body as given), re-reads the election state (the
 * serialisation rule), revokes the alias's other active keys and inserts the new one. Runs in the
 * caller's transaction, which must hold lockAlias for the alias. Returns this tier's board seq.
 */
export async function applyRosterChange(
  client: PoolClient,
  board: BoardStore,
  change: RosterChange,
  now: Date,
): Promise<{ boardSeq: number; countyBoardSeq: number }> {
  const { body } = change;
  const credential = onlyCredential(body);
  const entry = await board.append(client, 'roster_entry', body);
  await requireStateAfterAppend(client, body.electionId, change.accepted);
  const countyBoardSeq = change.countyBoardSeq ?? entry.seq;
  await client.query(
    `UPDATE roster_keys
        SET status = 'revoked', revoked_at = $3, revoked_county_board_seq = $4, revoke_board_seq = $5
      WHERE election_id = $1 AND alias = $2 AND status = 'active'`,
    [body.electionId, body.alias, now, countyBoardSeq, entry.seq],
  );
  await client.query(
    `INSERT INTO roster_keys (credential_id, election_id, county_id, alias, public_key, algorithm,
       county_board_seq, board_seq, added_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      credential.credentialId,
      body.electionId,
      body.countyId,
      body.alias,
      Buffer.from(b64uToBytes(credential.publicKey)),
      credential.algorithm,
      countyBoardSeq,
      entry.seq,
      now,
    ],
  );
  return { boardSeq: entry.seq, countyBoardSeq };
}

export type RosterConflict = 'alias_conflict' | 'credential_conflict' | 'stale' | null;

/**
 * A receiver's checks before applying a county's entry (spec 4.9 step 5), under lockAlias:
 * the alias listed under another county for this election -> alias_conflict; the credential id
 * stored for another alias or election -> credential_conflict; an entry no newer than the newest
 * one applied for the alias -> stale (answered 200 applied false: idempotent).
 */
export async function rosterConflict(
  q: Queryable,
  body: RosterEntryBody,
  countyBoardSeq: number,
): Promise<RosterConflict> {
  const credential = onlyCredential(body);
  const aliasRows = await q.query<{ county_id: string; newest: string }>(
    `SELECT county_id, max(county_board_seq) AS newest FROM roster_keys
      WHERE election_id = $1 AND alias = $2 GROUP BY county_id`,
    [body.electionId, body.alias],
  );
  if (aliasRows.rows.some((r) => r.county_id !== body.countyId)) return 'alias_conflict';
  const cred = await q.query<{ election_id: string; alias: string }>(
    'SELECT election_id, alias FROM roster_keys WHERE credential_id = $1',
    [credential.credentialId],
  );
  const stored = cred.rows[0];
  if (
    stored !== undefined &&
    (stored.election_id !== body.electionId || stored.alias !== body.alias)
  ) {
    return 'credential_conflict';
  }
  const newest = aliasRows.rows[0] === undefined ? 0 : Number(aliasRows.rows[0].newest);
  if (newest >= countyBoardSeq) return 'stale';
  // Credential ids are never reused, not even by the same alias.
  if (stored !== undefined) return 'credential_conflict';
  return null;
}

export interface RosterKeyRow {
  credentialId: string;
  publicKey: Uint8Array;
  status: 'active' | 'revoked';
}

/** Every key of one alias (step 3 of the intake reads these). */
export async function rosterKeysOf(
  q: Queryable,
  electionId: string,
  countyId: string,
  alias: string,
): Promise<RosterKeyRow[]> {
  const { rows } = await q.query<{ credential_id: string; public_key: Buffer; status: string }>(
    `SELECT credential_id, public_key, status FROM roster_keys
      WHERE election_id = $1 AND county_id = $2 AND alias = $3`,
    [electionId, countyId, alias],
  );
  return rows.map((r) => ({
    credentialId: r.credential_id,
    publicKey: Uint8Array.from(r.public_key),
    status: r.status === 'active' ? 'active' : 'revoked',
  }));
}

/** One page of GET /roster from one read snapshot: aliases ascending (byte order), every key. */
export async function readRosterPage(
  q: Queryable,
  input: {
    tierId: string;
    electionId: string;
    countyId: string;
    after: string | null;
    limit: number;
  },
): Promise<RosterPage> {
  const now = await q.query<{ now: Date }>('SELECT now() AS now');
  const asOf = (now.rows[0]?.now ?? new Date()).toISOString();
  const aliases = await q.query<{ alias: string }>(
    `SELECT alias FROM roster_keys
      WHERE election_id = $1 AND county_id = $2
        AND ($3::text IS NULL OR alias COLLATE "C" > $3::text COLLATE "C")
      GROUP BY alias ORDER BY alias COLLATE "C" LIMIT $4`,
    [input.electionId, input.countyId, input.after, input.limit + 1],
  );
  const page = aliases.rows.slice(0, input.limit).map((r) => r.alias);
  const more = aliases.rows.length > input.limit;
  const keys = new Map<string, RosterKeyView[]>(page.map((a) => [a, []]));
  if (page.length > 0) {
    const { rows } = await q.query<{
      alias: string;
      credential_id: string;
      public_key: Buffer;
      algorithm: number;
      status: string;
      county_board_seq: string;
    }>(
      `SELECT alias, credential_id, public_key, algorithm, status, county_board_seq FROM roster_keys
        WHERE election_id = $1 AND county_id = $2 AND alias = ANY($3::text[])
        ORDER BY county_board_seq, credential_id COLLATE "C"`,
      [input.electionId, input.countyId, page],
    );
    for (const r of rows) {
      keys.get(r.alias)?.push({
        credentialId: r.credential_id,
        publicKey: bytesToB64u(Uint8Array.from(r.public_key)),
        algorithm: r.algorithm,
        status: r.status === 'active' ? 'active' : 'revoked',
        countyBoardSeq: Number(r.county_board_seq),
      });
    }
  }
  return {
    format: ROSTER_FORMAT,
    tier: input.tierId,
    electionId: input.electionId,
    countyId: input.countyId,
    asOf,
    aliases: page.map((alias) => ({ alias, keys: keys.get(alias) ?? [] })),
    next: more ? (page.at(-1) ?? null) : null,
  };
}
