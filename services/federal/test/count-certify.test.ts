// Certify (Phase 5b spec 7.4.6, 10.2; DESIGN 12): with stub followers serving signed results,
// shares_missing; results_missing (a tier that does not answer, one with no basis yet, one missing
// a county); basis_refused; results_mismatch (another basis, a result that does not verify under
// the tier's pinned key, disputed where the tier agrees with the basis, other numbers); odd tiers
// and withheld counties are not required; success signs record 6 with its audit row. Nothing is
// written on any refusal.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  CountViewSchema,
  ElectionDetailSchema,
  RESULT_FORMAT,
  type CountBasis,
  type ResultBody,
} from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import {
  castCounty,
  countedBody,
  startCountRig,
  type ClosedElection,
  type CountRig,
} from './helpers/count-rig.js';

function errorOf(res: { json(): unknown }): { error: string; message?: string } {
  return res.json() as { error: string; message?: string };
}

describe('federal: certify', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let rig: CountRig;

  before(async () => {
    rig = await startCountRig();
  });
  after(async () => {
    await rig?.close();
  });

  const certify = (id: string, body: unknown = { confirm: true }, authorization?: string | null) =>
    rig.inject('POST', `/elections/${id}/certify`, {
      body,
      ...(authorization !== undefined ? { authorization } : {}),
    });
  const expectError = async (
    res: Promise<{ statusCode: number; json(): unknown }>,
    status: number,
    code: string,
  ): Promise<string> => {
    const r = await res;
    const body = errorOf(r);
    assert.equal(r.statusCode, status, JSON.stringify(body));
    assert.equal(body.error, code, JSON.stringify(body));
    return body.message ?? '';
  };
  const startCount = async (
    el: ClosedElection,
  ): Promise<{ basis: CountBasis; basisHash: string }> => {
    const r = await rig.inject('POST', `/elections/${el.id}/start-count`, {
      body: { confirm: true },
    });
    assert.equal(r.statusCode, 201, r.body);
    const view = CountViewSchema.parse(r.json());
    return { basis: view.basis!.basis, basisHash: view.basisHash! };
  };
  const uploadAll = async (el: ClosedElection, basis: CountBasis, basisHash: string) => {
    for (const t of el.manifest.trustees) {
      const r = await rig.inject('POST', `/elections/${el.id}/shares`, {
        body: rig.sharesFile(el, t.trusteeId, basis, basisHash),
      });
      assert.equal(r.statusCode, 201, r.body);
    }
  };
  /** The honest counted body of `countyId` as `tierId` would sign it. */
  const honestBody = (
    el: ClosedElection,
    basis: CountBasis,
    basisHash: string,
    tierId: string,
    countyId: string,
  ): ResultBody => {
    const c = basis.counties.find((x) => x.countyId === countyId)!;
    return countedBody(
      el.id,
      tierId,
      basisHash,
      countyId,
      c.agreed!.totalsHash,
      c.agreed!.ballotCount,
      el.data.get(countyId)!.expected,
    );
  };
  const scopes: Record<string, string[]> = {
    aurora: ['pine', 'cedar'],
    borealis: ['harbor'],
    pine: ['pine'],
    cedar: ['cedar'],
    harbor: ['harbor'],
  };
  const serveHonest = (el: ClosedElection, basis: CountBasis, basisHash: string) => {
    for (const [tierId, scope] of Object.entries(scopes)) {
      rig.peers.set(tierId, `/results?election=${el.id}`, {
        status: 200,
        body: rig.tierResults(
          el,
          tierId,
          basisHash,
          scope.map((c) => honestBody(el, basis, basisHash, tierId, c)),
        ),
      });
    }
  };
  const records = async (id: string): Promise<number> =>
    ElectionDetailSchema.parse((await rig.inject('GET', `/elections/${id}`)).json()).records.length;

  it('refuses in order; every agreeing tier must publish exactly federal numbers; then record 6', async () => {
    const el = await rig.closedElection('certify-main', { pine: 2, cedar: 1 });
    rig.honestFollowers(el);
    await expectError(certify(el.id, { confirm: true }, null), 401, 'unauthenticated');
    await expectError(certify('BAD_ID'), 400, 'bad_request');
    await expectError(certify(el.id, {}), 400, 'bad_request');
    await expectError(certify('nobody'), 404, 'unknown_election');
    await expectError(certify(el.id), 409, 'invalid_state'); // CLOSED
    const { basis, basisHash } = await startCount(el);
    let m = await expectError(certify(el.id), 409, 'shares_missing');
    assert.ok(m.includes(el.manifest.trustees[0]!.trusteeId));
    await uploadAll(el, basis, basisHash);

    // Nobody answers yet.
    m = await expectError(certify(el.id), 409, 'results_missing');
    assert.match(m, /did not answer/);
    serveHonest(el, basis, basisHash);
    const path = `/results?election=${el.id}`;
    const serve = (tierId: string, body: unknown) =>
      rig.peers.set(tierId, path, { status: 200, body });
    const pineBody = honestBody(el, basis, basisHash, 'pine', 'pine');

    serve('pine', rig.tierResults(el, 'pine', null, []));
    m = await expectError(certify(el.id), 409, 'results_missing');
    assert.equal(m, 'pine has not published its result for pine yet');
    serve(
      'aurora',
      rig.tierResults(el, 'aurora', basisHash, [
        honestBody(el, basis, basisHash, 'aurora', 'pine'),
      ]),
    );
    serve('pine', rig.tierResults(el, 'pine', basisHash, [pineBody]));
    m = await expectError(certify(el.id), 409, 'results_missing');
    assert.equal(m, 'aurora has not published its result for cedar yet');
    serveHonest(el, basis, basisHash);

    serve(
      'pine',
      rig.tierResults(el, 'pine', basisHash, [], {
        status: 'refused',
        reason: 'basis_misstates_self',
      }),
    );
    m = await expectError(certify(el.id), 409, 'basis_refused');
    assert.equal(m, 'pine refused the count basis (basis_misstates_self)');

    const otherHash = basisHash.replace(/^./, (c) => (c === 'A' ? 'B' : 'A'));
    serve('pine', rig.tierResults(el, 'pine', otherHash, [{ ...pineBody, basisHash: otherHash }]));
    m = await expectError(certify(el.id), 409, 'results_mismatch');
    assert.equal(m, 'pine holds another count basis');

    serve(
      'pine',
      rig.tierResults(el, 'pine', basisHash, [pineBody], { signer: rig.identities.get('cedar')! }),
    );
    m = await expectError(certify(el.id), 409, 'results_mismatch');
    assert.equal(m, "pine's result for pine does not verify under its pinned key");

    const disputed: ResultBody = {
      ...pineBody,
      status: 'disputed',
      contests: null,
      reason: 'totals_differ',
    };
    serve('pine', rig.tierResults(el, 'pine', basisHash, [disputed]));
    m = await expectError(certify(el.id), 409, 'results_mismatch');
    assert.equal(m, 'pine says disputed for pine, but it agrees with the count basis');

    const wrong = structuredClone(pineBody);
    const opts = wrong.contests![0]!.options;
    opts[0]!.count += 1;
    opts[1]!.count = Math.max(0, opts[1]!.count - 1);
    serve('pine', rig.tierResults(el, 'pine', basisHash, [wrong]));
    m = await expectError(certify(el.id), 409, 'results_mismatch');
    assert.equal(m, "pine's numbers for pine differ from federal's count");

    rig.peers.set('cedar', path, 'timeout');
    serve('pine', rig.tierResults(el, 'pine', basisHash, [pineBody]));
    m = await expectError(certify(el.id), 409, 'results_missing');
    assert.equal(m, 'cedar did not answer');

    assert.equal(await records(el.id), 5);
    const { rows: none } = await rig.db.query(
      "SELECT 1 FROM election_admin_actions WHERE election_id = $1 AND action = 'certify'",
      [el.id],
    );
    assert.equal(none.length, 0);

    serveHonest(el, basis, basisHash);
    const ok = await certify(el.id);
    assert.equal(ok.statusCode, 200, ok.body);
    const detail = ElectionDetailSchema.parse(ok.json());
    assert.equal(detail.state, 'CERTIFIED');
    assert.equal(detail.records.length, 6);
    assert.equal(detail.records[5]!.record.to, 'CERTIFIED');
    const { rows } = await rig.db.query<{ detail: unknown }>(
      "SELECT detail FROM election_admin_actions WHERE election_id = $1 AND action = 'certify'",
      [el.id],
    );
    assert.deepEqual(
      rows.map((r) => r.detail),
      [{ seq: 6, counted: 3, withheld: 0 }],
    );
    await expectError(certify(el.id), 409, 'invalid_state');
  });

  it('odd tiers may say disputed and withheld counties are not required', async () => {
    const el = await rig.closedElection('certify-odd', { pine: 2, cedar: 2, harbor: 1 });
    rig.honestFollowers(el);
    // Pine's database was stuffed (pine is the odd tier); harbor's county and state are down.
    const stuffed = castCounty(el.manifest, 'pine', 3);
    rig.serveSummary(el, 'pine', [stuffed]);
    rig.peers.set('harbor', `/election-status/${el.id}`, 'timeout');
    rig.peers.set('borealis', `/election-status/${el.id}`, 'network');
    const { basis, basisHash } = await startCount(el);
    assert.deepEqual(
      basis.counties.map((c) => [c.countyId, c.outcome, c.oddTier, c.reason]),
      [
        ['pine', 'two_of_three', 'pine', null],
        ['cedar', 'agreed', null, null],
        ['harbor', 'withheld', null, 'too_few_observations'],
      ],
    );
    await uploadAll(el, basis, basisHash);
    const path = `/results?election=${el.id}`;
    rig.peers.set('aurora', path, {
      status: 200,
      body: rig.tierResults(el, 'aurora', basisHash, [
        honestBody(el, basis, basisHash, 'aurora', 'pine'),
        honestBody(el, basis, basisHash, 'aurora', 'cedar'),
      ]),
    });
    rig.peers.set('cedar', path, {
      status: 200,
      body: rig.tierResults(el, 'cedar', basisHash, [
        honestBody(el, basis, basisHash, 'cedar', 'cedar'),
      ]),
    });
    const disputed: ResultBody = {
      format: RESULT_FORMAT,
      electionId: el.id,
      countyId: 'pine',
      tier: 'pine',
      basisHash,
      status: 'disputed',
      totalsHash: basis.counties[0]!.observations[0].digest!.totalsHash,
      ballotCount: 3,
      contests: null,
      reason: 'totals_differ',
    };
    rig.peers.set('pine', path, {
      status: 200,
      body: rig.tierResults(el, 'pine', basisHash, [disputed]),
    });
    // harbor and borealis never answer: harbor is withheld, so nobody is asked about it.
    const ok = await certify(el.id);
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ElectionDetailSchema.parse(ok.json()).state, 'CERTIFIED');
    const { rows } = await rig.db.query<{ detail: unknown }>(
      "SELECT detail FROM election_admin_actions WHERE election_id = $1 AND action = 'certify'",
      [el.id],
    );
    assert.deepEqual(
      rows.map((r) => r.detail),
      [{ seq: 6, counted: 2, withheld: 1 }],
    );
    const { rows: own } = await rig.db.query<{ county_id: string; status: string }>(
      'SELECT county_id, status FROM results WHERE election_id = $1 ORDER BY county_id',
      [el.id],
    );
    assert.deepEqual(own, [
      { county_id: 'cedar', status: 'counted' },
      { county_id: 'harbor', status: 'withheld' },
      { county_id: 'pine', status: 'counted' },
    ]);
  });
});
