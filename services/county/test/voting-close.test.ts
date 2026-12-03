// Forgetting who voted (DESIGN 10.1 item 5; spec 4.8; THREAT_MODEL S24): before close nobody can
// delete an alias link (VS004, the owner role included); the follow loop's CLOSED apply deletes
// every link of the election and its open voting-key ceremonies in the same transaction and puts
// the count on the board; afterwards no link can be added (VS005) and the voter routes answer
// election_closed, while Check my vote still answers. The same apply ends every voter session and
// sets the voters' activity times to the close time (R-24).
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { pgErrorCode } from '@vs/server-core';
import { testDb, underHarness } from '@vs/test-harness/env';
import {
  createVotingKey,
  ELECTION,
  expectError,
  expectOk,
  get,
  login,
  makeCast,
  myBallot,
  newVoter,
  post,
  startVotingTiers,
  votingKeyOptions,
  type ElectionSim,
  type VotingTiers,
} from './helpers/voting.js';

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (e) => {
    assert.equal(pgErrorCode(e), code, (e as Error).message);
    return true;
  });
}

describe('alias links at close', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let h: VotingTiers;
  let sim: ElectionSim;
  let other: ElectionSim;
  let owner: pg.Client;

  before(async () => {
    h = await startVotingTiers();
    sim = h.newSim().advanceTo('OPEN');
    other = h.newSim('vote-other').advanceTo('OPEN');
    await h.syncAll();
    owner = new pg.Client({ connectionString: testDb('county').owner });
    await owner.connect();
  });
  after(async () => {
    await owner?.end();
    await h?.close();
  });

  it('deletes every link of the election in the CLOSED apply, with the count on the board', async () => {
    const voters = [await newVoter(h), await newVoter(h), await newVoter(h)];
    const aliases: string[] = [];
    for (const v of voters) aliases.push((await myBallot(h, v)).alias);
    await myBallot(h, voters[0]!, other.electionId);
    const key = await createVotingKey(h, voters[0]!);
    expectOk(key.res);
    const tc = makeCast(sim, voters[0]!, {
      alias: aliases[0]!,
      seq: 1,
      credentialId: key.credentialId,
    });
    expectOk(await post(h.pine.app, '/ballots', tc));
    await votingKeyOptions(h, voters[1]!); // an open ceremony at close

    // Before close: nobody may delete a link, not even the owner role; no update, no truncate.
    await expectCode(
      h.pine.pool.query('DELETE FROM alias_links WHERE election_id = $1', [ELECTION]),
      'VS004',
    );
    await expectCode(
      owner.query('DELETE FROM alias_links WHERE election_id = $1', [ELECTION]),
      'VS004',
    );
    await expectCode(h.pine.pool.query('UPDATE alias_links SET alias = alias'), '42501');
    await expectCode(owner.query('UPDATE alias_links SET alias = alias'), 'VS001');
    await expectCode(h.pine.pool.query('TRUNCATE alias_links'), '42501');
    await expectCode(owner.query('TRUNCATE alias_links'), 'VS001');

    // Registrar sessions (if any) must not be touched by the voter coarsening.
    const registrarTimes = await h.pine.pool.query(
      "SELECT id, created_at, last_seen_at, revoked_at FROM sessions WHERE role <> 'voter' ORDER BY id",
    );
    const voterIds = voters.map((v) => v.principalId);
    h.clock.ms += 60_000; // the close comes a minute after the sign-ins
    const closedAt = h.clock.now();
    const before = await h.pine.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM sessions
        WHERE principal_id = ANY($1::uuid[]) AND created_at < $2`,
      [voterIds, closedAt],
    );
    assert.ok((before.rows[0]?.n ?? 0) >= 3, 'exact sign-in times before the close');

    sim.step(); // CLOSED
    await h.syncAll();

    // R-24 / S24: no exact voter-side time from before the close is left to match against the
    // roster's and the ballots' times: every voter session ends and all its times are the close
    // time, and so is each sign-in passkey's last use. Registrar sessions are untouched.
    const sessions = await h.pine.pool.query<{
      created_at: Date;
      last_seen_at: Date;
      expires_at: Date;
      revoked_at: Date | null;
    }>(
      `SELECT created_at, last_seen_at, expires_at, revoked_at FROM sessions
        WHERE principal_id = ANY($1::uuid[])`,
      [voterIds],
    );
    assert.ok(sessions.rows.length >= 3);
    for (const r of sessions.rows) {
      for (const t of [r.created_at, r.last_seen_at, r.expires_at, r.revoked_at]) {
        assert.equal(t?.getTime(), closedAt.getTime());
      }
    }
    const passkeys = await h.pine.pool.query<{ last_used_at: Date | null }>(
      'SELECT last_used_at FROM passkeys WHERE principal_id = ANY($1::uuid[])',
      [voterIds],
    );
    for (const r of passkeys.rows) assert.equal(r.last_used_at?.getTime(), closedAt.getTime());
    assert.deepEqual(
      (
        await h.pine.pool.query(
          "SELECT id, created_at, last_seen_at, revoked_at FROM sessions WHERE role <> 'voter' ORDER BY id",
        )
      ).rows,
      registrarTimes.rows,
    );
    // The old session is over: a voter signs in again (one passkey prompt).
    expectError(
      await get(h.pine.app, `/me/ballot?election=${ELECTION}`, voters[0]!.token),
      401,
      'session_expired',
    );
    for (const v of voters) v.token = await login(h, v.loginVa);

    const left = await h.pine.pool.query<{ election_id: string; n: number }>(
      'SELECT election_id, count(*)::int AS n FROM alias_links GROUP BY election_id ORDER BY 1',
    );
    assert.deepEqual(left.rows, [{ election_id: 'vote-other', n: 1 }], 'only the other election');
    const challenges = await h.pine.pool.query(
      "SELECT 1 FROM webauthn_challenges WHERE flow = 'voting_key' AND election_id = $1",
      [ELECTION],
    );
    assert.equal(challenges.rows.length, 0);
    // The count is on the board, right after the CLOSED state_change (one transaction).
    const { rows } = await h.pine.pool.query<{
      seq: string;
      entry_type: string;
      body: Record<string, unknown>;
    }>(
      `SELECT seq, entry_type, body FROM board_entries
        WHERE body->>'electionId' = $1 AND entry_type IN ('state_change', 'alias_links_deleted')
        ORDER BY seq DESC LIMIT 2`,
      [ELECTION],
    );
    const [deleted, closed] = rows;
    assert.equal(deleted?.entry_type, 'alias_links_deleted');
    assert.equal(deleted?.body.deleted, 3);
    assert.equal(deleted?.body.countyId, 'pine');
    assert.equal(closed?.entry_type, 'state_change');
    assert.equal(closed?.body.to, 'CLOSED');
    assert.equal(Number(deleted?.seq), Number(closed?.seq) + 1);
    const log = h.pine.logs.find((l) => l.message === 'alias links deleted at close');
    assert.deepEqual(log?.data, { electionId: ELECTION, deleted: 3 });

    // Afterwards: no new link (VS005), the voter routes answer closed, Check my vote still works.
    await expectCode(
      h.pine.pool.query(
        'INSERT INTO alias_links (election_id, alias, principal_id) VALUES ($1, $2, $3)',
        [ELECTION, 'AAAAAAAAAAAAAAAAAAAAAA', voters[2]!.principalId],
      ),
      'VS005',
    );
    expectError(
      await get(h.pine.app, `/me/ballot?election=${ELECTION}`, voters[0]!.token),
      409,
      'election_closed',
    );
    expectError(
      await post(h.pine.app, '/me/voting-key/options', { electionId: ELECTION }, voters[0]!.token),
      409,
      'election_closed',
    );
    expectOk(await get(h.pine.app, `/ballots/${tc.tc}`));
    // The other election's link is untouched and its voter keeps voting.
    assert.equal((await myBallot(h, voters[0]!, other.electionId)).alias.length, 22);
    // A second sync applies nothing and deletes nothing more.
    await h.syncAll();
    const again = await h.pine.pool.query(
      "SELECT count(*)::int AS n FROM board_entries WHERE entry_type = 'alias_links_deleted'",
    );
    assert.equal(again.rows[0]?.n, 1);
  });
});
