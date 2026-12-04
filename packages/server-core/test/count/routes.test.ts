// The count's public reads and the visitor limits (Phase 5b spec 7.1, 7.2, 7.3.4, 10.2):
// GET /totals (409 before the election closed, 404 for a county out of scope, a hash that
// recomputes), GET /results for no basis, a refused basis and an accepted one (every entry verifies
// under the tier's pinned key), GET /reconcile/summary; the per-client limits of /results and
// /totals and the visitor-only limits of /reconcile/summary, /reconcile + /reconcile/tcs and
// /alerts + /reconcile/status (production + cf-connecting-ip limited; dev web mode and the local
// class not); signed tier GETs exempt.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { countBasisHash, verifyResultEntry } from '@vs/crypto/election';
import { bytesToB64u, totalsJsonHash } from '@vs/crypto/ledger';
import {
  ReconcileSummarySchema,
  TierResultsSchema,
  TierTotalsSchema,
  type TierResults,
} from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import {
  buildTierApp,
  computeReconcileSnapshot,
  signRequest,
  snapshotDigest,
  type TierContext,
} from '../../src/index.js';
import { createCountExtension, type CountExtension } from '../../src/count/index.js';
import { setElectionState } from '../helpers/db.js';
import { identityOf, type Follower } from '../lifecycle/helpers.js';
import {
  buildBasis,
  countPath,
  countView,
  countyData,
  digestOf,
  ELECTION,
  honestCounties,
  makeWorld,
  signBasis,
  startCountFollower,
  stubWorld,
  trusteeShares,
  type CountWorld,
  type StubPeers,
} from './helpers.js';

const VISITOR = { 'cf-connecting-ip': '2001:db8::7' };

