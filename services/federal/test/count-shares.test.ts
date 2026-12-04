// The trustees' share upload (Phase 5b spec 7.4.4, 10.2; THREAT_MODEL S16): every refusal in its
// order; a false share is refused with 400 invalid_share naming county, contest and option, leaves
// exactly one shares_refused audit row and stores nothing; an incomplete set stores nothing; an
// identical re-upload answers 200, a different one 409; the last trustee's upload makes federal
// compute its own results, which equal the encrypted choices.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { BASE_POINT, decodePoint, encodePoint, encodeScalar } from '@vs/crypto/ballot';
import { listStoredResults } from '@vs/server-core/count';
import {
  CountViewSchema,
  type CountBasis,
  type CountView,
  type TrusteeSharesFile,
} from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { startCountRig, type ClosedElection, type CountRig } from './helpers/count-rig.js';

function errorOf(res: { json(): unknown }): { error: string; message?: string } {
  return res.json() as { error: string; message?: string };
}

describe(
  'federal: decryption share upload',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    let rig: CountRig;
    let el: ClosedElection;
    let view: CountView;
    let basis: CountBasis;
    let basisHash: string;
    let trustees: string[];

    before(async () => {
      rig = await startCountRig();
      el = await rig.closedElection('shares-main', { pine: 2, cedar: 3 });
      rig.honestFollowers(el);
      const r = await rig.inject('POST', `/elections/${el.id}/start-count`, {
        body: { confirm: true },
      });
      assert.equal(r.statusCode, 201, r.body);
      view = CountViewSchema.parse(r.json());
      basis = view.basis!.basis;
      basisHash = view.basisHash!;
      trustees = el.manifest.trustees.map((t) => t.trusteeId);
    });
    after(async () => {
      await rig?.close();
    });

    const upload = (id: string, body: unknown, authorization?: string | null) =>
      rig.inject('POST', `/elections/${id}/shares`, {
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
    const storedShares = async (trusteeId?: string): Promise<number> => {
      const { rows } = await rig.db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM decryption_shares
        WHERE election_id = $1 AND ($2::text IS NULL OR trustee_id = $2)`,
        [el.id, trusteeId ?? null],
      );
      return rows[0]!.n;
    };
    const audit = async (action: string) =>
      (
        await rig.db.query<{ detail: Record<string, unknown>; principal_id: string }>(
          'SELECT detail, principal_id FROM election_admin_actions WHERE election_id = $1 AND action = $2 ORDER BY id',
          [el.id, action],
        )
      ).rows;

    it('refuses in order and stores nothing', async () => {
      const file = rig.sharesFile(el, trustees[0]!, basis, basisHash);
      await expectError(upload(el.id, file, null), 401, 'unauthenticated');
      await expectError(upload(el.id, file, `Bearer fake-voter-${randomUUID()}`), 403, 'forbidden');
      await expectError(upload('BAD_ID', file), 400, 'bad_request');
      // The secret share file is refused by the schema and never echoed.
      const secret = encodeScalar(el.keys[0]!.secret);
      const leak = await upload(el.id, {
        format: 'vs-trustee-share/v1',
        electionId: el.id,
        trusteeId: trustees[0],
        secretScalar: secret,
        publicKey: el.keys[0]!.json.publicKey,
        createdAt: new Date(rig.clock.ms).toISOString(),
      });
      assert.equal(leak.statusCode, 400);
      assert.ok(!leak.body.includes(secret));
      assert.ok(!JSON.stringify(rig.logs).includes(secret));
      await expectError(upload('another-one', file), 400, 'bad_request');
      await expectError(
        upload('nobody', { ...file, electionId: 'nobody' }),
        404,
        'unknown_election',
      );

      const closed = await rig.closedElection('shares-closed', { pine: 1 });
      await expectError(
        upload(closed.id, { ...file, electionId: closed.id }),
        409,
        'invalid_state',
      );
      const empty = await rig.closedElection('shares-empty', {});
      rig.honestFollowers(empty);
      const s = await rig.inject('POST', `/elections/${empty.id}/start-count`, {
        body: { confirm: true },
      });
      assert.equal(s.statusCode, 201);
      await expectError(
        upload(empty.id, { ...file, electionId: empty.id }),
        409,
        'no_shares_needed',
      );

      const stranger: TrusteeSharesFile = {
        ...file,
        trusteeId: 'zed',
        shares: file.shares.map((x) => ({ ...x, trusteeId: 'zed' })),
      };
      await expectError(upload(el.id, stranger), 400, 'unknown_trustee');
      await expectError(
        upload(el.id, {
          ...file,
          basisHash: basisHash.replace(/^./, (c) => (c === 'A' ? 'B' : 'A')),
        }),
        409,
        'basis_mismatch',
      );
      const message = await expectError(
        upload(el.id, { ...file, shares: file.shares.slice(1) }),
        400,
        'shares_incomplete',
      );
      assert.ok(message.length > 0);
      // A share for a target the basis does not have.
      const extra = { ...file.shares[0]!, optionId: 'nonexistent' };
      await expectError(
        upload(el.id, { ...file, shares: [...file.shares, extra] }),
        400,
        'shares_incomplete',
      );
      // A share naming another trustee is not a valid file.
      await expectError(
        upload(el.id, {
          ...file,
          shares: [{ ...file.shares[0]!, trusteeId: trustees[1] }, ...file.shares.slice(1)],
        }),
        400,
        'bad_request',
      );
      assert.equal(await storedShares(), 0);
      assert.equal((await audit('shares')).length, 0);
      assert.equal((await audit('shares_refused')).length, 0);
    });

    it('a false share: 400 invalid_share naming it, one audit row, nothing stored', async () => {
      const liar = trustees[1]!;
      const file = rig.sharesFile(el, liar, basis, basisHash);
      const k = 2;
      const target = file.shares[k]!;
      target.share = encodePoint(decodePoint(target.share).add(BASE_POINT));
      const message = await expectError(upload(el.id, file), 400, 'invalid_share');
      assert.equal(
        message,
        `the share of ${liar} for county ${target.countyId}, contest ${target.contestId}, option ${target.optionId} has no valid proof; nothing was stored`,
      );
      assert.equal(await storedShares(liar), 0);
      const rows = await audit('shares_refused');
      assert.deepEqual(
        rows.map((r) => r.detail),
        [
          {
            trusteeId: liar,
            countyId: target.countyId,
            contestId: target.contestId,
            optionId: target.optionId,
          },
        ],
      );
      assert.equal(rows[0]!.principal_id, rig.principalId);
      assert.ok(
        rig.logs.some((l) => l.level === 'warn' && l.message === 'decryption share refused'),
      );
      const v = CountViewSchema.parse(
        (await rig.inject('GET', `/elections/${el.id}/count`)).json(),
      );
      assert.equal(v.refusals.length, 1);
      assert.equal(v.refusals[0]!.trusteeId, liar);
      assert.equal(v.refusals[0]!.reason, 'invalid_share');
    });

    it('honest uploads: 201 each, identical again 200, different 409; the last one counts at federal', async () => {
      const files = trustees.map((t) => rig.sharesFile(el, t, basis, basisHash));
      for (const [i, file] of files.entries()) {
        const r = await upload(el.id, file);
        assert.equal(r.statusCode, 201, r.body);
        const v = CountViewSchema.parse(r.json());
        assert.ok(v.trustees[i]!.shares !== null);
        assert.equal(await storedShares(file.trusteeId), file.shares.length);
        if (i < files.length - 1) {
          const results = await listStoredResults(rig.pool, el.id);
          assert.deepEqual(
            results.map((x) => x.countyId),
            ['harbor'],
          ); // zeros at once
        }
      }
      // Identical re-upload: 200, nothing new; a recomputed (different) set: 409.
      const again = await upload(el.id, files[0]!);
      assert.equal(again.statusCode, 200);
      await expectError(
        upload(el.id, rig.sharesFile(el, trustees[0]!, basis, basisHash)),
        409,
        'shares_exist',
      );
      assert.deepEqual(
        (await audit('shares')).map((r) => r.detail),
        files.map((f) => ({ trusteeId: f.trusteeId, shares: f.shares.length })),
      );
      // The last upload made federal compute its results: exactly the encrypted choices.
      const results = await listStoredResults(rig.pool, el.id);
      assert.equal(results.length, 3);
      for (const countyId of ['pine', 'cedar']) {
        const r = results.find((x) => x.countyId === countyId)!;
        assert.equal(r.body.status, 'counted');
        assert.equal(r.body.tier, 'federal');
        assert.deepEqual(r.body.contests, el.data.get(countyId)!.expected);
      }
      const { rows } = await rig.db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM board_entries WHERE entry_type = 'decryption_share'",
      );
      assert.equal(rows[0]!.n, trustees.length);
    });
  },
);
