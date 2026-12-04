// The demo year at every tier (Phase 5a spec 5.2): readCurrentYear (calendar year in
// America/Chicago, raised by stored records only while DEMO_YEAR_ENABLED is on), the follower
// (runDemoYearSync: verify against the PINNED federal key, forward only, at most five years past
// the calendar year, replay-safe, each applied record with its own 'demo_year' board entry), the
// VS006 backstop and GET /demo-year. Clocks are injected (2026 instants), never the real calendar.
import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it } from 'node:test';
import {
  buildDemoYearRecord,
  demoYearRecordHash,
  signDemoYearRecord,
  type TaggedSigner,
} from '@vs/crypto/election';
import { DemoYearStatusSchema, listTiers, type SignedDemoYearRecord } from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { buildTierApp, signRequest, TIER_HEADER, withTransaction } from '../../src/index.js';
import {
  DEMO_YEAR_LOCK_KEY,
  listDemoYearRecords,
  readCurrentYear,
  readDemoYearStatus,
  runDemoYearSync,
  runElectionSync,
  storeDemoYearRecord,
  type DemoYearSyncReport,
} from '../../src/lifecycle/index.js';
import {
  errorLogs,
  identityOf,
  startFollower,
  startStubFederal,
  testIdentities,
  type Follower,
  type StubFederal,
} from './helpers.js';

const DEC_2026 = Date.parse('2026-12-01T12:00:00.000Z');

function yearRecord(signer: TaggedSigner, year: number, at = '2026-12-01T12:00:00.000Z') {
  return signDemoYearRecord(buildDemoYearRecord({ year, at }), signer);
}

