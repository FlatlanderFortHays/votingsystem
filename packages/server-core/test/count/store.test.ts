// The count's storage (Phase 5b spec 7.3.2, 10.2): count_basis, decryption_shares and results round
// trip through their writers (each with its board entry, the body word for word), shares come back
// in code-unit order whatever order they were stored in, and every reader refuses a corrupted row
// (written by a superuser with the append-only triggers off) instead of answering with it.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { countBasisHash } from '@vs/crypto/election';
import { RESULT_FORMAT, type BasisCheck, type ResultBody } from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { withTransaction } from '../../src/index.js';
import {
  listStoredResults,
  listStoredShares,
  readStoredBasis,
  storeCountBasis,
  storeResult,
  storeTrusteeShares,
} from '../../src/count/index.js';
import { superClient, type Follower } from '../lifecycle/helpers.js';
import {
  buildBasis,
  countyData,
  ELECTION,
  honestCounties,
  makeWorld,
  signBasis,
  startCountFollower,
  trusteeShares,
  type CountWorld,
} from './helpers.js';

describe('count storage', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let world: CountWorld;
  let f: Follower;

  before(async () => {
    world = makeWorld();
    f = await startCountFollower(world, 'county');
  });
  after(async () => {
    await f?.close();
  });

  it('round-trips the basis, the shares and a result, each with its board entry', async () => {
    const basis = buildBasis(world, honestCounties(world));
    const signed = signBasis(world, basis);
    const basisHash = countBasisHash(basis);
    const checks: BasisCheck[] = [
      { countyId: 'pine', self: 'same', federal: 'same', peer: 'same', ownTotals: 'agreed' },
    ];
    const at = new Date('2026-12-01T08:00:00.000Z');
    const { boardSeq } = await withTransaction(f.pool, (client) =>
      storeCountBasis(client, f.ctx.board, { signed, basisHash, checks, storedAt: at }),
    );
    const stored = await readStoredBasis(f.pool, ELECTION);
    assert.ok(stored);
    assert.equal(stored.basisHash, basisHash);
    assert.deepEqual(stored.signed, signed);
    assert.deepEqual(stored.checks, checks);
    assert.equal(stored.boardSeq, boardSeq);
    const entry = await f.ctx.board.get(f.pool, boardSeq);
    assert.equal(entry?.entryType, 'count_basis');
    assert.deepEqual(entry?.body, signed);
    assert.equal(await readStoredBasis(f.pool, 'other-election'), null);

    // Shares, stored in reverse order, come back sorted (trustee, county, contest, option).
    const shares = trusteeShares(world, basis);
    const first = world.manifest.trustees[0]!.trusteeId;
    const pineShares = shares
      .get(first)!
      .filter((s) => s.countyId === 'pine')
      .reverse();
    const s = await withTransaction(f.pool, (client) =>
      storeTrusteeShares(client, f.ctx.board, {
        electionId: ELECTION,
        trusteeId: first,
        basisHash,
        shares: pineShares,
        storedAt: at,
      }),
    );
    const rows = await listStoredShares(f.pool, ELECTION);
    assert.equal(rows.length, pineShares.length);
    const keys = rows.map((r) => `${r.share.contestId}/${r.share.optionId}`);
    assert.deepEqual(keys, [...keys].sort());
    assert.ok(rows.every((r) => r.boardSeq === s.boardSeq && r.trusteeId === first));
    assert.deepEqual(await listStoredShares(f.pool, ELECTION, 'nobody'), []);
    const shareEntry = await f.ctx.board.get(f.pool, s.boardSeq);
    assert.equal(shareEntry?.entryType, 'decryption_share');
    assert.equal((shareEntry?.body as { shares: unknown[] }).shares.length, pineShares.length);

    // A result.
    const body: ResultBody = {
      format: RESULT_FORMAT,
      electionId: ELECTION,
      countyId: 'pine',
      tier: 'pine',
      basisHash,
      status: 'counted',
      totalsHash: basis.counties[0]!.agreed!.totalsHash,
      ballotCount: countyData(world, 'pine').ballots,
      contests: countyData(world, 'pine').expected,
      reason: null,
    };
    const r = await withTransaction(f.pool, (client) =>
      storeResult(client, f.ctx.board, { body, storedAt: at }),
    );
    const results = await listStoredResults(f.pool, ELECTION);
    assert.deepEqual(results, [{ countyId: 'pine', body, boardSeq: r.boardSeq }]);
    assert.equal((await f.ctx.board.get(f.pool, r.boardSeq))?.entryType, 'result');
  });

  it('refuses to store a basis under a hash that is not its own, and an empty share set', async () => {
    const basis = buildBasis(world, honestCounties(world));
    const signed = signBasis(world, basis);
    await assert.rejects(
      withTransaction(f.pool, (client) =>
        storeCountBasis(client, f.ctx.board, {
          signed,
          basisHash: countBasisHash({ ...basis, at: '2027-01-01T00:00:00.000Z' }),
          checks: [],
          storedAt: new Date(),
        }),
      ),
      /does not match/,
    );
    await assert.rejects(
      withTransaction(f.pool, (client) =>
        storeTrusteeShares(client, f.ctx.board, {
          electionId: ELECTION,
          trusteeId: 'federal',
          basisHash: countBasisHash(basis),
          shares: [],
          storedAt: new Date(),
        }),
      ),
      /no decryption shares/,
    );
  });

  it('readers refuse a corrupted row', async () => {
    const db = await superClient('county');
    try {
      await db.query('SET session_replication_role = replica'); // triggers off (superuser only)
      await db.query(
        `UPDATE count_basis SET basis = jsonb_set(basis, '{at}', '"2027-01-01T00:00:00.000Z"')`,
      );
      await db.query(`UPDATE decryption_shares SET proof = '{"a": "x"}'::jsonb`);
      await db.query(`UPDATE results SET body = jsonb_set(body, '{contests}', '"many"')`);
    } finally {
      await db.end();
    }
    await assert.rejects(readStoredBasis(f.pool, ELECTION), /does not match/);
    await assert.rejects(listStoredShares(f.pool, ELECTION));
    await assert.rejects(listStoredResults(f.pool, ELECTION));
  });
});
