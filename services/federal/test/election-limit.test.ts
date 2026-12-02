// The hosted demo's bounds at federal (hosting spec 3.5): ELECTION_LIMIT caps how many elections
// federal holds (409 election_limit, nothing written; election_exists still wins for a taken id),
// and POST /elections has a per-visitor create rate limit (10 an hour times the multiplier) that
// runs before the admin session. Requests without cf-connecting-ip from loopback (the simulator)
// are the local class with their own budget.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { RATE_LIMITS, VISITOR_TOTAL_LIMITS } from '@vs/server-core';
import { underHarness } from '@vs/test-harness/env';
import { startElectionsRig, type ElectionsRig } from './helpers/elections-rig.js';

function errorOf(res: { json(): unknown }): { error: string; message?: string } {
  return res.json() as { error: string; message?: string };
}

describe(
  'federal election limit',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    let rig: ElectionsRig;
    let admin: { principalId: string; authorization: string };

    before(async () => {
      rig = await startElectionsRig({ env: { ELECTION_LIMIT: '2' } });
      admin = await rig.admin();
    });
    after(async () => {
      await rig?.close();
    });

    const create = (electionId: string) =>
      rig.inject('POST', '/elections', {
        authorization: admin.authorization,
        body: { electionId },
      });
    const written = async (): Promise<number> =>
      (
        await rig.db.query<{ n: number }>(
          `SELECT (SELECT count(*) FROM election_state)::int
                + (SELECT count(*) FROM election_ballot_options)::int
                + (SELECT count(*) FROM election_admin_actions)::int AS n`,
        )
      ).rows[0]!.n;

    it('the third create is 409 election_limit; a taken id is still election_exists', async () => {
      assert.equal((await create('limit-one')).statusCode, 201);
      rig.clock.ms += 60_000;
      assert.equal((await create('limit-two')).statusCode, 201);
      rig.clock.ms += 60_000;
      const before = await written();

      const third = await create('limit-three');
      assert.equal(third.statusCode, 409, third.body);
      assert.equal(errorOf(third).error, 'election_limit');
      assert.ok(errorOf(third).message?.includes('at most 2 elections'), third.body);
      assert.equal(await written(), before, 'nothing written');
      assert.equal((await rig.inject('GET', '/elections/limit-three')).statusCode, 404);

      const taken = await create('limit-one');
      assert.equal(taken.statusCode, 409);
      assert.equal(errorOf(taken).error, 'election_exists');
      assert.equal(await written(), before);
    });
  },
);

