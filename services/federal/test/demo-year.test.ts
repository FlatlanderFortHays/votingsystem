// "Start next year" at federal (Phase 5a spec 5.3): POST /demo-year refuses in its check order
// (per-client and visitors' rate limits before the session, the session, the body,
// DEMO_YEAR_ENABLED, an OPEN election, a year that is not exactly the next one, the five-years-ahead
// cap); a success signs the record, stores it with a 'demo_year' board entry and one
// demo_year_actions row, and GET /demo-year shows it. Two concurrent posts store one record. The
// rig's clock is pinned in 2026 (America/Chicago), so the calendar year is 2026.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { generateTrusteeKey } from '@vs/crypto/ballot';
import { verifyDemoYearRecord } from '@vs/crypto/election';
import {
  calendarYear,
  DemoYearStatusSchema,
  listTrustees,
  SignedDemoYearRecordSchema,
} from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { startElectionsRig, type ElectionsRig } from './helpers/elections-rig.js';

const DAY = 86_400_000;

function errorOf(res: { json(): unknown }): { error: string; message?: string } {
  return res.json() as { error: string; message?: string };
}

describe(
  'federal POST /demo-year (Phase 5a)',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    let rig: ElectionsRig;
    let admin: { principalId: string; authorization: string };
    let Y = 0;

    before(async () => {
      rig = await startElectionsRig({ env: { DEMO_YEAR_ENABLED: 'true' } });
      admin = await rig.admin();
      Y = calendarYear(new Date(rig.clock.ms));
      assert.equal(Y, 2026);
    });
    after(async () => {
      await rig?.close();
    });

    const post = (body: unknown, authorization: string | null = admin.authorization) =>
      rig.inject('POST', '/demo-year', {
        ...(authorization !== null ? { authorization } : {}),
        body,
      });
    const expectError = async (
      res: Promise<{ statusCode: number; json(): unknown }>,
      status: number,
      code: string,
    ): Promise<void> => {
      const r = await res;
      assert.equal(r.statusCode, status, JSON.stringify(r.json()));
      assert.equal(errorOf(r).error, code, JSON.stringify(r.json()));
    };
    const stored = async (): Promise<{ records: number; board: number; actions: number }> => {
      const { rows } = await rig.db.query<{ records: number; board: number; actions: number }>(
        `SELECT (SELECT count(*)::int FROM demo_year_records) AS records,
                (SELECT count(*)::int FROM board_entries WHERE entry_type = 'demo_year') AS board,
                (SELECT count(*)::int FROM demo_year_actions) AS actions`,
      );
      return rows[0]!;
    };
    const status = async () => {
      const res = await rig.inject('GET', '/demo-year');
      assert.equal(res.statusCode, 200, res.body);
      return DemoYearStatusSchema.parse(res.json());
    };
    const openElection = async (id: string): Promise<void> => {
      const p = (url: string, body: unknown = {}) =>
        rig.inject('POST', url, { authorization: admin.authorization, body });
      assert.equal((await p('/elections', { electionId: id })).statusCode, 201);
      assert.equal((await p(`/elections/${id}/start-ceremony`)).statusCode, 200);
      for (const t of listTrustees(rig.cfg)) {
        const r = await p(`/elections/${id}/trustees`, generateTrusteeKey(id, t.id).json);
        assert.equal(r.statusCode, 201, r.body);
      }
      const f = await p(`/elections/${id}/finalize`, {
        opensAt: new Date(rig.clock.ms).toISOString(),
        closesAt: new Date(rig.clock.ms + DAY).toISOString(),
      });
      assert.equal(f.statusCode, 201, f.body);
      assert.equal((await p(`/elections/${id}/open`)).statusCode, 200);
    };

    it('GET /demo-year before any record: the calendar year, enabled, no records', async () => {
      const s = await status();
      assert.deepEqual(s, {
        format: 'vs-demo-year-status/v1',
        tier: 'federal',
        enabled: true,
        calendarYear: Y,
        currentYear: Y,
        records: [],
      });
    });

    it('the session comes first after the limits: 401 without, 403 for a voter or registrar', async () => {
      await expectError(post({ year: Y + 1, confirm: true }, null), 401, 'unauthenticated');
      await expectError(
        post({ year: Y + 1, confirm: true }, `Bearer fake-voter-${randomUUID()}`),
        403,
        'forbidden',
      );
      await expectError(
        post({ year: Y + 1, confirm: true }, `Bearer fake-registrar-${randomUUID()}`),
        403,
        'forbidden',
      );
      assert.deepEqual(await stored(), { records: 0, board: 0, actions: 0 });
    });

    it('the body: 400 bad_request without confirm, with a bad year or extra fields', async () => {
      await expectError(post({ year: Y + 1 }), 400, 'bad_request');
      await expectError(post({ year: Y + 1, confirm: false }), 400, 'bad_request');
      await expectError(post({ year: 'next', confirm: true }), 400, 'bad_request');
      await expectError(post({ year: 2200, confirm: true }), 400, 'bad_request');
      await expectError(post({ year: Y + 1, confirm: true, extra: 1 }), 400, 'bad_request');
      assert.deepEqual(await stored(), { records: 0, board: 0, actions: 0 });
    });

    it('an OPEN election: 409 election_open, nothing written', async () => {
      await openElection('phase5-open');
      await expectError(post({ year: Y + 1, confirm: true }), 409, 'election_open');
      assert.deepEqual(await stored(), { records: 0, board: 0, actions: 0 });
      const close = await rig.inject('POST', '/elections/phase5-open/close', {
        authorization: admin.authorization,
        body: { confirm: true },
      });
      assert.equal(close.statusCode, 200, close.body);
    });

    it('a year that is not the next one: 409 demo_year_not_next (equal, lower, +2)', async () => {
      for (const year of [Y, Y - 1, Y + 2]) {
        await expectError(post({ year, confirm: true }), 409, 'demo_year_not_next');
      }
      assert.deepEqual(await stored(), { records: 0, board: 0, actions: 0 });
    });

    it('success: a signed record, its board entry and the admin action row; GET shows it', async () => {
      const res = await post({ year: Y + 1, confirm: true });
      assert.equal(res.statusCode, 201, res.body);
      const s = DemoYearStatusSchema.parse(res.json());
      assert.equal(s.currentYear, Y + 1);
      assert.equal(s.calendarYear, Y);
      assert.equal(s.records.length, 1);
      const check = verifyDemoYearRecord(s.records[0], rig.federal.publicKeyB64u);
      assert.ok(check.ok, JSON.stringify(check));
      assert.equal(check.record.year, Y + 1);
      assert.equal(check.record.at, new Date(rig.clock.ms).toISOString());
      assert.deepEqual(await stored(), { records: 1, board: 1, actions: 1 });
      const { rows } = await rig.db.query<{ year: number; principal_id: string; body: unknown }>(
        `SELECT a.year, a.principal_id, b.body
           FROM demo_year_actions a
           JOIN demo_year_records r ON r.year = a.year
           JOIN board_entries b ON b.seq = r.board_seq`,
      );
      assert.equal(rows[0]?.year, Y + 1);
      assert.equal(rows[0]?.principal_id, admin.principalId);
      assert.deepEqual(SignedDemoYearRecordSchema.parse(rows[0]?.body), s.records[0]);
      assert.ok((await rig.ctx.board.verifyChain(rig.pool)).ok);
      assert.deepEqual(await status(), s);
      // The log names the year and the admin, nothing else.
      const line = rig.logs.find((l) => l.message === 'demo year started');
      assert.deepEqual(line?.data, { year: Y + 1, principalId: admin.principalId });
      // The same year again is not the next one any more.
      await expectError(post({ year: Y + 1, confirm: true }), 409, 'demo_year_not_next');
    });

    it('two concurrent posts for the next year store exactly one record', async () => {
      const [a, b] = await Promise.all([
        post({ year: Y + 2, confirm: true }),
        post({ year: Y + 2, confirm: true }),
      ]);
      const codes = [a.statusCode, b.statusCode].sort();
      assert.deepEqual(codes, [201, 409]);
      const refused = a.statusCode === 409 ? a : b;
      assert.equal(errorOf(refused).error, 'demo_year_not_next');
      assert.deepEqual(await stored(), { records: 2, board: 2, actions: 2 });
    });

    it('at most five years past the calendar year: 409 demo_year_limit', async () => {
      for (let year = Y + 3; year <= Y + 5; year += 1) {
        const res = await post({ year, confirm: true });
        assert.equal(res.statusCode, 201, res.body);
      }
      await expectError(post({ year: Y + 6, confirm: true }), 409, 'demo_year_limit');
      assert.equal((await status()).currentYear, Y + 5);
      assert.deepEqual(await stored(), { records: 5, board: 5, actions: 5 });
    });

    it('the database refuses a year that is not after the newest (VS006), even for the owner', async () => {
      // A direct write past the app: the trigger is the backstop of the forward-only rule.
      await assert.rejects(
        rig.db.query(
          `INSERT INTO demo_year_records (year, record, record_hash, signature, board_seq, applied_at)
           SELECT $1, record, decode(repeat('00', 32), 'hex'), signature, board_seq, now()
             FROM demo_year_records ORDER BY year LIMIT 1`,
          [Y + 1],
        ),
        (e: { code?: string }) => e.code === 'VS006',
      );
    });
  },
);

