// The roster store (spec 4.8, 4.9): applyRosterChange revokes the alias's other keys and inserts
// the new one with its board entry; a receiver's conflict checks (stale entries, an alias of
// another county, a reused credential id); the revoke-only trigger and the one-active-key index;
// and the public GET /roster (byte-ordered pages, revoked keys listed, scope, limit).
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { RosterPageSchema } from '@vs/shared';
import { testDb, underHarness } from '@vs/test-harness/env';
import { pgErrorCode } from '../../src/index.js';
import { rosterConflict } from '../../src/voting/index.js';
import { FederalSim, identityOf } from '../lifecycle/helpers.js';
import {
  addRosterKey,
  applySim,
  ELECTION,
  expectError,
  expectOk,
  get,
  newWorld,
  startVotingTier,
  Voter,
  type VotingTier,
} from './helpers.js';

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (e) => {
    assert.equal(pgErrorCode(e), code, (e as Error).message);
    return true;
  });
}

describe('the roster', { skip: underHarness() ? false : 'run through npm test' }, () => {
  const world = newWorld();
  let pine: VotingTier;
  let owner: pg.Client;

  before(async () => {
    world.sim.advanceTo('OPEN');
    pine = await startVotingTier(world, 'pine');
    await applySim(pine, world.sim);
    owner = new pg.Client({ connectionString: testDb('county').owner });
    await owner.connect();
  });
  after(async () => {
    await owner?.end();
    await pine?.close();
  });

  it('applyRosterChange: a new key revokes the old one; each change is a roster_entry', async () => {
    const voter = new Voter();
    const k1 = voter.newKey();
    const first = await addRosterKey(pine, voter.rosterBody(ELECTION));
    assert.equal(first.countyBoardSeq, first.boardSeq, 'at the county both seqs are its own');
    const k2 = voter.newKey();
    const second = await addRosterKey(pine, voter.rosterBody(ELECTION));
    const { rows } = await pine.pool.query(
      `SELECT credential_id, status, county_board_seq::int AS cbs, board_seq::int AS bs,
              revoked_county_board_seq::int AS rcbs, revoke_board_seq::int AS rbs
         FROM roster_keys WHERE alias = $1 ORDER BY county_board_seq`,
      [voter.alias],
    );
    assert.deepEqual(rows, [
      {
        credential_id: k1.credentialId,
        status: 'revoked',
        cbs: first.boardSeq,
        bs: first.boardSeq,
        rcbs: second.boardSeq,
        rbs: second.boardSeq,
      },
      {
        credential_id: k2.credentialId,
        status: 'active',
        cbs: second.boardSeq,
        bs: second.boardSeq,
        rcbs: null,
        rbs: null,
      },
    ]);
    const entry = await pine.board.get(pine.pool, second.boardSeq);
    assert.equal(entry?.entryType, 'roster_entry');
    assert.deepEqual(entry?.body, voter.rosterBody(ELECTION));
  });

  it('rosterConflict: stale entries, an alias of another county, a reused credential id', async () => {
    const voter = new Voter();
    voter.newKey();
    // As a receiver would: the county's seq 40 applied here.
    await addRosterKey(pine, voter.rosterBody(ELECTION), 40);
    const body = voter.rosterBody(ELECTION);
    assert.equal(await rosterConflict(pine.pool, body, 40), 'stale');
    assert.equal(await rosterConflict(pine.pool, body, 39), 'stale');
    const next = new Voter(voter.alias);
    next.newKey();
    assert.equal(await rosterConflict(pine.pool, next.rosterBody(ELECTION), 41), null);
    assert.equal(
      await rosterConflict(pine.pool, next.rosterBody(ELECTION, 'cedar'), 41),
      'alias_conflict',
    );
    // The old credential under another alias, or in another election.
    const thief = new Voter();
    const reused = thief.rosterBody(ELECTION, 'pine', voter.key);
    assert.equal(await rosterConflict(pine.pool, reused, 99), 'credential_conflict');
    assert.equal(
      await rosterConflict(pine.pool, { ...body, electionId: 'other-election' }, 99),
      'credential_conflict',
    );
    // The same credential again in a newer entry of the same alias: ids are never reused.
    assert.equal(await rosterConflict(pine.pool, body, 41), 'credential_conflict');
  });

  it('triggers: a key can only be revoked, once; never deleted; one active key per alias', async () => {
    const voter = new Voter();
    voter.newKey();
    const first = await addRosterKey(pine, voter.rosterBody(ELECTION));
    const id = voter.key.credentialId;
    for (const sql of [
      "UPDATE roster_keys SET alias = 'AAAAAAAAAAAAAAAAAAAAAA' WHERE credential_id = $1",
      'UPDATE roster_keys SET public_key = public_key || $2::bytea WHERE credential_id = $1',
      'UPDATE roster_keys SET county_board_seq = county_board_seq + 1 WHERE credential_id = $1',
      'UPDATE roster_keys SET added_at = added_at WHERE credential_id = $1',
    ]) {
      await expectCode(
        owner.query(sql, sql.includes('$2') ? [id, Buffer.from([1])] : [id]),
        'VS001',
      );
    }
    voter.newKey();
    await addRosterKey(pine, voter.rosterBody(ELECTION)); // revokes the first
    await expectCode(
      owner.query(
        `UPDATE roster_keys SET status = 'active', revoked_at = NULL, revoked_county_board_seq = NULL,
           revoke_board_seq = NULL WHERE credential_id = $1`,
        [id],
      ),
      'VS001',
    );
    await expectCode(
      owner.query(
        "UPDATE roster_keys SET status = 'revoked', revoked_at = now() WHERE credential_id = $1",
        [id],
      ),
      'VS001',
    );
    await expectCode(
      owner.query('DELETE FROM roster_keys WHERE credential_id = $1', [id]),
      'VS001',
    );
    await expectCode(owner.query('TRUNCATE roster_keys'), 'VS001');
    // A second active key for the alias, written around the application: the partial index.
    await expectCode(
      owner.query(
        `INSERT INTO roster_keys (credential_id, election_id, county_id, alias, public_key, algorithm,
           county_board_seq, board_seq, added_at)
         VALUES ($1, $2, 'pine', $3, $4, -7, 1, $5, now())`,
        ['B'.repeat(43), ELECTION, voter.alias, Buffer.from([1, 2, 3]), first.boardSeq],
      ),
      '23505',
    );
  });

  it('GET /roster: byte-ordered pages of aliases with every key (revoked too), scope, bad query', async () => {
    const w2 = 'roster-page';
    const sim = new FederalSim(world.cfg, identityOf(world.identities, 'federal'), w2);
    sim.advanceTo('OPEN');
    await applySim(pine, sim);
    const voters = Array.from({ length: 5 }, () => new Voter());
    for (const v of voters) {
      v.newKey();
      await addRosterKey(pine, v.rosterBody(w2));
    }
    voters[2]!.newKey();
    await addRosterKey(pine, voters[2]!.rosterBody(w2));
    const sorted = voters.map((v) => v.alias).sort();
    const seen: string[] = [];
    let after: string | null = null;
    let pages = 0;
    do {
      const url: string = `/roster?election=${w2}&county=pine&limit=2${after === null ? '' : `&after=${after}`}`;
      const page = RosterPageSchema.parse(expectOk(await get(pine.app, url)));
      assert.equal(page.tier, 'pine');
      seen.push(...page.aliases.map((a) => a.alias));
      for (const a of page.aliases) {
        const v = voters.find((x) => x.alias === a.alias)!;
        assert.deepEqual(
          a.keys.map((k) => [k.credentialId, k.status, k.publicKey]),
          v.keys.map((k, i) => [
            k.credentialId,
            i === v.keys.length - 1 ? 'active' : 'revoked',
            k.publicKey,
          ]),
        );
      }
      after = page.next;
      pages++;
    } while (after !== null && pages < 10);
    assert.deepEqual(seen, sorted);
    assert.equal(pages, 3);
    expectError(
      await get(pine.app, `/roster?election=${w2}&county=harbor`),
      404,
      'county_not_in_scope',
    );
    expectError(await get(pine.app, `/roster?election=${w2}`), 400, 'bad_request');
    expectError(
      await get(pine.app, `/roster?election=${w2}&county=pine&limit=1001`),
      400,
      'bad_request',
    );
    const limited = await startVotingTier(world, 'pine', {
      reset: false,
      env: { RATE_LIMIT_MULTIPLIER: '1' },
    });
    try {
      for (let i = 0; i < 30; i++)
        expectOk(await get(limited.app, `/roster?election=${w2}&county=pine`));
      expectError(
        await get(limited.app, `/roster?election=${w2}&county=pine`),
        429,
        'rate_limited',
      );
    } finally {
      await limited.close();
    }
  });
});
