// Start the count (Phase 5b spec 7.4.2, 7.4.3, 10.2; DESIGN 12; THREAT_MODEL S01-S03, S23), with
// stub followers: every refusal in its order; the fresh look's observations (ok, unreachable with
// timeout / network / http_<status> / bad_response, not_closed with state:<STATE> / state:none /
// no_record / record_invalid / other_manifest); agreed and two-of-three counties naming the odd
// county, state or federal; federal odd -> the agreed totals fetched from the county (then the state
// when the county's totals do not hash to the agreed hash) and checked; no valid totals -> withheld
// totals_unavailable; record 5 and the signed basis in one transaction (board order state_change,
// count_basis); snapshot_changed when federal's own database moves during the look; concurrent
// starts sign one record 5; the audit row; no title or team name in any log line.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { checkCountBasis, electionRecordHash, signElectionRecord } from '@vs/crypto/election';
import {
  CountViewSchema,
  ElectionDetailSchema,
  TOTALS_FORMAT,
  type CountView,
  type ElectionRecord,
  type TierElectionStatus,
} from '@vs/shared';
import { bytesToB64u, totalsJsonHash } from '@vs/crypto/ledger';
import { underHarness } from '@vs/test-harness/env';
import { gatherObservations } from '../src/elections/gather.js';
import {
  castCounty,
  loadCounty,
  startCountRig,
  type ClosedElection,
  type CountRig,
  type CountyData,
} from './helpers/count-rig.js';

function errorOf(res: { json(): unknown }): { error: string; message?: string } {
  return res.json() as { error: string; message?: string };
}

