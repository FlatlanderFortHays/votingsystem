// The voting passkey (DESIGN 10.1 item 2-3; spec 4.8): a separate passkey per voter and election,
// stored only in the roster under the alias and pushed to the state and federal before the call
// answers. Options and verify refusals, the session binding, credential reuse, replacement, the
// 10-key limit, the rate limits, and 503 roster_not_stored with the retry loop catching up.
// Phase 5a: both routes need a registration for the election's year (options checks the election
// first; verify re-checks the year inside its transaction).
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import {
  RosterPageSchema,
  VOTING_KEY_USER_NAME_PREFIX,
  VotingKeyVerifyResponseSchema,
} from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import type { VirtualAuthenticator } from '@vs/virtual-authenticator';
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
  votingKeyOptions,
  type ElectionSim,
  type VotingTiers,
} from './helpers/voting.js';

type CreationOptions = Parameters<VirtualAuthenticator['createCredential']>[0];

describe('the voting passkey', { skip: underHarness() ? false : 'run through npm test' }, () => {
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

  async function rosterAt(tier: 'pine' | 'aurora' | 'federal', alias: string) {
    const t = tier === 'pine' ? h.pine : tier === 'aurora' ? h.aurora! : h.federal!;
    const page = RosterPageSchema.parse(
      expectOk(await get(t.app, `/roster?election=${ELECTION}&county=pine`)),
    );
    return page.aliases.find((a) => a.alias === alias)?.keys ?? [];
  }

  it('creates the key: stored under the alias at all three tiers, never in passkeys, ready', async () => {
    const voter = await newVoter(h);
    const { alias } = await myBallot(h, voter);
    const options = await votingKeyOptions(h, voter);
    const o = options.options as unknown as CreationOptions;
    const name = `${VOTING_KEY_USER_NAME_PREFIX}${sim.manifestValue.title.slice(0, 48)}`;
    assert.equal(o.user.name, name);
    assert.equal(o.user.displayName, name);
    assert.equal(o.rp.id, 'localhost');
    assert.deepEqual(o.excludeCredentials ?? [], []);
    assert.equal(o.authenticatorSelection?.residentKey, 'required');
    assert.equal(o.authenticatorSelection?.userVerification, 'required');
    const loginHandle = voter.loginVa.credentials[0]!.userHandle;
    assert.notEqual(o.user.id, loginHandle, 'a fresh user handle, not the login one');
    const response = voter.votingVa.createCredential(o);
    const res = await post(
      h.pine.app,
      '/me/voting-key/verify',
      { challengeId: options.challengeId, response },
      voter.token,
    );
    const body = VotingKeyVerifyResponseSchema.parse(expectOk(res));
    assert.equal(body.credentialId, response.id);
    for (const tier of ['pine', 'aurora', 'federal'] as const) {
      const keys = await rosterAt(tier, alias);
      assert.deepEqual(
        keys.map((k) => [k.credentialId, k.status, k.countyBoardSeq]),
        [[response.id, 'active', body.boardSeq]],
        tier,
      );
    }
    const entries = await h.pine.pool.query<{ body: unknown }>(
      "SELECT body FROM board_entries WHERE seq = $1 AND entry_type = 'roster_entry'",
      [body.boardSeq],
    );
    assert.equal(
      (entries.rows[0]?.body as { alias: string }).alias,
      alias,
      'the county board carries the alias and the key',
    );
    for (const t of [h.aurora!, h.federal!]) {
      const { rows } = await t.pool.query(
        "SELECT 1 FROM board_entries WHERE entry_type = 'roster_entry' AND body->>'alias' = $1",
        [alias],
      );
      assert.equal(rows.length, 1, `${t.id} stored its own roster_entry`);
    }
    const inPasskeys = await h.pine.pool.query('SELECT 1 FROM passkeys WHERE credential_id = $1', [
      response.id,
    ]);
    assert.equal(inPasskeys.rows.length, 0);
    const challenges = await h.pine.pool.query(
      "SELECT 1 FROM webauthn_challenges WHERE flow = 'voting_key' AND id = $1",
      [options.challengeId],
    );
    assert.equal(challenges.rows.length, 0, 'the finished ceremony row is deleted');
    const view = await myBallot(h, voter);
    assert.deepEqual(view.votingKeys, [
      { credentialId: response.id, boardSeq: body.boardSeq, ready: true },
    ]);
    // Casting with it works at all three tiers.
    const req = makeCast(sim, voter, { alias, seq: 1, credentialId: response.id });
    for (const t of [h.pine, h.aurora!, h.federal!]) expectOk(await post(t.app, '/ballots', req));
  });

  it('options refuses: no alias yet (409 no_alias), not registered (403), no session (401)', async () => {
    const voter = await newVoter(h);
    expectError(
      await post(h.pine.app, '/me/voting-key/options', { electionId: ELECTION }, voter.token),
      409,
      'no_alias',
    );
    const pending = await newVoter(h, { status: 'pending_review' });
    expectError(
      await post(h.pine.app, '/me/voting-key/options', { electionId: ELECTION }, pending.token),
      403,
      'not_registered',
    );
    expectError(
      await post(h.pine.app, '/me/voting-key/options', { electionId: ELECTION }),
      401,
      'unauthenticated',
    );
    expectError(
      await post(
        h.pine.app,
        '/me/voting-key/options',
        { electionId: 'nowhere-election' },
        voter.token,
      ),
      503,
      'election_not_open_yet',
    );
  });

  it('verify: bound to the session that started it; a bad response; a spent challenge', async () => {
    const voter = await newVoter(h);
    await myBallot(h, voter);
    const other = await newVoter(h);
    await myBallot(h, other);
    // Another voter's session cannot finish this ceremony, nor can the same voter's other session.
    let options = await votingKeyOptions(h, voter);
    let response = voter.votingVa.createCredential(options.options as unknown as CreationOptions);
    expectError(
      await post(
        h.pine.app,
        '/me/voting-key/verify',
        { challengeId: options.challengeId, response },
        other.token,
      ),
      401,
      'unauthenticated',
    );
    options = await votingKeyOptions(h, voter);
    response = voter.votingVa.createCredential(options.options as unknown as CreationOptions);
    const second = await login(h, voter.loginVa);
    expectError(
      await post(
        h.pine.app,
        '/me/voting-key/verify',
        { challengeId: options.challengeId, response },
        second,
      ),
      401,
      'unauthenticated',
    );
    // Spent: the challenge was consumed by the refused attempt.
    expectError(
      await post(
        h.pine.app,
        '/me/voting-key/verify',
        { challengeId: options.challengeId, response },
        voter.token,
      ),
      400,
      'challenge_invalid',
    );
    // A response from another origin does not verify.
    const bad = await createVotingKey(h, voter, {
      overrides: { origin: 'https://evil.example.test' },
    });
    expectError(bad.res, 400, 'registration_failed');
    const noUv = await createVotingKey(h, voter, { overrides: { flags: { uv: false } } });
    expectError(noUv.res, 400, 'registration_failed');
    assert.deepEqual((await myBallot(h, voter)).votingKeys, []);
  });

  it('a login passkey can never become a voting key (409 credential_exists)', async () => {
    const voter = await newVoter(h);
    await myBallot(h, voter);
    const options = await votingKeyOptions(h, voter);
    const response = voter.loginVa.createCredential(options.options as unknown as CreationOptions, {
      reuseCredentialId: voter.loginCredentialId,
    });
    expectError(
      await post(
        h.pine.app,
        '/me/voting-key/verify',
        { challengeId: options.challengeId, response },
        voter.token,
      ),
      409,
      'credential_exists',
    );
    // Nor can a voting key of another election.
    const key = await createVotingKey(h, voter);
    expectOk(key.res);
    const sim2 = h.newSim('vote-second').advanceTo('OPEN');
    await h.syncAll();
    await myBallot(h, voter, sim2.electionId);
    const options2 = await votingKeyOptions(h, voter, sim2.electionId);
    const reused = voter.votingVa.createCredential(options2.options as unknown as CreationOptions, {
      reuseCredentialId: key.credentialId,
    });
    expectError(
      await post(
        h.pine.app,
        '/me/voting-key/verify',
        { challengeId: options2.challengeId, response: reused },
        voter.token,
      ),
      409,
      'credential_exists',
    );
  });

  it('a replacement revokes the old key at all three tiers', async () => {
    const voter = await newVoter(h);
    const { alias } = await myBallot(h, voter);
    const first = await createVotingKey(h, voter);
    expectOk(first.res);
    const second = await createVotingKey(h, voter);
    expectOk(second.res);
    for (const tier of ['pine', 'aurora', 'federal'] as const) {
      const keys = await rosterAt(tier, alias);
      assert.deepEqual(
        keys.map((k) => [k.credentialId, k.status]),
        [
          [first.credentialId, 'revoked'],
          [second.credentialId, 'active'],
        ],
        tier,
      );
    }
    const old = makeCast(sim, voter, { alias, seq: 1, credentialId: first.credentialId });
    for (const t of [h.pine, h.aurora!, h.federal!]) {
      expectError(await post(t.app, '/ballots', old), 403, 'credential_not_active');
    }
    const view = await myBallot(h, voter);
    assert.deepEqual(
      view.votingKeys.map((k) => k.credentialId),
      [second.credentialId],
    );
    assert.equal(view.votingKeysLeft, 8);
  });

  it('at most 10 voting keys per alias, revoked ones included (409 voting_key_limit)', async () => {
    const voter = await newVoter(h);
    await myBallot(h, voter);
    for (let i = 0; i < 10; i++) expectOk((await createVotingKey(h, voter)).res);
    assert.equal((await myBallot(h, voter)).votingKeysLeft, 0);
    expectError(
      await post(h.pine.app, '/me/voting-key/options', { electionId: ELECTION }, voter.token),
      409,
      'voting_key_limit',
    );
  });

  it('rate limits: 10 options per client and per voter account (10 minutes)', async () => {
    const limited = await h.extraPine({ RATE_LIMIT_MULTIPLIER: '1' });
    const voter = await newVoter(h);
    await myBallot(h, voter);
    const options = (address: string) =>
      post(limited.app, '/me/voting-key/options', { electionId: ELECTION }, voter.token, {
        remoteAddress: address,
      });
    for (let i = 0; i < 10; i++) expectOk(await options('2001:db8:0:1::1'));
    expectError(await options('2001:db8:0:1::1'), 429, 'rate_limited');
    // Another address, the same account: still limited.
    expectError(await options('2001:db8:0:2::1'), 429, 'rate_limited');
    // Another voter from the second address is not.
    const other = await newVoter(h);
    await myBallot(h, other);
    expectOk(
      await post(limited.app, '/me/voting-key/options', { electionId: ELECTION }, other.token, {
        remoteAddress: '2001:db8:0:2::1',
      }),
    );
    // GET /me/ballot: 60 per client.
    for (let i = 0; i < 60; i++) {
      expectOk(
        await get(limited.app, `/me/ballot?election=${ELECTION}`, other.token, {
          remoteAddress: '2001:db8:0:3::1',
        }),
      );
    }
    expectError(
      await get(limited.app, `/me/ballot?election=${ELECTION}`, other.token, {
        remoteAddress: '2001:db8:0:3::1',
      }),
      429,
      'rate_limited',
    );
  });

  it('503 roster_not_stored while the state is down; the retry loop stores it; ready flips', async () => {
    const voter = await newVoter(h);
    const { alias } = await myBallot(h, voter);
    await h.stopAurora();
    try {
      const key = await createVotingKey(h, voter);
      expectError(key.res, 503, 'roster_not_stored');
      let view = await myBallot(h, voter);
      assert.deepEqual(
        view.votingKeys.map((k) => [k.credentialId, k.ready]),
        [[key.credentialId, false]],
        'stored at the county, not ready',
      );
      assert.equal((await rosterAt('federal', alias)).length, 1, 'federal stored it');
      await h.startAurora();
      assert.equal((await rosterAt('aurora', alias)).length, 0);
      for (const ext of h.pine.extensions) await ext.runOnce?.();
      assert.deepEqual(
        (await rosterAt('aurora', alias)).map((k) => k.credentialId),
        [key.credentialId],
      );
      view = await myBallot(h, voter);
      assert.equal(view.votingKeys[0]?.ready, true);
      const warn = h.pine.logs.find((l) => l.message.startsWith('roster push'));
      assert.ok(warn, 'the failed push was logged');
      assert.deepEqual(Object.keys(warn.data ?? {}).sort(), [
        'code',
        'electionId',
        'receiver',
        'status',
      ]);
      // A second pass has nothing left to push.
      const { rows } = await h.pine.pool.query(
        'SELECT count(*)::int AS n FROM roster_pushes WHERE state_acked_at IS NULL OR federal_acked_at IS NULL',
      );
      assert.equal(rows[0]?.n, 0);
    } finally {
      if (h.aurora === null) await h.startAurora();
    }
  });

  // ---- Phase 5a: registration per year ----

  it('options and verify need a registration for the election year (403 not_registered)', async () => {
    const y2027 = h.newSim('key-2027');
    y2027.year = 2027;
    y2027.advanceTo('OPEN');
    await h.syncAll();
    // Registered for 2026 only: the 2027 election refuses options (after the election check).
    const v2026 = await newVoter(h, { year: 2026 });
    expectError(
      await post(h.pine.app, '/me/voting-key/options', { electionId: 'key-2027' }, v2026.token),
      403,
      'not_registered',
    );
    // Registered for 2027: alias and options, then the registration is withdrawn before verify.
    const voter = await newVoter(h, { year: 2027 });
    await myBallot(h, voter, 'key-2027');
    const options = await votingKeyOptions(h, voter, 'key-2027');
    const response = voter.votingVa.createCredential(options.options as unknown as CreationOptions);
    await h.pine.pool.query(
      `UPDATE applications SET status = 'pending_review', reason = 'cross_state_match'
        WHERE principal_id = $1`,
      [voter.principalId],
    );
    expectError(
      await post(
        h.pine.app,
        '/me/voting-key/verify',
        { challengeId: options.challengeId, response },
        voter.token,
      ),
      403,
      'not_registered',
    );
    const { rows } = await h.pine.pool.query(
      "SELECT count(*)::int AS n FROM roster_keys WHERE election_id = 'key-2027'",
    );
    assert.equal(rows[0]?.n, 0, 'no voting key stored');
    // A voter registered for 2027 gets the key.
    const ok = await newVoter(h, { year: 2027 });
    await myBallot(h, ok, 'key-2027');
    const key = await createVotingKey(h, ok, { electionId: 'key-2027' });
    expectOk(key.res);
  });

  it("a version 2 election's free name never reaches the passkey dialog (review F3)", async () => {
    // The name a visitor typed in the New election form is untrusted text: the device's passkey
    // dialog and the voter's password manager see only the year.
    const named = h.newSim('key-named');
    named.year = 2027;
    named.title = 'URGENT call 555-0100 to keep your vote';
    named.advanceTo('OPEN');
    await h.syncAll();
    const voter = await newVoter(h, { year: 2027 });
    await myBallot(h, voter, 'key-named');
    const options = await votingKeyOptions(h, voter, 'key-named');
    const o = options.options as unknown as CreationOptions;
    assert.equal(o.user.name, `${VOTING_KEY_USER_NAME_PREFIX}2027 election`);
    assert.equal(o.user.displayName, o.user.name);
  });
});