describe(
  'federal election create rate limit',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    let rig: ElectionsRig;
    let admin: { principalId: string; authorization: string };

    before(async () => {
      rig = await startElectionsRig({
        env: {
          VS_WEB_MODE: 'production',
          RATE_LIMIT_MULTIPLIER: '1',
          LOCAL_RATE_LIMIT_MULTIPLIER: '1000',
        },
      });
      admin = await rig.admin();
    });
    after(async () => {
      await rig?.close();
    });

    const post = (body: unknown, headers: Record<string, string>) =>
      rig.app.inject({
        method: 'POST',
        url: '/elections',
        headers,
        payload: body as Record<string, unknown>,
        remoteAddress: '127.0.0.1',
      });

    it('a visitor gets 10 an hour (before the session check); local is unaffected', async () => {
      const visitor = { 'cf-connecting-ip': '2001:db8:51::1' };
      // Unauthenticated attempts count: the limit runs first.
      for (let i = 0; i < RATE_LIMITS.electionCreate.max; i++) {
        const res = await post({ electionId: `visitor-${i}` }, visitor);
        assert.equal(res.statusCode, 401, res.body);
      }
      const denied = await post(
        { electionId: 'visitor-x' },
        { ...visitor, authorization: admin.authorization },
      );
      assert.equal(denied.statusCode, 429, denied.body);
      assert.equal(errorOf(denied).error, 'rate_limited');
      const retryAfter = Number(denied.headers['retry-after']);
      assert.ok(retryAfter > 3_500 && retryAfter <= 3_600, String(retryAfter));

      // Another visitor still gets through to the admin check.
      const other = await post(
        { electionId: 'other-visitor' },
        { 'cf-connecting-ip': '2001:db8:52::1', authorization: admin.authorization },
      );
      assert.equal(other.statusCode, 201, other.body);

      // The simulator (no header, loopback): its own budget, far above 10.
      for (let i = 0; i < 15; i++) {
        const res = await post(
          { electionId: `local-${i}` },
          { authorization: admin.authorization },
        );
        assert.equal(res.statusCode, 201, res.body);
        rig.clock.ms += 1_000;
      }
    });

    it('all visitors together get 20 an hour: rotating /64s gains nothing (review F1)', async () => {
      // So far 10 attempts from 2001:db8:51::/64 and 1 from 2001:db8:52::/64 were counted (the
      // refused 11th was not). Fill the shared bucket from fresh /64s of one /48.
      const counted = RATE_LIMITS.electionCreate.max + 1;
      for (let i = counted; i < VISITOR_TOTAL_LIMITS.electionCreate.max; i++) {
        const res = await post(
          { electionId: `rotate-${i}` },
          { 'cf-connecting-ip': `2001:db8:60:${i}::1` },
        );
        assert.equal(res.statusCode, 401, `attempt ${i}: ${res.body}`);
      }
      const denied = await post(
        { electionId: 'rotate-x' },
        { 'cf-connecting-ip': '2001:db8:60:ff::1', authorization: admin.authorization },
      );
      assert.equal(denied.statusCode, 429, denied.body);
      assert.equal(errorOf(denied).error, 'rate_limited');
      // The simulator is not a visitor: still unaffected.
      const local = await post(
        { electionId: 'local-after' },
        { authorization: admin.authorization },
      );
      assert.equal(local.statusCode, 201, local.body);
    });
  },
);

describe(
  'federal visitor election limit',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    let rig: ElectionsRig;
    let admin: { principalId: string; authorization: string };

    before(async () => {
      rig = await startElectionsRig({
        env: {
          VS_WEB_MODE: 'production',
          ELECTION_LIMIT: '4',
          VISITOR_ELECTION_LIMIT: '2',
        },
      });
      admin = await rig.admin();
    });
    after(async () => {
      await rig?.close();
    });

    const create = async (electionId: string, ip?: string) => {
      const res = await rig.app.inject({
        method: 'POST',
        url: '/elections',
        headers: {
          authorization: admin.authorization,
          ...(ip === undefined ? {} : { 'cf-connecting-ip': ip }),
        },
        payload: { electionId },
        remoteAddress: '127.0.0.1',
      });
      rig.clock.ms += 60_000;
      return res;
    };
    const count = async (): Promise<number> =>
      (await rig.db.query<{ n: number }>('SELECT count(*)::int AS n FROM election_state')).rows[0]!
        .n;

    it('visitors fill only their share; the simulator keeps the rest (review F1)', async () => {
      // A visitor may not take the simulator's ids, whatever room is left.
      const reserved = await create('sim-20990101-000000', '2001:db8:71::1');
      assert.equal(reserved.statusCode, 400, reserved.body);
      assert.equal(errorOf(reserved).error, 'reserved_election_id');

      assert.equal((await create('visitor-a', '2001:db8:71::1')).statusCode, 201);
      assert.equal((await create('visitor-b', '2001:db8:72::1')).statusCode, 201);
      const third = await create('visitor-c', '2001:db8:73::1');
      assert.equal(third.statusCode, 409, third.body);
      assert.equal(errorOf(third).error, 'election_limit');
      assert.ok(errorOf(third).message?.includes('at most 2 elections'), third.body);
      assert.equal(await count(), 2, 'nothing written');

      // The simulator (no header, loopback) still has ELECTION_LIMIT - 2 left.
      assert.equal((await create('sim-20990101-000001')).statusCode, 201);
      assert.equal((await create('sim-20990101-000002')).statusCode, 201);
      const full = await create('sim-20990101-000003');
      assert.equal(full.statusCode, 409);
      assert.equal(errorOf(full).error, 'election_limit');
      assert.ok(errorOf(full).message?.includes('at most 4 elections'), full.body);
      // Simulator elections never count against visitors: still exactly 2 non-sim ones.
      assert.equal(await count(), 4);
    });
  },
);