describe(
  'federal: start the count',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    let rig: CountRig;

    before(async () => {
      rig = await startCountRig();
    });
    after(async () => {
      await rig?.close();
    });

    const start = (id: string, body: unknown = { confirm: true }, authorization?: string | null) =>
      rig.inject('POST', `/elections/${id}/start-count`, {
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
    const started = async (id: string): Promise<CountView> => {
      const r = await start(id);
      assert.equal(r.statusCode, 201, r.body);
      return CountViewSchema.parse(r.json());
    };
    const record5 = async (id: string): Promise<{ record: ElectionRecord; recordHash: string }> => {
      const detail = ElectionDetailSchema.parse(
        (await rig.inject('GET', `/elections/${id}`)).json(),
      );
      const five = detail.records[4];
      assert.ok(five, 'record 5');
      return { record: five.record, recordHash: electionRecordHash(five.record) };
    };
    const verifyBasis = async (el: ClosedElection, view: CountView) => {
      const check = checkCountBasis(view.basis, {
        cfg: rig.cfg,
        federalPublicKey: rig.cfg.federal.publicKey!,
        electionId: el.id,
        manifest: el.manifest,
        manifestHash: el.manifestHash,
        tallyingRecord: await record5(el.id),
      });
      assert.ok(check.ok, JSON.stringify(check));
      return check.basis;
    };
    const startCountRows = async (id: string) =>
      (
        await rig.db.query<{ detail: Record<string, unknown> }>(
          "SELECT detail FROM election_admin_actions WHERE election_id = $1 AND action = 'start_count'",
          [id],
        )
      ).rows;

    it('refuses in order: session, params, body, unknown election, wrong state; writes nothing', async () => {
      await expectError(start('nobody', { confirm: true }, null), 401, 'unauthenticated');
      await expectError(
        start('nobody', { confirm: true }, `Bearer fake-voter-${randomUUID()}`),
        403,
        'forbidden',
      );
      await expectError(start('BAD_ID', {}), 400, 'bad_request');
      await expectError(start('nobody', {}), 400, 'bad_request');
      await expectError(start('nobody', { confirm: false }), 400, 'bad_request');
      await expectError(start('nobody', { confirm: true, extra: 1 }), 400, 'bad_request');
      await expectError(start('nobody'), 404, 'unknown_election');
      const draft = await rig.inject('POST', '/elections', { body: { electionId: 'start-draft' } });
      assert.equal(draft.statusCode, 201);
      await expectError(start('start-draft'), 409, 'invalid_state');
      const { rows } = await rig.db.query(
        "SELECT 1 FROM election_admin_actions WHERE action = 'start_count'",
      );
      assert.equal(rows.length, 0);
    });

    it('agreed everywhere: record 5 and the signed basis in one transaction, the audit row', async () => {
      const el = await rig.closedElection('start-agreed', { pine: 3, cedar: 2 });
      rig.honestFollowers(el);
      const view = await started(el.id);
      assert.equal(view.state, 'TALLYING');
      const basis = await verifyBasis(el, view);
      assert.deepEqual(
        basis.counties.map((c) => [c.countyId, c.outcome, c.oddTier]),
        [
          ['pine', 'agreed', null],
          ['cedar', 'agreed', null],
          ['harbor', 'agreed', null],
        ],
      );
      assert.deepEqual(basis.counties[0]!.totals, el.data.get('pine')!.totals);
      assert.ok(view.trustees.every((t) => t.shares === null));
      // Board: state_change (TALLYING) immediately followed by count_basis.
      const { rows } = await rig.db.query<{ seq: string; entry_type: string; to: string | null }>(
        "SELECT seq, entry_type, body->>'to' AS to FROM board_entries ORDER BY seq",
      );
      const i = rows.findIndex((r) => r.entry_type === 'state_change' && r.to === 'TALLYING');
      assert.ok(i >= 0);
      assert.equal(rows[i + 1]?.entry_type, 'count_basis');
      assert.equal(Number(rows[i + 1]!.seq), view.basisBoardSeq);
      const audit = await startCountRows(el.id);
      assert.deepEqual(
        audit.map((r) => r.detail),
        [{ seq: 5, basisHash: view.basisHash, agreed: 3, twoOfThree: 0, withheld: 0 }],
      );
      // Harbor (no ballots) is counted at once: zeros, no shares needed.
      const { rows: results } = await rig.db.query<{ county_id: string; status: string }>(
        'SELECT county_id, status FROM results WHERE election_id = $1',
        [el.id],
      );
      assert.deepEqual(results, [{ county_id: 'harbor', status: 'counted' }]);
      // Started already: 409.
      await expectError(start(el.id), 409, 'invalid_state');
    });

    it('two of three names the odd county, the odd state, and an unreachable county', async () => {
      const el = await rig.closedElection('start-odd', { pine: 3, cedar: 2, harbor: 1 });
      rig.honestFollowers(el);
      const pine = el.data.get('pine')!;
      const cedar = el.data.get('cedar')!;
      const stuffedPine = castCounty(el.manifest, 'pine', 4);
      const editedCedar = castCounty(el.manifest, 'cedar', 2, 1);
      rig.serveSummary(el, 'pine', [stuffedPine]);
      rig.serveSummary(el, 'aurora', [pine, editedCedar]);
      rig.peers.set('harbor', `/election-status/${el.id}`, 'timeout');
      const basis = await verifyBasis(el, await started(el.id));
      assert.deepEqual(
        basis.counties.map((c) => [c.countyId, c.outcome, c.oddTier]),
        [
          ['pine', 'two_of_three', 'pine'],
          ['cedar', 'two_of_three', 'aurora'],
          ['harbor', 'two_of_three', 'harbor'],
        ],
      );
      assert.deepEqual(basis.counties[1]!.totals, cedar.totals);
      assert.deepEqual(basis.counties[2]!.observations[0], {
        role: 'county',
        tier: 'harbor',
        status: 'unreachable',
        digest: null,
        asOf: null,
        detail: 'timeout',
      });
    });

    it('federal odd: totals from the county, else the state, checked against the agreed hash; else withheld', async () => {
      // Federal's own database holds one more ballot for pine and for cedar than the county and state.
      const el = await rig.closedElection(
        'start-fedodd',
        { pine: 3, cedar: 2 },
        (honest, manifest) =>
          honest.ballots > 0 ? castCounty(manifest, honest.countyId, honest.ballots + 1) : honest,
      );
      rig.honestFollowers(el);
      const pine = el.data.get('pine')!;
      const totalsOf = (tierId: string, d: CountyData) => ({
        status: 200,
        body: {
          format: TOTALS_FORMAT,
          tier: tierId,
          electionId: el.id,
          countyId: d.countyId,
          state: 'CLOSED',
          totals: d.totals,
          totalsHash: bytesToB64u(totalsJsonHash(d.totals)),
          asOf: new Date(rig.clock.ms).toISOString(),
        },
      });
      // Pine's county tier lies about its totals (they do not hash to the agreed hash); the state's
      // are right. Cedar's totals are available nowhere.
      rig.peers.set(
        'pine',
        `/totals?election=${el.id}&county=pine`,
        totalsOf('pine', castCounty(el.manifest, 'pine', 3)),
      );
      rig.peers.set('aurora', `/totals?election=${el.id}&county=pine`, totalsOf('aurora', pine));
      rig.peers.set('cedar', `/totals?election=${el.id}&county=cedar`, { status: 503, body: {} });
      rig.peers.set('aurora', `/totals?election=${el.id}&county=cedar`, 'timeout');
      const basis = await verifyBasis(el, await started(el.id));
      const [p, c] = basis.counties;
      assert.equal(p!.outcome, 'two_of_three');
      assert.equal(p!.oddTier, 'federal');
      assert.deepEqual(p!.totals, pine.totals);
      assert.equal(c!.outcome, 'withheld');
      assert.equal(c!.reason, 'totals_unavailable');
      assert.equal(c!.totals, null);
      assert.ok(rig.peers.calls.includes(`pine /totals?election=${el.id}&county=pine`));
      assert.ok(rig.peers.calls.includes(`aurora /totals?election=${el.id}&county=pine`));
      const audit = await startCountRows(el.id);
      assert.deepEqual(audit[0]!.detail.withheld, 1);
      assert.deepEqual(audit[0]!.detail.twoOfThree, 1);
    });

    it('observations: every unreachable and not-closed detail', async () => {
      const el = await rig.closedElection('start-looks', { pine: 1, cedar: 1, harbor: 1 });
      const look = async (tierId: string, setup: () => void, countyId: string) => {
        rig.honestFollowers(el);
        setup();
        const obs = await gatherObservations(rig.ctx, rig.peers, {
          electionId: el.id,
          manifest: el.manifest,
          manifestHash: el.manifestHash,
          recordFourHash: electionRecordHash(el.record4.record),
        });
        const triple = obs.get(countyId)!;
        const o = triple.find((x) => x.tier === tierId)!;
        assert.equal(triple[2].status, 'ok');
        return [o.status, o.detail];
      };
      const statusPath = `/election-status/${el.id}`;
      const summaryPath = `/reconcile/summary?election=${el.id}`;
      const status = (over: Partial<TierElectionStatus>) => ({
        status: 200,
        body: {
          tier: 'pine',
          electionId: el.id,
          state: 'CLOSED',
          manifestHash: el.manifestHash,
          lastRecord: el.record4,
          lastRecordBoardSeq: 9,
          updatedAt: new Date(rig.clock.ms).toISOString(),
          ...over,
        },
      });
      const forged = (r: ElectionRecord) => signElectionRecord(r, rig.identities.get('pine')!);
      const cases: [() => void, [string, string | null]][] = [
        [() => undefined, ['ok', null]],
        [() => rig.peers.set('pine', statusPath, 'timeout'), ['unreachable', 'timeout']],
        [() => rig.peers.set('pine', statusPath, 'network'), ['unreachable', 'network']],
        [
          () => rig.peers.set('pine', statusPath, { status: 503, body: {} }),
          ['unreachable', 'http_503'],
        ],
        [
          () => rig.peers.set('pine', statusPath, { status: 200, body: { nonsense: true } }),
          ['unreachable', 'bad_response'],
        ],
        [
          () => rig.peers.set('pine', statusPath, status({ tier: 'cedar' })),
          ['unreachable', 'bad_response'],
        ],
        [() => rig.peers.set('pine', summaryPath, 'timeout'), ['unreachable', 'timeout']],
        [() => rig.serveSummary(el, 'pine', []), ['unreachable', 'bad_response']],
        [
          () => rig.peers.set('pine', statusPath, status({ state: 'OPEN' })),
          ['not_closed', 'state:OPEN'],
        ],
        [
          () => rig.peers.set('pine', statusPath, status({ state: null })),
          ['not_closed', 'state:none'],
        ],
        [
          () => rig.peers.set('pine', statusPath, status({ lastRecord: null })),
          ['not_closed', 'no_record'],
        ],
        [
          () =>
            rig.peers.set('pine', statusPath, status({ lastRecord: forged(el.record4.record) })),
          ['not_closed', 'record_invalid'],
        ],
        [
          () => rig.peers.set('pine', statusPath, status({ lastRecord: el.detail.records[2]! })),
          ['not_closed', 'record_invalid'],
        ],
        [
          () =>
            rig.peers.set(
              'pine',
              statusPath,
              status({ manifestHash: bytesToB64u(new Uint8Array(32)) }),
            ),
          ['not_closed', 'other_manifest'],
        ],
      ];
      for (const [setup, expected] of cases) {
        assert.deepEqual(await look('pine', setup, 'pine'), expected);
      }
    });

    it("snapshot_changed when federal's own database moves during the look; nothing written", async () => {
      const el = await rig.closedElection(
        'start-moved',
        { pine: 2, cedar: 1 },
        (honest, manifest) =>
          honest.countyId === 'pine' ? castCounty(manifest, 'pine', 3) : honest,
      );
      rig.honestFollowers(el);
      const pine = el.data.get('pine')!;
      // Federal is odd for pine, so it fetches pine's totals; meanwhile a ballot lands in its cedar.
      rig.peers.set('pine', `/totals?election=${el.id}&county=pine`, async () => {
        await loadCounty(rig.pool, rig.ctx, el.id, {
          ...castCounty(el.manifest, 'cedar', 1),
          rows: [],
        });
        return {
          status: 200,
          body: {
            format: TOTALS_FORMAT,
            tier: 'pine',
            electionId: el.id,
            countyId: 'pine',
            state: 'CLOSED',
            totals: pine.totals,
            totalsHash: bytesToB64u(totalsJsonHash(pine.totals)),
            asOf: new Date(rig.clock.ms).toISOString(),
          },
        };
      });
      await expectError(start(el.id), 409, 'snapshot_changed');
      const detail = ElectionDetailSchema.parse(
        (await rig.inject('GET', `/elections/${el.id}`)).json(),
      );
      assert.equal(detail.state, 'CLOSED');
      assert.equal(detail.records.length, 4);
      assert.equal((await startCountRows(el.id)).length, 0);
      const { rows } = await rig.db.query('SELECT 1 FROM count_basis WHERE election_id = $1', [
        el.id,
      ]);
      assert.equal(rows.length, 0);
    });

    it('followers_closing right after Close voting while a follower is still OPEN; later it is odd (F4)', async () => {
      const el = await rig.closedElection('start-lag', { pine: 1, cedar: 1 });
      rig.honestFollowers(el);
      const closedAt = Date.parse(el.record4.record.at);
      const statusPath = `/election-status/${el.id}`;
      rig.peers.set('pine', statusPath, {
        status: 200,
        body: {
          tier: 'pine',
          electionId: el.id,
          state: 'OPEN',
          manifestHash: el.manifestHash,
          lastRecord: el.detail.records[2]!,
          lastRecordBoardSeq: 9,
          updatedAt: new Date(closedAt).toISOString(),
        },
      });
      const saved = rig.clock.ms;
      rig.clock.ms = closedAt + 5_000;
      try {
        const message = await expectError(start(el.id), 409, 'followers_closing');
        assert.match(message, /1 state or county database\(s\) have not applied Closed yet/);
        const detail = ElectionDetailSchema.parse(
          (await rig.inject('GET', `/elections/${el.id}`)).json(),
        );
        assert.equal(detail.records.length, 4);
        assert.equal((await startCountRows(el.id)).length, 0);
      } finally {
        rig.clock.ms = saved;
      }
      // Past the grace the lagging tier is the odd one: pine is counted from aurora and federal.
      rig.clock.ms = closedAt + 61_000;
      const basis = await verifyBasis(el, await started(el.id));
      const pine = basis.counties.find((c) => c.countyId === 'pine')!;
      assert.equal(pine.outcome, 'two_of_three');
      assert.equal(pine.oddTier, 'pine');
      assert.equal(pine.observations[0].detail, 'state:OPEN');
    });

    it('concurrent starts sign one record 5; logs name no title or team', async () => {
      const el = await rig.closedElection('start-race', { pine: 1 });
      rig.honestFollowers(el);
      const answers = await Promise.all([start(el.id), start(el.id)]);
      assert.deepEqual(answers.map((r) => r.statusCode).sort(), [201, 409]);
      const detail = ElectionDetailSchema.parse(
        (await rig.inject('GET', `/elections/${el.id}`)).json(),
      );
      assert.equal(detail.records.length, 5);
      assert.equal((await startCountRows(el.id)).length, 1);
      const text = JSON.stringify(rig.logs);
      assert.ok(!text.includes(rig.cfg.ballotTemplate.title));
      for (const c of rig.cfg.ballotTemplate.contests) {
        for (const o of c.options) assert.ok(!text.includes(o.label), o.label);
      }
    });
  },
);

describe(
  'federal: the count routes are rate-limited before the session check',
  {
    skip: underHarness() ? false : 'run through npm test',
  },
  () => {
    let rig: CountRig;
    before(async () => {
      rig = await startCountRig({ env: { RATE_LIMIT_MULTIPLIER: '1' } });
    });
    after(async () => {
      await rig?.close();
    });

    it('start-count 10/h, shares 30/10 min, certify 30/10 min per client', async () => {
      for (const [route, max] of [
        ['start-count', 10],
        ['shares', 30],
        ['certify', 30],
      ] as const) {
        for (let i = 0; i < max; i++) {
          const r = await rig.inject('POST', `/elections/nobody/${route}`, {
            authorization: null,
            body: {},
          });
          assert.equal(r.statusCode, 401, `${route} #${i}`);
        }
        const r = await rig.inject('POST', `/elections/nobody/${route}`, {
          authorization: null,
          body: {},
        });
        assert.equal(r.statusCode, 429, route);
        assert.equal(errorOf(r).error, 'rate_limited');
      }
    });
  },
);
