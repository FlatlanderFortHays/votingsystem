// Start next year (Phase 5a spec 7.6) against the stub world (vote-world.ts): the simulator, as
// the federal admin, reads and verifies federal's year, closes every election federal lists as
// OPEN (each verified first), asks federal once to sign the next year's record, then waits until
// every state and county shows the new year with a record that verifies under the PINNED federal
// key. The order is fixed (close, post, wait); federal's refusals end the job with the same code;
// with DEMO_YEAR_ENABLED off at federal or a year that is not the next one nothing is closed or
// posted; followers that lag (or show a forged record) are not a failure, only not counted.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  SimJobViewV5Schema,
  SimNextYearResultSchema,
  SimStatusSchema,
  SimStatusV3Schema,
  type SimJobViewV5,
} from '@vs/shared';
import { followerReachedYear } from '../src/next-year.js';
import { simRequest, startTestSim, tempRoot, type TestSim } from './helpers.js';
import { NOW, voteWorld, type VoteWorld, type VoteWorldOptions } from './vote-world.js';

const E_OLD = 'sim-20261202-090000';
const E_NEW = 'sim-20261202-095000';
const E_HUMAN = 'general-2026'; // made by a human admin, not the simulator

async function withWorld(
  options: VoteWorldOptions,
  setup: (world: VoteWorld) => void,
  fn: (t: TestSim, world: VoteWorld) => Promise<void>,
): Promise<void> {
  const world = voteWorld(options);
  setup(world);
  const dirs = await tempRoot();
  await world.seed(dirs.dataDir, { elections: [E_OLD, E_NEW], enrolled: {} });
  const t = await startTestSim(
    {
      cfg: world.cfg,
      fetch: world.fetch,
      tierBaseUrl: (id) => `http://stub.invalid/${id}`,
      now: () => NOW,
      followTimeoutMs: 300,
      bootstrap: { admin: async () => 'AAAA-BBBB-CCCC', registrar: async () => 'AAAA-BBBB-CCCC' },
    },
    dirs,
  );
  try {
    await fn(t, world);
  } finally {
    await t.close();
    await dirs.remove();
  }
}

async function nextYear(t: TestSim, year = 2027): Promise<SimJobViewV5> {
  const res = await simRequest(t, {
    method: 'POST',
    path: '/sim/next-year',
    body: { year, confirm: true },
  });
  assert.equal(res.statusCode, 202, res.body);
  const started = SimJobViewV5Schema.parse(res.json());
  assert.equal(started.kind, 'next_year');
  await t.sim.idle();
  const job = t.sim.statusV5().job;
  assert.ok(job);
  assert.equal(job.jobId, started.jobId);
  return SimJobViewV5Schema.parse(job);
}

const federalWrites = (world: VoteWorld): string[] =>
  world.calls.filter((c) => /^federal POST \/(elections\/[^/]+\/close|demo-year)$/.test(c));

