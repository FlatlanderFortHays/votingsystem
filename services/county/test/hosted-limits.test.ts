// The hosted demo's bounds at a county (hosting spec 3.1, 3.6): in production web mode a visitor
// (any cf-connecting-ip, as the front proxy always sets) has the normal per-client budget, while
// requests without the header from a loopback socket (the simulator) are the local class with
// their own multiplier; APPLICATION_LIMIT caps the applications one county database holds, and
// VISITOR_APPLICATION_LIMIT keeps part of it for the simulator. All visitors together also share one
// apply bucket, so rotating /64s gains nothing (review F1).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type pg from 'pg';
import { layoutOfCounty, regularIdentity } from '@vs/identities';
import { RATE_LIMITS, VISITOR_TOTAL_LIMITS } from '@vs/server-core';
import { ApplicationCreatedSchema, calendarYear, type IdentityInput } from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { moveYear, plainIdentity, startTiers, superClient, type Tiers } from './helpers/tiers.js';

const LIMIT = 3;
const VISITOR_LIMIT = 2;

describe('county hosted limits', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let tiers: Tiers;
  let db: pg.Client;
  let n = 0;
  let pineLayout: ReturnType<typeof layoutOfCounty>;

  const nextIdentity = (): IdentityInput => {
    n += 1;
    return plainIdentity(regularIdentity(pineLayout, 'pine', n));
  };
  const apply = (body: unknown, headers: Record<string, string> = {}) =>
    tiers.pine.app.inject({
      method: 'POST',
      url: '/applications',
      payload: body as Record<string, unknown>,
      headers,
      remoteAddress: '127.0.0.1', // the front proxy and the simulator both connect from loopback
    });
  const applications = async (): Promise<number> =>
    (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM applications')).rows[0]!.n;

  before(async () => {
    tiers = await startTiers({
      startState: false,
      startFederal: false,
      pineEnv: {
        VS_WEB_MODE: 'production',
        RATE_LIMIT_MULTIPLIER: '1',
        LOCAL_RATE_LIMIT_MULTIPLIER: '1000',
        APPLICATION_LIMIT: String(LIMIT),
        VISITOR_APPLICATION_LIMIT: String(VISITOR_LIMIT),
        DEMO_YEAR_ENABLED: 'true',
      },
    });
    pineLayout = layoutOfCounty(tiers.cfg, 'pine');
    db = await superClient('county');
  });
  after(async () => {
    await tiers?.close();
    await db?.end();
  });

  it('a visitor gets the normal budget; local requests keep passing', async () => {
    const visitor = { 'cf-connecting-ip': '2001:db8:31::1' };
    // The limit runs before the body check, so bad bodies count too.
    for (let i = 0; i < RATE_LIMITS.apply.max; i++) {
      const res = await apply({}, visitor);
      assert.equal(res.statusCode, 400, res.body);
    }
    const denied = await apply({}, visitor);
    assert.equal(denied.statusCode, 429, denied.body);
    assert.equal((denied.json() as { error: string }).error, 'rate_limited');
    assert.match(String(denied.headers['retry-after']), /^[1-9]\d*$/);
    // Another address in the same /64 is the same visitor.
    assert.equal((await apply({}, { 'cf-connecting-ip': '2001:db8:31::2' })).statusCode, 429);
    // Another visitor is unaffected.
    assert.equal((await apply({}, { 'cf-connecting-ip': '2001:db8:32::1' })).statusCode, 400);
    // No header from loopback: the local class, far more than the visitor's 5.
    for (let i = 0; i < 20; i++) {
      assert.equal((await apply({})).statusCode, 400, `local request ${i}`);
    }
    // An invalid or repeated header is never local: they share one visitor bucket.
    for (let i = 0; i < RATE_LIMITS.apply.max; i++) {
      assert.equal((await apply({}, { 'cf-connecting-ip': `bogus-${i}` })).statusCode, 400);
    }
    assert.equal(
      (await apply({}, { 'cf-connecting-ip': '2001:db8:33::1, 2001:db8:34::1' })).statusCode,
      429,
    );
    assert.equal(await applications(), 0, 'nothing was inserted');
  });

  it('APPLICATION_LIMIT: the next apply is 409 application_limit, nothing inserted', async () => {
    assert.equal(await applications(), 0);
    // Visitors (each from its own /64) stop at VISITOR_APPLICATION_LIMIT...
    for (let i = 0; i < VISITOR_LIMIT; i++) {
      const res = await apply(
        { countyId: 'pine', identity: nextIdentity() },
        { 'cf-connecting-ip': `2001:db8:40:${i}::1` },
      );
      assert.equal(res.statusCode, 201, res.body);
    }
    const visitorFull = await apply(
      { countyId: 'pine', identity: nextIdentity() },
      { 'cf-connecting-ip': '2001:db8:40:ff::1' },
    );
    assert.equal(visitorFull.statusCode, 409, visitorFull.body);
    const vb = visitorFull.json() as { error: string; message?: string };
    assert.equal(vb.error, 'application_limit');
    assert.ok(vb.message?.includes(`at most ${VISITOR_LIMIT} applications from the website`));
    assert.equal(await applications(), VISITOR_LIMIT);
    // ... while the simulator (local) still has the rest of APPLICATION_LIMIT.
    for (let i = VISITOR_LIMIT; i < LIMIT; i++) {
      const res = await apply({ countyId: 'pine', identity: nextIdentity() });
      assert.equal(res.statusCode, 201, res.body);
    }
    const events = async (): Promise<number> =>
      (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM application_events')).rows[0]!
        .n;
    const eventsBefore = await events();
    const res = await apply({ countyId: 'pine', identity: nextIdentity() });
    assert.equal(res.statusCode, 409, res.body);
    const body = res.json() as { error: string; message?: string };
    assert.equal(body.error, 'application_limit');
    assert.ok(body.message?.includes(`at most ${LIMIT} applications`), body.message);
    assert.equal(await applications(), LIMIT);
    assert.equal(await events(), eventsBefore);
    // The rate limit still comes first, the body check before the limit.
    assert.equal((await apply({ countyId: 'pine' })).statusCode, 400);
    assert.equal(
      (await apply({ countyId: 'cedar', identity: nextIdentity() })).statusCode,
      400,
      'wrong_county before the limit',
    );
  });

  it('Phase 5a: the limits count per registration year; a new year has room again', async () => {
    // APPLICATION_LIMIT is full for this year (the test above). The demo moves on a year.
    const Y = calendarYear(new Date());
    assert.equal((await apply({ countyId: 'pine', identity: nextIdentity() })).statusCode, 409);
    const federal = tiers.identities.get('federal');
    assert.ok(federal);
    await moveYear(tiers.pine, federal, Y + 1);
    const res = await apply({ countyId: 'pine', identity: nextIdentity() });
    assert.equal(res.statusCode, 201, res.body);
    const id = ApplicationCreatedSchema.parse(res.json()).applicationId;
    const { rows } = await db.query<{ registration_year: number }>(
      'SELECT registration_year FROM applications WHERE id = $1',
      [id],
    );
    assert.equal(rows[0]?.registration_year, Y + 1);
    const byYear = await db.query<{ registration_year: number; n: number }>(
      'SELECT registration_year, count(*)::int AS n FROM applications GROUP BY 1 ORDER BY 1',
    );
    assert.deepEqual(
      byYear.rows.map((r) => [r.registration_year, r.n]),
      [
        [Y, LIMIT],
        [Y + 1, 1],
      ],
    );
  });

  it('all visitors share one apply bucket: rotating /64s gains nothing (review F1)', async () => {
    let refusedAt = -1;
    for (let i = 0; i < VISITOR_TOTAL_LIMITS.apply.max; i++) {
      // Every request comes from a fresh /64 of one /48: each has its own per-client budget.
      const res = await apply({}, { 'cf-connecting-ip': `2001:db8:41:${i.toString(16)}::1` });
      if (res.statusCode === 429) {
        refusedAt = i;
        assert.equal((res.json() as { error: string }).error, 'rate_limited');
        assert.match(String(res.headers['retry-after']), /^[1-9]\d*$/);
        break;
      }
      assert.equal(res.statusCode, 400, res.body);
    }
    assert.ok(refusedAt > 0, 'the shared bucket refused a fresh /64 within 60 requests');
    // The local class (the simulator) is not limited by it.
    assert.equal((await apply({})).statusCode, 400);
  });
});

// Review F2: anyone can become a registrar on the public demo, and every enrollment code or
// recovery adds rows that are never deleted. Those routes are limited per client and per account.
describe(
  'county hosted registrar limits',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    let tiers: Tiers;
    let db: pg.Client;
    let registrar = '';

    before(async () => {
      tiers = await startTiers({
        pineEnv: {
          VS_WEB_MODE: 'production',
          RATE_LIMIT_MULTIPLIER: '1',
          LOCAL_RATE_LIMIT_MULTIPLIER: '1000',
        },
      });
      registrar = (await tiers.auth.createRegistrar()).authorization;
      db = await superClient('county');
    });
    after(async () => {
      await tiers?.close();
      await db?.end();
    });

    const issue = (id: string, ip?: string) =>
      tiers.pine.app.inject({
        method: 'POST',
        url: `/registrar/applications/${id}/enrollment-code`,
        payload: {},
        headers: {
          authorization: registrar,
          ...(ip === undefined ? {} : { 'cf-connecting-ip': ip }),
        },
        remoteAddress: '127.0.0.1',
      });
    const codes = async (): Promise<number> =>
      (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM enrollment_codes')).rows[0]!.n;

    it('enrollment codes: per client, then per registrar account; local unaffected', async () => {
      const layout = layoutOfCounty(tiers.cfg, 'pine');
      const created = await tiers.pine.app.inject({
        method: 'POST',
        url: '/applications',
        payload: { countyId: 'pine', identity: plainIdentity(regularIdentity(layout, 'pine', 7)) },
        remoteAddress: '127.0.0.1',
      });
      assert.equal(created.statusCode, 201, created.body);
      const id = ApplicationCreatedSchema.parse(created.json()).applicationId;
      const approved = await tiers.pine.app.inject({
        method: 'POST',
        url: `/registrar/applications/${id}/approve`,
        payload: {},
        headers: { authorization: registrar },
        remoteAddress: '127.0.0.1',
      });
      assert.equal(approved.statusCode, 200, approved.body);
      const before = await codes();

      const max = RATE_LIMITS.registrarCode.max;
      for (let i = 0; i < max; i++) {
        const res = await issue(id, '2001:db8:77::1');
        assert.equal(res.statusCode, 200, `re-issue ${i}: ${res.body}`);
      }
      const perClient = await issue(id, '2001:db8:77::2');
      assert.equal(perClient.statusCode, 429, perClient.body);
      assert.equal((perClient.json() as { error: string }).error, 'rate_limited');
      // Another address, the same account: refused too (the account's own budget is used up).
      const perAccount = await issue(id, '2001:db8:78::1');
      assert.equal(perAccount.statusCode, 429, perAccount.body);
      assert.equal(await codes(), before + max, 'nothing written by the refused requests');
      // The simulator's registrar (local class, no header) has its own budget.
      assert.equal((await issue(id)).statusCode, 200);
    });

    it('Phase 5a: recover-account spends the same code budget (429 before the session)', async () => {
      const recover = (ip: string, authorization: string = registrar) =>
        tiers.pine.app.inject({
          method: 'POST',
          url: `/registrar/applications/${randomUUID()}/recover-account`,
          payload: { identityReverified: true },
          headers: { authorization, 'cf-connecting-ip': ip },
          remoteAddress: '127.0.0.1',
        });
      // The client of the test above used its budget up: refused before anything else.
      const spent = await recover('2001:db8:77::3', 'Bearer garbage');
      assert.equal(spent.statusCode, 429, spent.body);
      // A fresh client with the same (spent) registrar account: refused per account.
      const account = await recover('2001:db8:79::1');
      assert.equal(account.statusCode, 429, account.body);
    });
  },
);
