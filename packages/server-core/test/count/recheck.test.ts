// A follower's re-check of federal's count basis (Phase 5b spec 7.3.3 step 2, 10.2), with stub
// peers: a valid basis is accepted with its checks recorded; every checkCountBasis reason is
// refused; a basis that misstates this tier's own snapshot (basis_misstates_self) or federal's
// (basis_misstates_federal) is refused as equivocation (THREAT_MODEL S23); federal's summary
// unreachable postpones the re-check; a peer that differs or does not answer is recorded as
// evidence, never a refusal.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { bytesToB64u } from '@vs/crypto/ledger';
import type { CountBasis, SignedCountBasis, SnapshotDigest } from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { recheckBasis } from '../../src/count/index.js';
import { insertTestBallot } from '../helpers/db.js';
import { aliasN, tcN } from '../helpers/fixtures.js';
import { identityOf, type Follower } from '../lifecycle/helpers.js';
import {
  basisCounty,
  buildBasis,
  countView,
  countyData,
  digestOf,
  ELECTION,
  honestCounties,
  honestSummaries,
  makeWorld,
  signBasis,
  startCountFollower,
  stubWorld,
  summaryOf,
  summaryPath,
  type CountWorld,
} from './helpers.js';

// Another ballot list with the same sealed totals (so the totals still fit the ballot style).
const other = (d: SnapshotDigest): SnapshotDigest => ({
  ...d,
  activeSetHash: bytesToB64u(randomBytes(32)),
});

