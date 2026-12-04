// Federal's public count view (Phase 5b spec 7.4.5, 10.2): before the count (no basis, every
// manifest trustee without shares), after start-count (the signed basis, its hash and board entry),
// shares served in share-target order whatever order they were uploaded in, and the refused uploads
// oldest first. The election detail keeps its 5a shape (the count is only here).
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { basisShareTargets } from '@vs/crypto/election';
import { BASE_POINT, decodePoint, encodePoint } from '@vs/crypto/ballot';
import { CountViewSchema, ElectionDetailSchema, type CountView } from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { startCountRig, type CountRig } from './helpers/count-rig.js';

describe(
  'federal: the count view',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    let rig: CountRig;

    before(async () => {
      rig = await startCountRig();
    });
    after(async () => {
      await rig?.close();
    });

    const view = async (id: string): Promise<CountView> => {
      const r = await rig.inject('GET', `/elections/${id}/count`, { authorization: null });
      assert.equal(r.statusCode, 200, r.body);
      return CountViewSchema.parse(r.json());
    };

    it('before and after start-count, share order, refusals; the detail keeps its shape', async () => {
      assert.equal((await rig.inject('GET', '/elections/nobody/count')).statusCode, 404);
      assert.equal((await rig.inject('GET', '/elections/BAD_ID/count')).statusCode, 400);
      const el = await rig.closedElection('view-main', { pine: 2, cedar: 1 });
      rig.honestFollowers(el);
      const trustees = el.manifest.trustees.map((t) => t.trusteeId);

      const before = await view(el.id);
      assert.equal(before.state, 'CLOSED');
      assert.equal(before.basis, null);
      assert.equal(before.basisHash, null);
      assert.equal(before.basisBoardSeq, null);
      assert.deepEqual(
        before.trustees,
        trustees.map((trusteeId) => ({
          trusteeId,
          shares: null,
          uploadedAt: null,
          boardSeq: null,
        })),
      );
      assert.deepEqual(before.refusals, []);
      const detailKeys = Object.keys(
        ElectionDetailSchema.parse((await rig.inject('GET', `/elections/${el.id}`)).json()),
      ).sort();

      const s = await rig.inject('POST', `/elections/${el.id}/start-count`, {
        body: { confirm: true },
      });
      assert.equal(s.statusCode, 201);
      const started = await view(el.id);
      assert.equal(started.state, 'TALLYING');
      assert.ok(
        started.basis !== null && started.basisHash !== null && started.basisBoardSeq !== null,
      );
      const basis = started.basis.basis;
      const basisHash = started.basisHash;

      // Two refused uploads, then the honest ones with shares uploaded in reverse order.
      for (const t of trustees.slice(0, 2)) {
        const file = rig.sharesFile(el, t, basis, basisHash);
        file.shares[0]!.share = encodePoint(decodePoint(file.shares[0]!.share).add(BASE_POINT));
        rig.clock.ms += 1000;
        const r = await rig.inject('POST', `/elections/${el.id}/shares`, { body: file });
        assert.equal(r.statusCode, 400);
      }
      for (const t of trustees) {
        const file = rig.sharesFile(el, t, basis, basisHash);
        file.shares.reverse();
        const r = await rig.inject('POST', `/elections/${el.id}/shares`, { body: file });
        assert.equal(r.statusCode, 201, r.body);
      }
      const after = await view(el.id);
      const order = basisShareTargets(basis).map(
        (t) => `${t.countyId}/${t.contestId}/${t.optionId}`,
      );
      for (const t of after.trustees) {
        assert.ok(t.shares !== null && t.uploadedAt !== null && t.boardSeq !== null);
        assert.deepEqual(
          t.shares.map((x) => `${x.countyId}/${x.contestId}/${x.optionId}`),
          order,
        );
        assert.ok(t.shares.every((x) => x.trusteeId === t.trusteeId));
      }
      assert.deepEqual(
        after.refusals.map((r) => [r.trusteeId, r.countyId, r.reason]),
        trustees.slice(0, 2).map((t) => [t, basis.counties[0]!.countyId, 'invalid_share']),
      );
      assert.ok(after.refusals[0]!.at < after.refusals[1]!.at);

      // The election detail has exactly the keys it had before the count.
      const detail = ElectionDetailSchema.parse(
        (await rig.inject('GET', `/elections/${el.id}`)).json(),
      );
      assert.deepEqual(Object.keys(detail).sort(), detailKeys);
    });
  },
);
