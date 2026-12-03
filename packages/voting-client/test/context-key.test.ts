// loadBallotContext (every refusal reason), createVotingKey and waitForVotingKeyReady.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { signManifest } from '@vs/crypto/election';
import {
  createVotingKey,
  loadBallotContext,
  ManifestRefusedError,
  TierCallError,
  waitForVotingKeyReady,
} from '../src/index.js';
import {
  ALIAS,
  COUNTY,
  ELECTION,
  FEDERAL_SIGNER,
  fakeCreate,
  json,
  makeDetail,
  makeManifest,
  makeRecords,
  makeWorld,
  MANIFEST,
  MANIFEST_HASH,
  SIGNED_MANIFEST,
  TOKEN,
} from './fixtures.js';

const who = { countyId: COUNTY, electionId: ELECTION, token: TOKEN };

const refusedWith = (reason: string) => (e: unknown) =>
  e instanceof ManifestRefusedError && e.reason === reason;

describe('loadBallotContext', () => {
  test('a verified context', async () => {
    const w = makeWorld();
    const ctx = await loadBallotContext(w.env, who);
    assert.equal(ctx.alias, ALIAS);
    assert.equal(ctx.manifestHash, MANIFEST_HASH);
    assert.equal(ctx.jointKey, MANIFEST.jointKey);
    assert.equal(ctx.title, MANIFEST.title);
    assert.equal(ctx.nextSeq, 1);
    assert.equal(ctx.lastBallot, null);
    assert.deepEqual(ctx.votingKeys, []);
    assert.equal(ctx.votingKeysLeft, 10);
    assert.deepEqual(ctx.tiers, { county: 'pine', state: 'aurora', federal: 'federal' });
    assert.deepEqual(
      ctx.contests.map((c) => c.contestId),
      ['president', 'governor-aurora', 'sheriff-pine'],
    );
    assert.deepEqual(
      ctx.style.contests.map((c) => c.contestId),
      ctx.contests.map((c) => c.contestId),
    );
    assert.equal(ctx.contests[2]!.options[0]!.label, 'Indy Spruce');
    // the county call carried the session; federal's did not
    const county = w.requests.find((r) => r.tierId === 'pine')!;
    const federal = w.requests.find((r) => r.tierId === 'federal')!;
    assert.equal(county.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(federal.headers.authorization, undefined);
    assert.equal(federal.path, `/elections/${ELECTION}`);
  });

  test("the county's manifest must verify", async () => {
    const w = makeWorld();
    w.countyManifest = { ...SIGNED_MANIFEST, signature: 'A'.repeat(86) };
    await assert.rejects(loadBallotContext(w.env, who), refusedWith('county_manifest_refused'));
  });

  test("federal's manifest and records must verify", async () => {
    const w = makeWorld();
    w.detail = { ...makeDetail(), manifest: { ...SIGNED_MANIFEST, signature: 'A'.repeat(86) } };
    await assert.rejects(loadBallotContext(w.env, who), refusedWith('federal_manifest_refused'));

    const w2 = makeWorld();
    const records = makeRecords('OPEN');
    records[1] = { ...records[1]!, signature: records[0]!.signature };
    w2.detail = makeDetail(records);
    await assert.rejects(loadBallotContext(w2.env, who), refusedWith('federal_manifest_refused'));

    const w3 = makeWorld();
    w3.detail = { ...makeDetail(), manifest: null, manifestHash: null };
    await assert.rejects(loadBallotContext(w3.env, who), refusedWith('federal_manifest_refused'));
  });

  test("the county's manifest must be federal's", async () => {
    const w = makeWorld();
    w.countyManifest = signManifest(
      makeManifest({ closesAt: '2026-12-30T20:00:00.000Z' }),
      FEDERAL_SIGNER,
    );
    await assert.rejects(loadBallotContext(w.env, who), refusedWith('manifest_differs'));
  });

  test("federal's records must say OPEN", async () => {
    const w = makeWorld();
    w.detail = makeDetail(makeRecords('KEY_CEREMONY'));
    await assert.rejects(loadBallotContext(w.env, who), refusedWith('not_open'));
    const w2 = makeWorld();
    w2.detail = makeDetail(makeRecords('CLOSED'));
    await assert.rejects(loadBallotContext(w2.env, who), refusedWith('not_open'));
  });

  test('TierCallErrors pass through unchanged', async () => {
    const w = makeWorld();
    w.override = (r) =>
      r.tierId === 'pine' ? json(503, { error: 'election_not_open_yet' }) : undefined;
    await assert.rejects(
      loadBallotContext(w.env, who),
      (e: unknown) =>
        e instanceof TierCallError && e.code === 'election_not_open_yet' && e.tierId === 'pine',
    );
    const w2 = makeWorld();
    w2.override = (r) => (r.tierId === 'federal' ? json(404, { error: 'not_found' }) : undefined);
    await assert.rejects(
      loadBallotContext(w2.env, who),
      (e: unknown) => e instanceof TierCallError && e.status === 404 && e.tierId === 'federal',
    );
  });
});

describe('createVotingKey', () => {
  test('200: ready', async () => {
    const w = makeWorld();
    const created = await createVotingKey(w.env, { ...who, create: fakeCreate('k'.repeat(30)) });
    assert.deepEqual(created, { credentialId: 'k'.repeat(30), boardSeq: 11, ready: true });
    assert.deepEqual(
      w.requests.map((r) => `${r.method} ${r.path}`),
      ['POST /me/voting-key/options', 'POST /me/voting-key/verify'],
    );
    assert.deepEqual(JSON.parse(w.requests[0]!.body!), { electionId: ELECTION });
  });

  test('503 roster_not_stored: stored at the county, not ready yet', async () => {
    const w = makeWorld();
    w.rosterNotStored = true;
    const created = await createVotingKey(w.env, { ...who, create: fakeCreate('k'.repeat(30)) });
    assert.deepEqual(created, { credentialId: 'k'.repeat(30), boardSeq: null, ready: false });
  });

  test('409 (and any other error) throws', async () => {
    const w = makeWorld();
    w.override = (r) =>
      r.path === '/me/voting-key/verify' ? json(409, { error: 'credential_exists' }) : undefined;
    await assert.rejects(
      createVotingKey(w.env, { ...who, create: fakeCreate() }),
      (e: unknown) => e instanceof TierCallError && e.code === 'credential_exists',
    );
    const w2 = makeWorld();
    w2.override = (r) =>
      r.path === '/me/voting-key/verify' ? json(503, { error: 'internal' }) : undefined;
    await assert.rejects(
      createVotingKey(w2.env, { ...who, create: fakeCreate() }),
      (e: unknown) => e instanceof TierCallError && e.status === 503,
    );
  });
});

describe('waitForVotingKeyReady', () => {
  test('ready after 2 polls', async () => {
    const w = makeWorld();
    w.rosterNotStored = true;
    const created = await createVotingKey(w.env, { ...who, create: fakeCreate('k'.repeat(30)) });
    w.notReadyPolls = 2;
    const my = await waitForVotingKeyReady(w.env, {
      ...who,
      credentialId: created.credentialId,
      pollMs: 1000,
      maxWaitMs: 30_000,
    });
    assert.equal(my.votingKeys[0]!.ready, true);
    assert.equal(w.requests.filter((r) => r.path.startsWith('/me/ballot')).length, 3);
    assert.deepEqual(w.sleeps, [1000, 1000]);
  });

  test('times out with voting_key_not_ready', async () => {
    const w = makeWorld();
    w.rosterNotStored = true;
    await createVotingKey(w.env, { ...who, create: fakeCreate('k'.repeat(30)) });
    w.notReadyPolls = 1000;
    await assert.rejects(
      waitForVotingKeyReady(w.env, {
        ...who,
        credentialId: 'k'.repeat(30),
        pollMs: 1000,
        maxWaitMs: 3500,
      }),
      (e: unknown) =>
        e instanceof TierCallError && e.kind === 'timeout' && e.code === 'voting_key_not_ready',
    );
    assert.deepEqual(w.sleeps, [1000, 1000, 1000, 500]);
  });
});