describe('demo year', { skip: underHarness() ? false : 'run through npm test' }, () => {
  const { cfg, identities } = testIdentities();
  const federalKey = identityOf(identities, 'federal');
  const auroraKey = identityOf(identities, 'aurora');
  let stub: StubFederal;
  let follower: Follower | null = null;
  const clock = { ms: DEC_2026 };

  before(async () => {
    stub = await startStubFederal();
  });
  after(async () => {
    await follower?.close();
    await stub?.close();
  });
  afterEach(async () => {
    await follower?.close();
    follower = null;
    stub.yearRecords = [];
    stub.yearStatus = undefined;
    stub.fail = null;
    stub.calls.length = 0;
    clock.ms = DEC_2026;
  });

  const fresh = async (db: 'state' | 'county' = 'county', enabled = true): Promise<Follower> => {
    await follower?.close();
    follower = await startFollower({
      db,
      cfg,
      identities,
      federalPort: () => stub.port,
      env: { DEMO_YEAR_ENABLED: enabled ? 'true' : 'false' },
      now: () => new Date(clock.ms),
    });
    return follower;
  };
  const sync = (f: Follower): Promise<DemoYearSyncReport> =>
    runDemoYearSync({ ctx: f.ctx, peers: f.ctx.peers });
  const storedYears = async (f: Follower): Promise<number[]> =>
    (await listDemoYearRecords(f.pool)).map((r) => r.year);
  const boardYears = async (f: Follower): Promise<number[]> => {
    const { rows } = await f.pool.query<{ year: number }>(
      "SELECT (body->'record'->>'year')::int AS year FROM board_entries WHERE entry_type = 'demo_year' ORDER BY seq",
    );
    return rows.map((r) => r.year);
  };
  const store = (f: Follower, signed: SignedDemoYearRecord) =>
    withTransaction(f.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [DEMO_YEAR_LOCK_KEY]);
      return storeDemoYearRecord(client, f.ctx.board, {
        signed,
        recordHash: demoYearRecordHash(signed.record),
        appliedAt: new Date(clock.ms),
      });
    });

  // ---- readCurrentYear ----

  it('readCurrentYear: the calendar year in America/Chicago, at the January 1st boundary', async () => {
    const f = await fresh();
    clock.ms = Date.parse('2027-01-01T05:59:59.999Z'); // 23:59:59.999 on Dec 31 in Chicago
    assert.equal(await readCurrentYear(f.pool, f.ctx), 2026);
    clock.ms = Date.parse('2027-01-01T06:00:00.000Z'); // midnight in Chicago
    assert.equal(await readCurrentYear(f.pool, f.ctx), 2027);
  });

  it('readCurrentYear: a stored record raises it, but only while DEMO_YEAR_ENABLED is on', async () => {
    const on = await fresh('county', true);
    await store(on, yearRecord(federalKey, 2028));
    assert.equal(await readCurrentYear(on.pool, on.ctx), 2028);
    // The same database, read by a tier with the flag off: the calendar year.
    const off = { env: { demoYearEnabled: false }, now: () => new Date(clock.ms) };
    assert.equal(await readCurrentYear(on.pool, off), 2026);
    // A calendar year past the record wins.
    clock.ms = Date.parse('2029-06-01T00:00:00.000Z');
    assert.equal(await readCurrentYear(on.pool, on.ctx), 2029);
  });

  // ---- the follower ----

  it('applies verified records in ascending order, each with its own board entry', async () => {
    const f = await fresh('state');
    stub.yearRecords = [yearRecord(federalKey, 2027), yearRecord(federalKey, 2028)];
    const r = await sync(f);
    assert.deepEqual(r, { reachable: true, applied: [2027, 2028], refused: [] });
    assert.deepEqual(await storedYears(f), [2027, 2028]);
    assert.deepEqual(await boardYears(f), [2027, 2028]);
    assert.ok((await f.ctx.board.verifyChain(f.pool)).ok);
    assert.equal(await readCurrentYear(f.pool, f.ctx), 2028);
    assert.deepEqual(errorLogs(f.logs), []);
    // The stored rows carry federal's record word for word.
    const stored = await listDemoYearRecords(f.pool);
    assert.deepEqual(
      stored.map((s) => s.signed),
      stub.yearRecords,
    );
  });

  it('a replay of applied records changes nothing and logs nothing', async () => {
    const f = await fresh();
    stub.yearRecords = [yearRecord(federalKey, 2027)];
    assert.deepEqual((await sync(f)).applied, [2027]);
    const again = await sync(f);
    assert.deepEqual(again, { reachable: true, applied: [], refused: [] });
    assert.deepEqual(await boardYears(f), [2027]);
    assert.deepEqual(errorLogs(f.logs), []);
  });

  const refusedCase = async (
    records: unknown[],
    expected: { year: number | null; reason: string }[],
    applied: number[] = [],
  ): Promise<Follower> => {
    const f = await fresh();
    stub.yearRecords = records;
    const r = await sync(f);
    assert.deepEqual(
      r.refused.map((x) => ({ year: x.year, reason: x.reason })),
      expected,
    );
    assert.deepEqual(r.applied, applied);
    assert.deepEqual(await storedYears(f), applied);
    for (const e of expected) {
      assert.ok(
        errorLogs(f.logs).some((l) => l.data?.['reason'] === e.reason),
        `an error log names ${e.reason}`,
      );
    }
    return f;
  };

  it('refuses a record signed by another key (bad_signature)', async () => {
    await refusedCase([yearRecord(auroraKey, 2027)], [{ year: 2027, reason: 'bad_signature' }]);
  });

  it('refuses a record tampered after signing (bad_signature)', async () => {
    const tampered = structuredClone(yearRecord(federalKey, 2027));
    tampered.record.year = 2028;
    await refusedCase([tampered], [{ year: 2028, reason: 'bad_signature' }]);
  });

  it('a malformed record makes the whole answer refused (error log), nothing applied', async () => {
    const f = await fresh();
    stub.yearRecords = [
      yearRecord(federalKey, 2027),
      { record: { format: 'vs-demo-year/v1', year: 2028 }, signature: 'x' },
    ];
    const r = await sync(f);
    assert.deepEqual(r, { reachable: false, applied: [], refused: [] });
    assert.ok(errorLogs(f.logs).some((l) => /federal answer refused/.test(l.message)));
    assert.deepEqual(await storedYears(f), []);
  });

  it('refuses a lower or equal year after a later one (not_forward), applying the rest', async () => {
    await refusedCase(
      [yearRecord(federalKey, 2028), yearRecord(federalKey, 2027)],
      [{ year: 2027, reason: 'not_forward' }],
      [2028],
    );
  });

  it('refuses a record more than five years past the calendar year (too_far_ahead)', async () => {
    await refusedCase([yearRecord(federalKey, 2032)], [{ year: 2032, reason: 'too_far_ahead' }]);
  });

  it('federal signing two records for one year is a conflict, logged; the stored one stays', async () => {
    const f = await fresh();
    const first = yearRecord(federalKey, 2027, '2026-12-01T12:00:00.000Z');
    stub.yearRecords = [first];
    assert.deepEqual((await sync(f)).applied, [2027]);
    stub.yearRecords = [yearRecord(federalKey, 2027, '2026-12-02T12:00:00.000Z')];
    const r = await sync(f);
    assert.deepEqual(
      r.refused.map((x) => [x.year, x.reason]),
      [[2027, 'demo_year_conflict']],
    );
    assert.ok(errorLogs(f.logs).some((l) => l.message === 'demo year conflict'));
    const stored = await listDemoYearRecords(f.pool);
    assert.deepEqual(
      stored.map((s) => s.signed),
      [first],
    );
  });

  it('DEMO_YEAR_ENABLED off at this tier: every record refused (disabled), nothing stored', async () => {
    const f = await fresh('county', false);
    stub.yearRecords = [yearRecord(federalKey, 2027), yearRecord(federalKey, 2028)];
    const r = await sync(f);
    assert.deepEqual(
      r.refused.map((x) => [x.year, x.reason]),
      [
        [2027, 'disabled'],
        [2028, 'disabled'],
      ],
    );
    assert.deepEqual(await storedYears(f), []);
    const lines = errorLogs(f.logs).filter((l) => /DEMO_YEAR_ENABLED is off/.test(l.message));
    assert.equal(lines.length, 1, 'one line per pass');
    assert.equal(lines[0]?.data?.['records'], 2);
  });

  it('federal unreachable or answering for another tier: nothing applied', async () => {
    const f = await fresh();
    stub.fail = 503;
    assert.deepEqual(await sync(f), { reachable: false, applied: [], refused: [] });
    assert.ok(f.logs.some((l) => l.level === 'warn' && /unreachable/.test(l.message)));
    stub.fail = null;
    stub.yearStatus = {
      format: 'vs-demo-year-status/v1',
      tier: 'aurora',
      enabled: true,
      calendarYear: 2026,
      currentYear: 2027,
      records: [yearRecord(federalKey, 2027)],
    };
    assert.equal((await sync(f)).reachable, false);
    stub.yearStatus = { format: 'something else' };
    assert.equal((await sync(f)).reachable, false);
    assert.equal(errorLogs(f.logs).length, 2);
    assert.deepEqual(await storedYears(f), []);
  });

  it('a run after a partial failure resumes where it stopped', async () => {
    const f = await fresh('state');
    const r2027 = yearRecord(federalKey, 2027);
    const r2028 = yearRecord(federalKey, 2028);
    stub.yearRecords = [r2027];
    assert.deepEqual((await sync(f)).applied, [2027]);
    stub.fail = 503;
    assert.deepEqual((await sync(f)).applied, []);
    stub.fail = null;
    stub.yearRecords = [r2027, r2028];
    assert.deepEqual((await sync(f)).applied, [2028]);
    assert.deepEqual(await boardYears(f), [2027, 2028]);
  });

  it('runs first in every election follow pass, and its report is part of the pass', async () => {
    const f = await fresh();
    stub.yearRecords = [yearRecord(federalKey, 2027)];
    const r = await runElectionSync({ ctx: f.ctx, peers: f.ctx.peers });
    assert.deepEqual(r.demoYear, { reachable: true, applied: [2027], refused: [] });
    assert.deepEqual(stub.calls.slice(0, 2), ['/demo-year', '/elections']);
  });

  it('the database refuses a record that is not after the newest stored one (VS006)', async () => {
    const f = await fresh();
    await store(f, yearRecord(federalKey, 2028));
    for (const year of [2028, 2027]) {
      await assert.rejects(
        store(f, yearRecord(federalKey, year, '2026-12-02T00:00:00.000Z')),
        (e: { code?: string }) => e.code === 'VS006',
      );
    }
    assert.deepEqual(await storedYears(f), [2028]);
    assert.deepEqual(await boardYears(f), [2028], 'the rolled-back board entries are gone');
  });

  it('storeDemoYearRecord refuses a hash that is not the record', async () => {
    const f = await fresh();
    const signed = yearRecord(federalKey, 2027);
    await assert.rejects(
      withTransaction(f.pool, (client) =>
        storeDemoYearRecord(client, f.ctx.board, {
          signed,
          recordHash: demoYearRecordHash(buildDemoYearRecord({ year: 2028, at: signed.record.at })),
          appliedAt: new Date(clock.ms),
        }),
      ),
      /does not match/,
    );
  });

  // ---- GET /demo-year ----

  it('GET /demo-year: this tier view, the flag, the calendar and current year, its records', async () => {
    const f = await fresh();
    await store(f, yearRecord(federalKey, 2027));
    const app = buildTierApp({
      tier: f.ctx.tier,
      jurisdictions: cfg,
      identity: f.ctx.identity,
      pool: f.pool,
      board: f.ctx.board,
      reconciler: null,
      logger: false,
      env: f.ctx.env,
      now: () => new Date(clock.ms),
    });
    try {
      const res = await app.inject({ method: 'GET', url: '/demo-year' });
      assert.equal(res.statusCode, 200, res.body);
      const s = DemoYearStatusSchema.parse(res.json());
      assert.deepEqual(s, {
        format: 'vs-demo-year-status/v1',
        tier: 'pine',
        enabled: true,
        calendarYear: 2026,
        currentYear: 2027,
        records: [yearRecord(federalKey, 2027)], // Ed25519 is deterministic: the same signature
      });
      // The same through readDemoYearStatus with the flag off: records listed, year not raised.
      const off = await readDemoYearStatus(f.pool, {
        tier: { id: 'pine' },
        env: { demoYearEnabled: false },
        now: () => new Date(clock.ms),
      });
      assert.equal(off.enabled, false);
      assert.equal(off.currentYear, 2026);
      assert.equal(off.records.length, 1);
    } finally {
      await app.close();
    }
  });

  it('GET /demo-year is rate-limited per client (120 a minute)', async () => {
    const f = await fresh();
    const app = buildTierApp({
      tier: f.ctx.tier,
      jurisdictions: cfg,
      identity: f.ctx.identity,
      pool: f.pool,
      board: f.ctx.board,
      reconciler: null,
      logger: false,
      env: { demoYearEnabled: true, rateLimitMultiplier: 1 },
    });
    try {
      for (let i = 0; i < 120; i += 1) {
        const ok = await app.inject({ method: 'GET', url: '/demo-year' });
        assert.equal(ok.statusCode, 200);
      }
      const limited = await app.inject({ method: 'GET', url: '/demo-year' });
      assert.equal(limited.statusCode, 429);
      assert.equal((limited.json() as { error: string }).error, 'rate_limited');
    } finally {
      await app.close();
    }
  });

  it("GET /demo-year: followers' signed polls are not counted (18 followers, multiplier 1)", async () => {
    // Every follower polls over loopback, so they share one client bucket: 18 followers at a 5 s
    // pass make 216 calls a minute against 120. A valid follower signature skips the limiter;
    // an unsigned, replayed, federal-signed or wrong-audience request is still counted.
    const f = await fresh();
    const app = buildTierApp({
      tier: f.ctx.tier,
      jurisdictions: cfg,
      identity: f.ctx.identity,
      pool: f.pool,
      board: f.ctx.board,
      reconciler: null,
      logger: false,
      env: { demoYearEnabled: true, rateLimitMultiplier: 1 },
    });
    const followers = listTiers(cfg).filter((t) => t.kind !== 'federal');
    assert.ok(followers.length >= 2);
    let nowMs = Date.now();
    const signed = (tierId: string, audience = f.ctx.tier.id): Record<string, string> =>
      signRequest(identityOf(identities, tierId), {
        method: 'GET',
        path: '/demo-year',
        audience,
        body: new Uint8Array(0),
        nowMs: (nowMs += 1),
      });
    try {
      for (let i = 0; i < 216; i += 1) {
        const peer = followers[i % followers.length]!;
        const res = await app.inject({
          method: 'GET',
          url: '/demo-year',
          headers: signed(peer.id),
        });
        assert.equal(res.statusCode, 200, `follower call ${i}`);
      }
      // The visitor bucket is untouched by those: a browser still has its 120.
      const replay = signed(followers[0]!.id);
      assert.equal(
        (await app.inject({ method: 'GET', url: '/demo-year', headers: replay })).statusCode,
        200,
      );
      for (let i = 0; i < 120; i += 1) {
        const ok = await app.inject({ method: 'GET', url: '/demo-year' });
        assert.equal(ok.statusCode, 200, `visitor call ${i}`);
      }
      const limitedStatus = async (headers?: Record<string, string>): Promise<number> =>
        (await app.inject({ method: 'GET', url: '/demo-year', ...(headers ? { headers } : {}) }))
          .statusCode;
      assert.equal(await limitedStatus(), 429, 'unsigned');
      assert.equal(await limitedStatus(replay), 429, 'a replayed follower signature');
      assert.equal(await limitedStatus(signed('federal')), 429, 'not a follower');
      assert.equal(await limitedStatus(signed(followers[0]!.id, 'elsewhere')), 429, 'audience');
      const forged = { ...signed(followers[0]!.id), [TIER_HEADER]: followers[1]!.id };
      assert.equal(await limitedStatus(forged), 429, 'another tier claimed');
    } finally {
      await app.close();
    }
  });
});