describe('Start next year (stub world)', () => {
  it('closes every OPEN election, posts the year once, then waits for every follower', async () => {
    await withWorld(
      {},
      (world) => {
        world.addElection(E_OLD, 'OPEN');
        world.addElection(E_NEW, 'CLOSED');
        world.addElection(E_HUMAN, 'OPEN');
      },
      async (t, world) => {
        assert.equal(t.sim.statusV5().year.current, 2026);
        const job = await nextYear(t);
        assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
        const result = SimNextYearResultSchema.parse(job.result);
        assert.deepEqual(result, {
          kind: 'next_year',
          year: 2027,
          closedElections: 2,
          followers: { current: 5, total: 5 },
        });
        // Closing first (every OPEN one federal lists, a human admin's too), then one POST.
        assert.deepEqual(federalWrites(world), [
          `federal POST /elections/${E_OLD}/close`,
          `federal POST /elections/${E_HUMAN}/close`,
          'federal POST /demo-year',
        ]);
        const postAt = world.calls.indexOf('federal POST /demo-year');
        const followerAsks = world.calls
          .map((c, i) => [c, i] as const)
          .filter(([c]) => /^(aurora|borealis|pine|cedar|harbor) GET \/demo-year$/.test(c));
        assert.ok(followerAsks.length >= 5);
        assert.ok(
          followerAsks.every(([, i]) => i > postAt),
          'followers asked after the post',
        );
        // The simulator's own year: federal's signed record, verified.
        const year = t.sim.statusV5().year;
        assert.equal(year.current, 2027);
        assert.equal(year.calendar, 2026);
        assert.equal(year.enabled, true);
        // The deployed site's status documents never see this job kind.
        const v4 = SimStatusSchema.parse((await simRequest(t, { path: '/sim/status/v4' })).json());
        assert.equal(v4.job, null);
        const v3 = SimStatusV3Schema.parse((await simRequest(t, { path: '/sim/status' })).json());
        assert.equal(v3.job, null);
        // Logs: years and counts only.
        assert.ok(t.logs.some((l) => l.includes('demo year started') && l.includes('2027')));
      },
    );
  });

  it("federal's refusals end the job with the same code", async () => {
    for (const code of [
      'election_open',
      'demo_year_not_next',
      'demo_year_limit',
      'demo_year_disabled',
    ]) {
      await withWorld(
        { refuseYear: code },
        () => undefined,
        async (t) => {
          const job = await nextYear(t);
          assert.equal(job.state, 'failed', code);
          assert.equal(job.error?.code, code, code);
          assert.equal(t.sim.statusV5().year.current, 2026);
        },
      );
    }
  });

  it('an OPEN election whose records do not verify is not closed: federal refuses election_open', async () => {
    await withWorld(
      {},
      (world) => {
        world.addElection(E_OLD, 'OPEN');
        world.corrupt(E_OLD);
      },
      async (t, world) => {
        const job = await nextYear(t);
        assert.equal(job.error?.code, 'election_open');
        assert.deepEqual(federalWrites(world), ['federal POST /demo-year']);
      },
    );
  });

  it('DEMO_YEAR_ENABLED off at federal, or not the next year: nothing closed or posted', async () => {
    await withWorld(
      { demoYearEnabled: false },
      (world) => world.addElection(E_OLD, 'OPEN'),
      async (t, world) => {
        const job = await nextYear(t);
        assert.equal(job.error?.code, 'demo_year_disabled');
        assert.match(job.error?.message ?? '', /DEMO_YEAR_ENABLED is off/);
        assert.deepEqual(federalWrites(world), []);
      },
    );
    await withWorld(
      {},
      (world) => world.addElection(E_OLD, 'OPEN'),
      async (t, world) => {
        for (const year of [2026, 2028]) {
          const job = await nextYear(t, year);
          assert.equal(job.error?.code, 'demo_year_not_next', String(year));
          assert.match(job.error?.message ?? '', /already in 2026/);
        }
        assert.deepEqual(federalWrites(world), []);
        assert.equal(world.elections.get(E_OLD)?.detail.state, 'OPEN');
        // From 2027 the next one is 2028.
        world.startYear(2027);
        world.elections.get(E_OLD)!.detail.state = 'OPEN';
        const job = await nextYear(t, 2028);
        assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
        assert.equal(t.sim.statusV5().year.current, 2028);
      },
    );
  });

  it('a follower that lags or shows a forged record is not counted, and not a failure', async () => {
    await withWorld(
      { yearLagging: new Set(['harbor']), yearForged: new Set(['aurora']) },
      () => undefined,
      async (t) => {
        const job = await nextYear(t);
        assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
        assert.deepEqual(SimNextYearResultSchema.parse(job.result).followers, {
          current: 3,
          total: 5,
        });
      },
    );
  });

  it('followerReachedYear needs the tier, the year and a record that verifies', () => {
    const world = voteWorld();
    world.startYear(2027);
    const key = world.cfg.federal.publicKey;
    const status = {
      format: 'vs-demo-year-status/v1' as const,
      tier: 'pine',
      enabled: true,
      calendarYear: 2026,
      currentYear: 2027,
      records: [...world.yearRecords],
    };
    assert.equal(followerReachedYear('pine', status, 2027, key), true);
    assert.equal(followerReachedYear('cedar', status, 2027, key), false);
    assert.equal(followerReachedYear('pine', status, 2028, key), false);
    assert.equal(followerReachedYear('pine', { ...status, currentYear: 2026 }, 2027, key), false);
    assert.equal(followerReachedYear('pine', { ...status, records: [] }, 2027, key), false);
    assert.equal(followerReachedYear('pine', status, 2027, null), false);
    const tampered = structuredClone(world.yearRecords[0]!);
    tampered.record.at = '2026-12-02T10:00:01.000Z';
    assert.equal(followerReachedYear('pine', { ...status, records: [tampered] }, 2027, key), false);
  });
});