describe('count routes', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let world: CountWorld;
  let f: Follower;
  let peers: StubPeers;
  let count: CountExtension;
  let dev: FastifyInstance;
  let prod: FastifyInstance;

  const appFor = async (ctx: TierContext, ext: CountExtension, webMode: 'dev' | 'production') => {
    const app = buildTierApp({
      tier: ctx.tier,
      jurisdictions: ctx.jurisdictions,
      identity: ctx.identity,
      pool: ctx.pool,
      board: ctx.board,
      reconciler: null,
      logger: false,
      webMode,
      extensions: [ext],
      env: ctx.env,
    });
    await app.ready();
    return app;
  };

  before(async () => {
    world = makeWorld();
    f = await startCountFollower(world, 'county');
    peers = stubWorld(world, countView(world, null, null, null));
    count = createCountExtension(f.ctx, { peers });
    dev = await appFor(f.ctx, count, 'dev');
    const prodCtx: TierContext = { ...f.ctx, env: { ...f.ctx.env, webMode: 'production' } };
    prod = await appFor(prodCtx, createCountExtension(prodCtx, { peers }), 'production');
  });
  after(async () => {
    await dev?.close();
    await prod?.close();
    await f?.close();
  });

  const signedHeaders = (path: string, tierId = 'aurora'): Record<string, string> =>
    signRequest(identityOf(world.identities, tierId), {
      method: 'GET',
      path,
      audience: 'pine',
      body: new Uint8Array(0),
      nowMs: Date.now(),
    });

  it('GET /totals: closed elections only, scope only, a hash that recomputes', async () => {
    await setElectionState(f.pool, 'still-open', 'OPEN');
    let res = await dev.inject({ method: 'GET', url: '/totals?election=still-open&county=pine' });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, 'election_not_closed');
    res = await dev.inject({ method: 'GET', url: '/totals?election=never-heard&county=pine' });
    assert.equal(res.statusCode, 409);
    res = await dev.inject({ method: 'GET', url: `/totals?election=${ELECTION}&county=cedar` });
    assert.equal(res.statusCode, 404);
    assert.equal(res.json().error, 'county_not_in_scope');
    res = await dev.inject({ method: 'GET', url: `/totals?election=${ELECTION}` });
    assert.equal(res.statusCode, 400);
    res = await dev.inject({ method: 'GET', url: `/totals?election=${ELECTION}&county=pine` });
    assert.equal(res.statusCode, 200);
    const t = TierTotalsSchema.parse(res.json());
    assert.equal(t.tier, 'pine');
    assert.equal(t.state, 'TALLYING');
    assert.equal(bytesToB64u(totalsJsonHash(t.totals)), t.totalsHash);
    assert.equal(t.totalsHash, digestOf(ELECTION, countyData(world, 'pine')).totalsHash);
    assert.deepEqual(t.totals, countyData(world, 'pine').totals);
  });

  it('GET /reconcile/summary: every county of the scope with its roster size', async () => {
    const res = await dev.inject({ method: 'GET', url: `/reconcile/summary?election=${ELECTION}` });
    assert.equal(res.statusCode, 200);
    const s = ReconcileSummarySchema.parse(res.json());
    assert.equal(s.counties.length, 1);
    const snap = await computeReconcileSnapshot(f.pool, 'pine', ELECTION, 'pine');
    assert.deepEqual(snapshotDigest(s.counties[0]!.snapshot), snapshotDigest(snap));
    assert.equal(s.counties[0]!.rosterAliases, 0);
    assert.equal(
      (await dev.inject({ method: 'GET', url: '/reconcile/summary?election=Bad!' })).statusCode,
      400,
    );
  });

  it('GET /results: none, refused, then accepted with entries that verify', async () => {
    const get = async (): Promise<TierResults> => {
      const res = await dev.inject({ method: 'GET', url: `/results?election=${ELECTION}` });
      assert.equal(res.statusCode, 200);
      return TierResultsSchema.parse(res.json());
    };
    let r = await get();
    assert.equal(r.state, 'TALLYING');
    assert.deepEqual(r.basis, {
      status: 'none',
      basisHash: null,
      reason: null,
      detail: null,
      checks: [],
    });
    assert.deepEqual(r.shares, []);
    assert.deepEqual(r.results, []);
    const unknown = await dev.inject({ method: 'GET', url: '/results?election=nobody-knows' });
    assert.equal(TierResultsSchema.parse(unknown.json()).state, null);

    // A basis signed by someone other than federal: refused, nothing stored.
    const basis = buildBasis(world, honestCounties(world));
    const forged = signBasis(world, basis, identityOf(world.identities, 'cedar'));
    peers.set('federal', countPath, {
      status: 200,
      body: countView(world, forged, countBasisHash(basis), null),
    });
    await count.runOnce!();
    r = await get();
    assert.equal(r.basis.status, 'refused');
    assert.equal(r.basis.reason, 'bad_signature');
    assert.equal(r.basis.basisHash, countBasisHash(basis));
    assert.deepEqual(r.results, []);

    // The real basis and every share.
    const signed = signBasis(world, basis);
    const basisHash = countBasisHash(basis);
    peers.set('federal', countPath, {
      status: 200,
      body: countView(world, signed, basisHash, trusteeShares(world, basis)),
    });
    await count.runOnce!();
    r = await get();
    assert.equal(r.basis.status, 'accepted');
    assert.equal(r.basis.basisHash, basisHash);
    assert.equal(r.basis.checks.length, 1);
    assert.equal(r.shares.length, world.manifest.trustees.length);
    assert.ok(r.shares.every((s) => s.status === 'stored' && s.boardSeq !== null));
    assert.equal(r.results.length, 1);
    for (const entry of r.results) {
      const v = verifyResultEntry(entry, {
        tierId: 'pine',
        tierPublicKey: identityOf(world.identities, 'pine').publicKeyB64u,
        electionId: ELECTION,
        basisHash,
        countyIds: ['pine'],
      });
      assert.ok(v.ok, JSON.stringify(v));
      // Another tier's key does not verify it.
      assert.equal(
        verifyResultEntry(entry, {
          tierId: 'pine',
          tierPublicKey: identityOf(world.identities, 'aurora').publicKeyB64u,
          electionId: ELECTION,
          basisHash,
          countyIds: ['pine'],
        }).ok,
        false,
      );
    }
  });

  it('limits /results and /totals per client, signed tier requests exempt', async () => {
    const url = `/results?election=${ELECTION}`;
    let last = 0;
    for (let i = 0; i < 121; i++) {
      last = (await prod.inject({ method: 'GET', url, headers: VISITOR })).statusCode;
    }
    assert.equal(last, 429);
    const signed = await prod.inject({
      method: 'GET',
      url,
      headers: { ...VISITOR, ...signedHeaders(url) },
    });
    assert.equal(signed.statusCode, 200);
    // A replayed signature is a visitor again.
    const headers = { ...VISITOR, ...signedHeaders(url) };
    assert.equal((await prod.inject({ method: 'GET', url, headers })).statusCode, 200);
    assert.equal((await prod.inject({ method: 'GET', url, headers })).statusCode, 429);

    const totals = `/totals?election=${ELECTION}&county=pine`;
    for (let i = 0; i < 61; i++) {
      last = (await prod.inject({ method: 'GET', url: totals, headers: VISITOR })).statusCode;
    }
    assert.equal(last, 429);
  });

  it('limits the reconcile and alert reads for visitors of the public site only', async () => {
    const summary = `/reconcile/summary?election=${ELECTION}`;
    const reconcile = `/reconcile?election=${ELECTION}&county=pine`;
    const tcs = `/reconcile/tcs?election=${ELECTION}&county=pine`;
    const hammer = async (
      app: FastifyInstance,
      urls: string[],
      n: number,
      headers: Record<string, string> = {},
    ): Promise<number> => {
      let status = 0;
      for (let i = 0; i < n; i++) {
        status = (await app.inject({ method: 'GET', url: urls[i % urls.length]!, headers }))
          .statusCode;
      }
      return status;
    };
    // Visitors in production: 60 summaries, 120 reconcile reads (both routes), 60 alert reads.
    assert.equal(await hammer(prod, [summary], 60, VISITOR), 200);
    assert.equal(await hammer(prod, [summary], 1, VISITOR), 429);
    assert.equal(await hammer(prod, [reconcile, tcs], 120, VISITOR), 200);
    assert.equal(await hammer(prod, [tcs], 1, VISITOR), 429);
    assert.equal(await hammer(prod, ['/alerts', '/reconcile/status'], 60, VISITOR), 200);
    assert.equal(await hammer(prod, ['/alerts'], 1, VISITOR), 429);
    // Signed tier requests pass even then.
    const signed = await prod.inject({
      method: 'GET',
      url: summary,
      headers: { ...VISITOR, ...signedHeaders(summary, 'federal') },
    });
    assert.equal(signed.statusCode, 200);
    // The local class (no header, loopback) and dev web mode are never limited here.
    assert.equal(await hammer(prod, [summary, reconcile, '/alerts'], 200), 200);
    assert.equal(await hammer(dev, [summary, reconcile, '/alerts'], 200, VISITOR), 200);
  });
});
