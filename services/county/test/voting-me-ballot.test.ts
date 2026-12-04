// GET /me/ballot (DESIGN 10.1; spec 4.8): only a registered voter with a session; 503 while the
// election is not open here, 409 once closed or outside the window; one random 128-bit alias per
// voter and election (10 parallel first calls make one row); the ballot view's fields. Phase 5a:
// the voter must be registered for the election's year (its manifest's; version 1 is 2026's), and
// the election is checked before the registration.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { AliasSchema } from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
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
  T0,
  type ElectionSim,
  type VotingTiers,
} from './helpers/voting.js';

describe('GET /me/ballot', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let h: VotingTiers;
  let sim: ElectionSim;

  before(async () => {
    h = await startVotingTiers();
    sim = h.newSim().advanceTo('OPEN');
    await h.syncAll();
  });
  after(async () => {
    await h?.close();
  });
  beforeEach(() => {
    h.clock.ms = T0;
  });

  it('issues one alias per voter and election, even for 10 parallel first calls', async () => {
    const voter = await newVoter(h);
    const answers = await Promise.all(
      Array.from({ length: 10 }, () =>
        get(h.pine.app, `/me/ballot?election=${ELECTION}`, voter.token),
      ),
    );
    const aliases = new Set(answers.map((r) => (expectOk(r) as { alias: string }).alias));
    assert.equal(aliases.size, 1);
    const [alias] = [...aliases];
    assert.ok(AliasSchema.safeParse(alias).success);
    const { rows } = await h.pine.pool.query(
      'SELECT count(*)::int AS n FROM alias_links WHERE principal_id = $1',
      [voter.principalId],
    );
    assert.equal(rows[0]?.n, 1);
    const view = await myBallot(h, voter);
    assert.equal(view.alias, alias);
    assert.deepEqual(
      {
        electionId: view.electionId,
        countyId: view.countyId,
        nextSeq: view.nextSeq,
        lastBallot: view.lastBallot,
        votingKeys: view.votingKeys,
        votingKeysLeft: view.votingKeysLeft,
        seqLimit: view.seqLimit,
      },
      {
        electionId: ELECTION,
        countyId: 'pine',
        nextSeq: 1,
        lastBallot: null,
        votingKeys: [],
        votingKeysLeft: 10,
        seqLimit: null,
      },
    );
    assert.deepEqual(view.signedManifest, sim.manifest);
    // Another voter gets another alias.
    const other = await myBallot(h, await newVoter(h));
    assert.notEqual(other.alias, alias);
  });

  it('shows the active voting key, the next ballot number and the last ballot', async () => {
    const voter = await newVoter(h);
    const { alias } = await myBallot(h, voter);
    const key = await createVotingKey(h, voter);
    expectOk(key.res);
    let view = await myBallot(h, voter);
    assert.deepEqual(
      view.votingKeys.map((k) => [k.credentialId, k.ready]),
      [[key.credentialId, true]],
    );
    assert.equal(view.votingKeysLeft, 9);
    const req = makeCast(sim, voter, { alias, seq: 1, credentialId: key.credentialId });
    expectOk(await post(h.pine.app, '/ballots', req));
    view = await myBallot(h, voter);
    assert.equal(view.nextSeq, 2);
    assert.deepEqual(view.lastBallot, { seq: 1, tc: req.tc });
  });

  it('refuses: no session (401), not registered (403), a bad query (400)', async () => {
    expectError(await get(h.pine.app, `/me/ballot?election=${ELECTION}`), 401, 'unauthenticated');
    const pending = await newVoter(h, { status: 'pending_review' });
    expectError(
      await get(h.pine.app, `/me/ballot?election=${ELECTION}`, pending.token),
      403,
      'not_registered',
    );
    const none = await newVoter(h, { status: null });
    expectError(
      await get(h.pine.app, `/me/ballot?election=${ELECTION}`, none.token),
      403,
      'not_registered',
    );
    const voter = await newVoter(h);
    expectError(await get(h.pine.app, '/me/ballot', voter.token), 400, 'bad_request');
    const { rows } = await h.pine.pool.query(
      'SELECT count(*)::int AS n FROM alias_links WHERE principal_id = ANY($1::uuid[])',
      [[pending.principalId, none.principalId]],
    );
    assert.equal(rows[0]?.n, 0, 'no alias for anyone refused');
  });

  it('503 while not open here, 409 outside the window and once closed', async () => {
    const voter = await newVoter(h);
    const url = (id: string) => `/me/ballot?election=${id}`;
    expectError(
      await get(h.pine.app, url('nowhere-election'), voter.token),
      503,
      'election_not_open_yet',
    );
    h.newSim('vote-draft').advanceTo('KEY_CEREMONY');
    await h.syncAll();
    expectError(
      await get(h.pine.app, url('vote-draft'), voter.token),
      503,
      'election_not_open_yet',
    );
    h.clock.ms = Date.parse('2026-12-08T00:00:00.000Z');
    const later = await login(h, voter.loginVa); // a week later: a fresh session
    expectError(await get(h.pine.app, url(ELECTION), later), 409, 'outside_window');
    h.clock.ms = T0;
    const closed = h.newSim('vote-closed').advanceTo('CLOSED');
    assert.equal(closed.state, 'CLOSED');
    await h.syncAll();
    // Applying CLOSED ended every voter session (R-24): sign in again.
    const after = await login(h, voter.loginVa);
    expectError(await get(h.pine.app, url('vote-closed'), after), 409, 'election_closed');
    const { rows } = await h.pine.pool.query(
      'SELECT count(*)::int AS n FROM alias_links WHERE principal_id = $1',
      [voter.principalId],
    );
    assert.equal(rows[0]?.n, 0);
  });

  // ---- Phase 5a: registration per year ----

  it('a voter registered for 2026 votes in a version 1 election, not in a 2027 election (403)', async () => {
    const y2027 = h.newSim('vote-2027');
    y2027.year = 2027;
    y2027.advanceTo('OPEN');
    await h.syncAll();
    const v2026 = await newVoter(h, { year: 2026 });
    assert.equal((await myBallot(h, v2026)).electionId, ELECTION); // the existing (v1) election
    const refused = await get(h.pine.app, '/me/ballot?election=vote-2027', v2026.token);
    expectError(refused, 403, 'not_registered');
    assert.match(
      (refused.json() as { message: string }).message,
      /only a voter registered for 2027 can vote in this election/,
    );
    // A 2027 registration: the 2027 election yes, the 2026 one no.
    const v2027 = await newVoter(h, { year: 2027 });
    assert.equal((await myBallot(h, v2027, 'vote-2027')).electionId, 'vote-2027');
    expectError(
      await get(h.pine.app, `/me/ballot?election=${ELECTION}`, v2027.token),
      403,
      'not_registered',
    );
    const { rows } = await h.pine.pool.query(
      `SELECT election_id FROM alias_links WHERE principal_id = ANY($1::uuid[]) ORDER BY 1`,
      [[v2026.principalId, v2027.principalId]],
    );
    assert.deepEqual(
      rows.map((r: { election_id: string }) => r.election_id).sort(),
      [ELECTION, 'vote-2027'].sort(),
      'an alias only where the voter is registered for the year',
    );
  });

  it('the election is checked before the registration (503 / 409 come first)', async () => {
    const none = await newVoter(h, { status: null });
    expectError(
      await get(h.pine.app, '/me/ballot?election=nowhere-election', none.token),
      503,
      'election_not_open_yet',
    );
    h.newSim('vote-closed-5a').advanceTo('CLOSED');
    await h.syncAll();
    const fresh = await login(h, none.loginVa);
    expectError(
      await get(h.pine.app, '/me/ballot?election=vote-closed-5a', fresh),
      409,
      'election_closed',
    );
  });
});