describe(
  'federal POST /demo-year: flag off and rate limits (Phase 5a)',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    it('DEMO_YEAR_ENABLED off: 409 demo_year_disabled, nothing written; GET says off', async () => {
      const rig = await startElectionsRig();
      try {
        const { authorization } = await rig.admin();
        const Y = calendarYear(new Date(rig.clock.ms));
        const res = await rig.inject('POST', '/demo-year', {
          authorization,
          body: { year: Y + 1, confirm: true },
        });
        assert.equal(res.statusCode, 409, res.body);
        assert.equal(errorOf(res).error, 'demo_year_disabled');
        const { rows } = await rig.db.query('SELECT 1 FROM demo_year_records');
        assert.equal(rows.length, 0);
        const s = DemoYearStatusSchema.parse((await rig.inject('GET', '/demo-year')).json());
        assert.equal(s.enabled, false);
        assert.equal(s.currentYear, Y);
      } finally {
        await rig.close();
      }
    });

    it('per client: the third POST in an hour is 429, before the session is even read', async () => {
      const rig = await startElectionsRig({
        env: { DEMO_YEAR_ENABLED: 'true', RATE_LIMIT_MULTIPLIER: '1' },
      });
      try {
        for (let i = 0; i < 2; i += 1) {
          const r = await rig.inject('POST', '/demo-year', { body: {} });
          assert.equal(r.statusCode, 401, r.body);
        }
        const third = await rig.inject('POST', '/demo-year', { body: {} });
        assert.equal(third.statusCode, 429, third.body);
        assert.equal(errorOf(third).error, 'rate_limited');
        assert.ok(third.headers['retry-after'] !== undefined);
      } finally {
        await rig.close();
      }
    });

    it('visitors of the public site share one bucket of four an hour', async () => {
      const rig = await startElectionsRig({
        env: { DEMO_YEAR_ENABLED: 'true', RATE_LIMIT_MULTIPLIER: '1', VS_WEB_MODE: 'production' },
      });
      try {
        const visitor = (n: number) =>
          rig.app.inject({
            method: 'POST',
            url: '/demo-year',
            headers: { 'cf-connecting-ip': `2001:db8:${n}::1` },
            payload: {},
          });
        for (let n = 1; n <= 4; n += 1) {
          const r = await visitor(n);
          assert.equal(r.statusCode, 401, r.body);
        }
        const fifth = await visitor(5);
        assert.equal(fifth.statusCode, 429, fifth.body);
      } finally {
        await rig.close();
      }
    });
  },
);
