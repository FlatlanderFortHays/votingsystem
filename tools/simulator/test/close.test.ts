// Close voting (DESIGN 7, 20; Phase 4b spec 6.3, 6.5) against the stub world (vote-world.ts): the
// simulator signs in as the federal admin, closes the newest OPEN simulator election through the
// admin API (confirm: true, sent once), then counts the states and counties that report CLOSED
// with a federal record that verifies against the pinned key. A follower that lags is not a
// failure; one that shows a record signed by another key does not count; with no OPEN election
// the job fails no_open_election and closes nothing.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  SimCloseResultSchema,
  SimJobViewSchema,
  SimStatusV3Schema,
  type SimJobView,
} from '@vs/shared';
import { simRequest, startTestSim, tempRoot, type TestSim } from './helpers.js';
import { NOW, voteWorld, type VoteWorld, type VoteWorldOptions } from './vote-world.js';

const E_OLD = 'sim-20261202-090000';
const E_NEW = 'sim-20261202-095000';

async function withClose(
  setup: (world: VoteWorld) => { elections: string[] },
  options: VoteWorldOptions,
  fn: (t: TestSim, world: VoteWorld) => Promise<void>,
): Promise<void> {
  const world = voteWorld(options);
  const { elections } = setup(world);
  const dirs = await tempRoot();
  await world.seed(dirs.dataDir, { elections, enrolled: {} });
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

async function closeVoting(t: TestSim, body: Record<string, unknown> = {}): Promise<SimJobView> {
  const res = await simRequest(t, { method: 'POST', path: '/sim/close', body });
  assert.equal(res.statusCode, 202, res.body);
  assert.equal(SimJobViewSchema.parse(res.json()).kind, 'close');
  await t.sim.idle();
  const job = t.sim.status().job;
  assert.ok(job);
  return SimJobViewSchema.parse(job);
}

const closeCalls = (world: VoteWorld): string[] =>
  world.calls.filter((c) => / POST \/elections\/[^/]+\/close$/.test(c));

describe('Close voting', () => {
  it('closes the newest OPEN election as the federal admin and counts the followers', async () => {
    await withClose(
      (world) => {
        world.addElection(E_OLD, 'OPEN');
        world.addElection(E_NEW, 'OPEN');
        world.addElection('sim-20261202-095500', 'KEY_CEREMONY');
        return { elections: [E_OLD, E_NEW, 'sim-20261202-095500'] };
      },
      {},
      async (t, world) => {
        const job = await closeVoting(t);
        assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
        const result = SimCloseResultSchema.parse(job.result);
        assert.deepEqual(result, {
          kind: 'close',
          electionId: E_NEW,
          followers: { closed: 5, total: 5 },
        });
        assert.deepEqual(closeCalls(world), [`federal POST /elections/${E_NEW}/close`]);
        assert.equal(world.elections.get(E_NEW)?.detail.state, 'CLOSED');
        assert.equal(world.elections.get(E_OLD)?.detail.state, 'OPEN');
        // Signed in as the admin only: no registrar was needed.
        assert.equal(
          world.calls.some((c) => /^(pine|cedar|harbor) POST \/login/.test(c)),
          false,
        );
        // The v3 status for older sites shows no close job.
        const v3 = SimStatusV3Schema.parse((await simRequest(t, { path: '/sim/status' })).json());
        assert.equal(v3.job, null);
        // A second press closes the remaining OPEN one.
        const second = await closeVoting(t);
        assert.equal(SimCloseResultSchema.parse(second.result).electionId, E_OLD);
        // Then nothing is left.
        const third = await closeVoting(t);
        assert.equal(third.state, 'failed');
        assert.equal(third.error?.code, 'no_open_election');
        assert.equal(closeCalls(world).length, 2);
      },
    );
  });

  it('closes the election the request names (Phase 5a), not the newest', async () => {
    await withClose(
      (world) => {
        world.addElection(E_OLD, 'OPEN');
        world.addElection(E_NEW, 'OPEN');
        return { elections: [E_OLD, E_NEW] };
      },
      {},
      async (t, world) => {
        const job = await closeVoting(t, { electionId: E_OLD });
        assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
        assert.equal(SimCloseResultSchema.parse(job.result).electionId, E_OLD);
        assert.equal(t.sim.statusV5().job?.electionId, E_OLD);
        assert.deepEqual(closeCalls(world), [`federal POST /elections/${E_OLD}/close`]);
        assert.equal(world.elections.get(E_NEW)?.detail.state, 'OPEN');
        // Named again: it is not OPEN any more.
        const again = await closeVoting(t, { electionId: E_OLD });
        assert.equal(again.error?.code, 'no_open_election');
        assert.equal(closeCalls(world).length, 1);
      },
    );
  });

  it('a lagging follower is not a failure; a forged CLOSED record does not count', async () => {
    await withClose(
      (world) => {
        world.addElection(E_NEW, 'OPEN');
        return { elections: [E_NEW] };
      },
      { lagging: new Set(['harbor']), forged: new Set(['aurora']) },
      async (t) => {
        const job = await closeVoting(t);
        assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
        assert.deepEqual(SimCloseResultSchema.parse(job.result).followers, { closed: 3, total: 5 });
        assert.ok(t.logs.some((l) => l.includes('election closed at the followers')));
      },
    );
  });

  it('no OPEN simulator election: no_open_election and nothing closed', async () => {
    await withClose(
      (world) => {
        world.addElection(E_OLD, 'CLOSED');
        world.addElection(E_NEW, 'DRAFT');
        return { elections: [E_OLD, E_NEW] };
      },
      {},
      async (t, world) => {
        const job = await closeVoting(t);
        assert.equal(job.state, 'failed');
        assert.equal(job.error?.code, 'no_open_election');
        assert.deepEqual(closeCalls(world), []);
      },
    );
  });

  it('records that do not verify are never closed', async () => {
    await withClose(
      (world) => {
        world.addElection(E_OLD, 'OPEN');
        world.addElection(E_NEW, 'OPEN');
        world.corrupt(E_NEW);
        return { elections: [E_OLD, E_NEW] };
      },
      {},
      async (t, world) => {
        const job = await closeVoting(t);
        assert.equal(SimCloseResultSchema.parse(job.result).electionId, E_OLD);
        assert.deepEqual(closeCalls(world), [`federal POST /elections/${E_OLD}/close`]);
      },
    );
  });
});