describe('count basis re-check', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let world: CountWorld;
  let f: Follower;

  before(async () => {
    world = makeWorld();
    f = await startCountFollower(world, 'county');
  });
  after(async () => {
    await f?.close();
  });

  const recheck = (
    signed: SignedCountBasis,
    peers = stubWorld(world, countView(world, null, null, null)),
  ) =>
    recheckBasis({
      ctx: f.ctx,
      peers,
      electionId: ELECTION,
      signed,
      manifest: world.manifest,
      manifestHash: world.manifestHash,
      tallyingRecord: { record: world.record5, recordHash: world.record5Hash },
    });

  it('accepts a valid basis and records its checks for the counties of its scope', async () => {
    const signed = signBasis(world, buildBasis(world, honestCounties(world)));
    const out = await recheck(signed);
    assert.equal(out.status, 'accepted', JSON.stringify(out));
    if (out.status !== 'accepted') return;
    assert.deepEqual(out.checks, [
      { countyId: 'pine', self: 'same', federal: 'same', peer: 'same', ownTotals: 'agreed' },
    ]);
  });

  it('refuses every reason checkCountBasis gives', async () => {
    const honest = buildBasis(world, honestCounties(world));
    const cases: [string, SignedCountBasis][] = [];
    const resigned = (mutate: (b: CountBasis) => void): SignedCountBasis => {
      const b = structuredClone(honest);
      mutate(b);
      return signBasis(world, b);
    };
    cases.push([
      'malformed',
      { ...signBasis(world, honest), signature: 'AAAA' } as unknown as SignedCountBasis,
    ]);
    cases.push(['bad_signature', signBasis(world, honest, identityOf(world.identities, 'pine'))]);
    const withheldAll = honest.counties.map((c) =>
      basisCounty(world, c.countyId, ['unreachable', 'unreachable', 'unreachable'], []),
    );
    cases.push([
      'wrong_election',
      resigned((b) => {
        b.electionId = 'another-election';
        b.counties = withheldAll;
      }),
    ]);
    cases.push([
      'manifest_mismatch',
      resigned((b) => (b.manifestHash = bytesToB64u(randomBytes(32)))),
    ]);
    cases.push([
      'record_mismatch',
      resigned((b) => (b.tallyingRecordHash = bytesToB64u(randomBytes(32)))),
    ]);
    cases.push(['counties_mismatch', resigned((b) => b.counties.reverse())]);
    cases.push([
      'observations_mismatch',
      resigned((b) => (b.counties[0]!.observations[1].tier = 'borealis')),
    ]);
    cases.push([
      'outcome_mismatch',
      resigned((b) => {
        b.counties[0]!.outcome = 'two_of_three';
        b.counties[0]!.oddTier = 'pine';
      }),
    ]);
    cases.push([
      'totals_mismatch',
      resigned((b) => {
        const opts = b.counties[0]!.totals!.contests[0]!.options;
        const a = opts[0]!.alpha;
        opts[0]!.alpha = opts[1]!.alpha;
        opts[1]!.alpha = a;
      }),
    ]);
    for (const [reason, signed] of cases) {
      const out = await recheck(signed);
      assert.equal(out.status, 'refused', `${reason}: ${JSON.stringify(out)}`);
      if (out.status === 'refused') assert.equal(out.reason, reason);
    }
  });

  it("refuses a basis that misstates federal's own snapshot, and postpones when federal is down", async () => {
    const signed = signBasis(world, buildBasis(world, honestCounties(world)));
    const summaries = honestSummaries(world);
    const pine = digestOf(ELECTION, countyData(world, 'pine'));
    const cedar = digestOf(ELECTION, countyData(world, 'cedar'));
    const harbor = digestOf(ELECTION, countyData(world, 'harbor'));
    summaries.set(
      'federal',
      summaryOf('federal', 'federal', [
        ['pine', other(pine)],
        ['cedar', cedar],
        ['harbor', harbor],
      ]),
    );
    const out = await recheck(
      signed,
      stubWorld(world, countView(world, null, null, null), summaries),
    );
    assert.equal(out.status, 'refused');
    if (out.status === 'refused') {
      assert.equal(out.reason, 'basis_misstates_federal');
      assert.equal(out.countyId, 'pine');
    }

    const down = stubWorld(world, countView(world, null, null, null));
    down.set('federal', summaryPath, 'timeout');
    assert.equal((await recheck(signed, down)).status, 'postponed');
  });

  it('records a peer that differs or does not answer as evidence only', async () => {
    const signed = signBasis(world, buildBasis(world, honestCounties(world)));
    const summaries = honestSummaries(world);
    summaries.set(
      'aurora',
      summaryOf('aurora', 'state', [
        ['pine', other(digestOf(ELECTION, countyData(world, 'pine')))],
        ['cedar', digestOf(ELECTION, countyData(world, 'cedar'))],
      ]),
    );
    const before = f.logs.length;
    const out = await recheck(
      signed,
      stubWorld(world, countView(world, null, null, null), summaries),
    );
    assert.equal(out.status, 'accepted');
    if (out.status === 'accepted') assert.equal(out.checks[0]!.peer, 'differs');
    assert.ok(
      f.logs
        .slice(before)
        .some(
          (l) =>
            l.level === 'error' &&
            l.message === "count: a peer's snapshot differs from the count basis",
        ),
    );

    const down = stubWorld(world, countView(world, null, null, null));
    down.set('aurora', summaryPath, 'network');
    const out2 = await recheck(signed, down);
    assert.equal(out2.status, 'accepted');
    if (out2.status === 'accepted') assert.equal(out2.checks[0]!.peer, 'unreachable');
  });

  it('accepts a basis that did not observe this tier, and records its own totals as differing', async () => {
    // Pine unreachable at the look: two of three (aurora + federal) agree on other totals.
    const pine = countyData(world, 'pine');
    const agreedDigest = other(digestOf(ELECTION, pine));
    const counties = honestCounties(world);
    counties[0] = basisCounty(world, 'pine', ['unreachable', agreedDigest, agreedDigest], [pine]);
    const summaries = honestSummaries(world);
    summaries.set(
      'federal',
      summaryOf('federal', 'federal', [
        ['pine', agreedDigest],
        ['cedar', digestOf(ELECTION, countyData(world, 'cedar'))],
        ['harbor', digestOf(ELECTION, countyData(world, 'harbor'))],
      ]),
    );
    summaries.set(
      'aurora',
      summaryOf('aurora', 'state', [
        ['pine', agreedDigest],
        ['cedar', digestOf(ELECTION, countyData(world, 'cedar'))],
      ]),
    );
    const signed = signBasis(world, buildBasis(world, counties));
    const out = await recheck(
      signed,
      stubWorld(world, countView(world, null, null, null), summaries),
    );
    assert.equal(out.status, 'accepted', JSON.stringify(out));
    if (out.status === 'accepted') {
      assert.deepEqual(out.checks[0], {
        countyId: 'pine',
        self: 'not_observed',
        federal: 'same',
        peer: 'same',
        ownTotals: 'agreed', // same totals hash, other ballot list
      });
    }
  });

  it('refuses a county withheld as totals_malformed when its own agreed totals fit (F1)', async () => {
    const pine = countyData(world, 'pine');
    const d = digestOf(ELECTION, pine);
    const counties = honestCounties(world);
    counties[0] = {
      ...basisCounty(world, 'pine', [d, d, d], [pine]),
      outcome: 'withheld',
      oddTier: null,
      reason: 'totals_malformed',
      agreed: null,
      totals: null,
    };
    const out = await recheck(signBasis(world, buildBasis(world, counties)));
    assert.equal(out.status, 'refused', JSON.stringify(out));
    if (out.status === 'refused') {
      assert.equal(out.reason, 'basis_misstates_totals');
      assert.equal(out.countyId, 'pine');
    }
  });

  it('logs, but accepts, totals_unavailable where this tier held the agreed totals (F1)', async () => {
    // Pine and aurora agree; federal is the odd one and says it could not fetch the totals.
    const pine = countyData(world, 'pine');
    const d = digestOf(ELECTION, pine);
    const fedOdd = other(d);
    const counties = honestCounties(world);
    counties[0] = {
      ...basisCounty(world, 'pine', [d, d, fedOdd], [pine]),
      outcome: 'withheld',
      oddTier: null,
      reason: 'totals_unavailable',
      agreed: null,
      totals: null,
    };
    const summaries = honestSummaries(world);
    summaries.set(
      'federal',
      summaryOf('federal', 'federal', [
        ['pine', fedOdd],
        ['cedar', digestOf(ELECTION, countyData(world, 'cedar'))],
        ['harbor', digestOf(ELECTION, countyData(world, 'harbor'))],
      ]),
    );
    const before = f.logs.length;
    const out = await recheck(
      signBasis(world, buildBasis(world, counties)),
      stubWorld(world, countView(world, null, null, null), summaries),
    );
    assert.equal(out.status, 'accepted', JSON.stringify(out));
    assert.ok(
      f.logs
        .slice(before)
        .some(
          (l) =>
            l.level === 'error' &&
            l.message === 'count: the basis withholds a county whose agreed totals this tier holds',
        ),
    );
  });

  it('refuses a basis that misstates its own snapshot (its database changed after the look)', async () => {
    const signed = signBasis(world, buildBasis(world, honestCounties(world)));
    await insertTestBallot(f.pool, f.ctx.board, {
      electionId: ELECTION,
      countyId: 'pine',
      alias: aliasN(999),
      seq: 1,
      tc: tcN('late'),
    });
    const out = await recheck(signed);
    assert.equal(out.status, 'refused');
    if (out.status === 'refused') {
      assert.equal(out.reason, 'basis_misstates_self');
      assert.equal(out.countyId, 'pine');
      assert.equal(out.basisHash.length, 43);
    }
  });
});
