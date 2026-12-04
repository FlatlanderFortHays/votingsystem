// Count (Phase 5b spec 8.3, 8.5, 10.3) against the stub world (count-world.ts): the simulator signs
// in as the federal admin, verifies the election, starts the count, verifies federal's count basis
// and waits for the agreeing tiers to accept it, uploads every trustee's shares made by
// trustee:decrypt (a stub here that writes real shares), waits for every tier's signed results,
// certifies and compares the counted numbers with its own votes files. A lying trustee's false
// upload goes first and must be refused; re-pressing resumes from TALLYING or CERTIFIED; every
// failure path ends with its code. The route checks its body, the election, the lying trustee,
// the trustees' share files (shares_unavailable) and the public limits, in that order.
import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  ErrorBodySchema,
  SimCountResultSchema,
  SimJobViewV6Schema,
  SimStatusSchema,
  SimStatusV5Schema,
  SimStatusV6Schema,
  type SimJobViewV6,
} from '@vs/shared';
import { SimStore } from '../src/index.js';
import type { RunDecryptFn } from '../src/context.js';
import {
  publicRequest,
  simRequest,
  startTestSim,
  tempRoot,
  testClock,
  waitFor,
  type TestSim,
} from './helpers.js';
import { countWorld, NOW, type CountWorld, type CountWorldOptions } from './count-world.js';

const E = 'sim-20261203-090000';
const NAMES = ['Demo General Election', 'Alex Rivers', 'Blair Summit'];
const TALLY = {
  pine: { counts: { rivers: 1 }, untallied: 1 },
  cedar: { counts: { summit: 1 } },
};

async function withCount(
  options: CountWorldOptions,
  setup: (world: CountWorld) => void,
  fn: (t: TestSim, world: CountWorld) => Promise<void>,
  o: { runDecrypt?: (world: CountWorld) => RunDecryptFn; followTimeoutMs?: number } = {},
): Promise<void> {
  const world = countWorld(options);
  setup(world);
  const dirs = await tempRoot();
  await world.seed(dirs.dataDir, dirs.trusteesDir, [E], TALLY);
  const t = await startTestSim(
    {
      cfg: world.cfg,
      fetch: world.fetch,
      tierBaseUrl: (id) => `http://stub.invalid/${id}`,
      now: () => NOW,
      runDecrypt: o.runDecrypt?.(world) ?? world.runDecrypt,
      followTimeoutMs: o.followTimeoutMs ?? 1_500,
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

async function count(t: TestSim, body: Record<string, unknown> = { electionId: E }) {
  const res = await simRequest(t, { method: 'POST', path: '/sim/count', body });
  assert.equal(res.statusCode, 202, res.body);
  const started = SimJobViewV6Schema.parse(res.json());
  assert.equal(started.kind, 'count');
  await t.sim.idle();
  const job = t.sim.statusV6().job;
  assert.ok(job);
  assert.equal(job.jobId, started.jobId);
  return SimJobViewV6Schema.parse(job);
}

const posts = (world: CountWorld, what: string): string[] =>
  world.calls.filter((c) => c.startsWith('federal POST') && c.endsWith(`/${what}`));

function assertNoNames(t: TestSim, job: SimJobViewV6): void {
  for (const text of [...t.logs, JSON.stringify(job)]) {
    for (const name of NAMES) assert.equal(text.includes(name), false, `${name} in ${text}`);
  }
}

describe('Count', () => {
  it('runs from CLOSED to CERTIFIED and compares with the simulator tally', async () => {
    await withCount(
      { oddCounty: 'pine' },
      (w) => w.addElection(E, 'CLOSED'),
      async (t, world) => {
        const job = await count(t);
        assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
        assert.equal(job.electionId, E);
        assert.equal(job.done, job.total);
        const result = SimCountResultSchema.parse(job.result);
        const e = world.elections.get(E);
        assert.ok(e);
        assert.equal(e.detail.state, 'CERTIFIED');
        assert.equal(result.basisHash, e.basisHash);
        assert.deepEqual(result.counties, [
          { countyId: 'pine', outcome: 'two_of_three', oddTier: 'pine', reason: null },
          { countyId: 'cedar', outcome: 'agreed', oddTier: null, reason: null },
          { countyId: 'harbor', outcome: 'agreed', oddTier: null, reason: null },
        ]);
        assert.deepEqual(result.refusals, []);
        assert.deepEqual(result.results, { published: 6, total: 6 });
        assert.equal(result.certified, true);
        // pine 3 + cedar 1 counted (pine's own database is odd and says disputed; state and
        // federal agree); the simulator recorded 2 choices and lost 1: 1 vote by a person.
        assert.deepEqual(result.comparison, { counted: 4, simulated: 2, untallied: 1, people: 1 });
        // The flow: one start-count, one upload per trustee (each made by trustee:decrypt), one
        // certify.
        assert.equal(posts(world, 'start-count').length, 1);
        assert.deepEqual(
          world.uploads.map((u) => `${u.trusteeId} ${u.status}`),
          world.cfg.trustees.map((tr) => `${tr.id} 201`),
        );
        assert.deepEqual(
          world.decryptCalls,
          world.cfg.trustees.map((tr) => tr.id),
        );
        assert.equal(posts(world, 'certify').length, 1);
        // The summary is in sim-data and in the v6 status; v5 shows no job for a count.
        const summary = await new SimStore(t.dirs.dataDir).readCount(E);
        assert.ok(summary);
        assert.equal(summary.basisHash, e.basisHash);
        assert.equal(summary.certified, true);
        assert.deepEqual(
          summary.simulated.find((s) => s.countyId === 'pine'),
          { countyId: 'pine', simulated: 1, untallied: 1 },
        );
        assert.deepEqual(
          summary.simulated.find((s) => s.countyId === 'harbor'),
          { countyId: 'harbor', simulated: 0, untallied: 0 },
        );
        const v6 = SimStatusV6Schema.parse(t.sim.statusV6());
        assert.deepEqual(v6.elections[0]?.count, summary);
        const v5 = SimStatusV5Schema.parse(
          (await simRequest(t, { path: '/sim/status/v5' })).json(),
        );
        assert.equal(v5.job, null);
        assert.equal(SimStatusSchema.parse(t.sim.status()).job, null);
        assert.ok(t.logs.some((l) => l.includes('count started')));
        assert.ok(t.logs.some((l) => l.includes('election certified')));
        assertNoNames(t, job);
        // Pressing again resumes at CERTIFIED: nothing is posted again.
        const again = await count(t);
        assert.equal(again.state, 'succeeded', JSON.stringify(again.error));
        assert.equal(posts(world, 'start-count').length, 1);
        assert.equal(posts(world, 'certify').length, 1);
        assert.equal(world.uploads.length, world.cfg.trustees.length);
      },
    );
  });

  it('a lying trustee uploads a false share first: refused, then its honest file completes', async () => {
    await withCount(
      {},
      (w) => w.addElection(E, 'CLOSED'),
      async (t, world) => {
        const job = await count(t, { electionId: E, lyingTrustee: 'aurora' });
        assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
        const result = SimCountResultSchema.parse(job.result);
        assert.equal(result.refusals.length, 1);
        const refusal = result.refusals[0];
        assert.ok(refusal);
        assert.equal(refusal.trusteeId, 'aurora');
        assert.equal(refusal.contestId.length > 0, true);
        const aurora = world.uploads.filter((u) => u.trusteeId === 'aurora');
        assert.deepEqual(
          aurora.map((u) => u.status),
          [400, 201],
        );
        assert.equal(world.elections.get(E)?.detail.state, 'CERTIFIED');
        assert.ok(t.logs.some((l) => l.includes('false share refused') && l.includes('aurora')));
        // The summary keeps the refusal.
        assert.deepEqual(t.sim.statusV6().elections[0]?.count?.refusals, result.refusals);
        assertNoNames(t, job);
      },
    );
  });

  it('federal accepting the false share fails lie_accepted', async () => {
    await withCount(
      { acceptLies: true },
      (w) => w.addElection(E, 'CLOSED'),
      async (t) => {
        const job = await count(t, { electionId: E, lyingTrustee: 'pine' });
        assert.equal(job.state, 'failed');
        assert.equal(job.error?.code, 'lie_accepted');
      },
    );
  });

  it('resumes from TALLYING: no start-count, the missing uploads, certify', async () => {
    await withCount(
      {},
      (w) => {
        w.addElection(E, 'TALLYING');
        w.uploadHonest(E, 'federal');
      },
      async (t, world) => {
        const job = await count(t);
        assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
        assert.equal(posts(world, 'start-count').length, 0);
        // federal's shares were already there: no decrypt and no upload for it.
        assert.equal(world.decryptCalls.includes('federal'), false);
        assert.equal(world.uploads.length, world.cfg.trustees.length - 1);
        assert.equal(posts(world, 'certify').length, 1);
        assert.equal(world.elections.get(E)?.detail.state, 'CERTIFIED');
      },
    );
  });

  it('an agreeing tier that refuses the basis fails basis_refused; an odd one is a warning', async () => {
    await withCount(
      { refusingTier: { tierId: 'aurora', reason: 'basis_misstates_self' } },
      (w) => w.addElection(E, 'CLOSED'),
      async (t, world) => {
        const job = await count(t);
        assert.equal(job.state, 'failed');
        assert.equal(job.error?.code, 'basis_refused');
        assert.match(
          job.error?.message ?? '',
          /aurora refused the count basis: basis_misstates_self/,
        );
        assert.equal(world.uploads.length, 0);
      },
    );
    await withCount(
      { oddCounty: 'pine', refusingTier: { tierId: 'pine', reason: 'basis_misstates_self' } },
      (w) => w.addElection(E, 'CLOSED'),
      async (t, world) => {
        const job = await count(t);
        assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
        // pine publishes nothing (it refused); the other five tiers verify.
        assert.deepEqual(SimCountResultSchema.parse(job.result).results, {
          published: 5,
          total: 6,
        });
        assert.equal(world.elections.get(E)?.detail.state, 'CERTIFIED');
        assert.ok(t.logs.some((l) => l.includes('an odd tier refused the count basis')));
      },
      { followTimeoutMs: 400 },
    );
  });

  it('a tier holding another basis fails basis_equivocation', async () => {
    await withCount(
      { equivocatingTier: 'harbor' },
      (w) => w.addElection(E, 'CLOSED'),
      async (t) => {
        const job = await count(t);
        assert.equal(job.error?.code, 'basis_equivocation');
        assert.match(job.error?.message ?? '', /harbor/);
      },
    );
  });

  it('an agreeing tier that never re-checks the basis fails count_unconfirmed', async () => {
    await withCount(
      { silentTiers: new Set(['cedar']) },
      (w) => w.addElection(E, 'CLOSED'),
      async (t, world) => {
        const job = await count(t);
        assert.equal(job.error?.code, 'count_unconfirmed');
        assert.match(job.error?.message ?? '', /cedar/);
        assert.equal(world.uploads.length, 0);
      },
      { followTimeoutMs: 300 },
    );
  });

  it('certify: results_missing is retried, then fails; other refusals fail at once', async () => {
    await withCount(
      { certifyMissing: 2 },
      (w) => w.addElection(E, 'CLOSED'),
      async (t, world) => {
        const job = await count(t);
        assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
        assert.equal(posts(world, 'certify').length, 3);
      },
    );
    await withCount(
      { certifyMissing: 1_000_000 },
      (w) => w.addElection(E, 'CLOSED'),
      async (t, world) => {
        const job = await count(t);
        assert.equal(job.error?.code, 'results_missing');
        assert.ok(posts(world, 'certify').length >= 2);
        assert.equal(world.elections.get(E)?.detail.state, 'TALLYING');
      },
      { followTimeoutMs: 300 },
    );
    for (const code of ['results_mismatch', 'basis_refused', 'shares_missing']) {
      await withCount(
        { certifyRefusal: code },
        (w) => w.addElection(E, 'CLOSED'),
        async (t, world) => {
          const job = await count(t);
          assert.equal(job.error?.code, code);
          assert.equal(posts(world, 'certify').length, 1);
        },
      );
    }
  });

  it('trustee:decrypt failing is trustee_decrypt_failed; refusing (exit 2) is basis_refused', async () => {
    await withCount(
      { decryptExit: { cedar: 1 } },
      (w) => w.addElection(E, 'CLOSED'),
      async (t) => {
        const job = await count(t);
        assert.equal(job.error?.code, 'trustee_decrypt_failed');
        assert.match(job.error?.message ?? '', /trustee:decrypt for cedar failed/);
      },
    );
    await withCount(
      { decryptExit: { federal: 2 } },
      (w) => w.addElection(E, 'CLOSED'),
      async (t) => {
        const job = await count(t);
        assert.equal(job.error?.code, 'basis_refused');
      },
    );
    // A decrypt that throws (its message never passes on).
    await withCount(
      {},
      (w) => w.addElection(E, 'CLOSED'),
      async (t) => {
        const job = await count(t);
        assert.equal(job.error?.code, 'trustee_decrypt_failed');
        assert.equal(JSON.stringify(job).includes('secret-path'), false);
        assert.equal(t.logs.join('\n').includes('secret-path'), false);
      },
      {
        runDecrypt: () => async () => {
          throw new Error('cannot read /secret-path/federal.share.json');
        },
      },
    );
  });

  it('start-count refused with followers_closing is tried again (F4)', async () => {
    await withCount(
      { followersClosing: 2 },
      (w) => w.addElection(E, 'CLOSED'),
      async (t, world) => {
        const job = await count(t);
        assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
        assert.equal(posts(world, 'start-count').length, 3);
      },
    );
  });

  it('a truncated shares file left by an earlier stop is made again (F6)', async () => {
    await withCount(
      {},
      (w) => w.addElection(E, 'CLOSED'),
      async (t, world) => {
        const first = world.cfg.trustees[0]!.id;
        await writeFile(join(t.dirs.trusteesDir, E, `${first}.shares.json`), '{"format":"vs-tr');
        const job = await count(t);
        assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
        assert.ok(world.decryptCalls.includes(first));
        assert.ok(t.logs.some((l) => l.includes('trustee shares file replaced')));
      },
    );
  });

  it('an election still OPEN fails not_closed, posting nothing', async () => {
    await withCount(
      {},
      (w) => w.addElection(E, 'OPEN'),
      async (t, world) => {
        const job = await count(t);
        assert.equal(job.error?.code, 'not_closed');
        assert.equal(posts(world, 'start-count').length, 0);
      },
    );
  });

  it('the v5 and v4 statuses show no job while a count job runs', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    await withCount(
      {},
      (w) => w.addElection(E, 'CLOSED'),
      async (t) => {
        const res = await simRequest(t, {
          method: 'POST',
          path: '/sim/count',
          body: { electionId: E },
        });
        assert.equal(res.statusCode, 202, res.body);
        await waitFor(() => t.sim.statusV6().job?.step.startsWith("The trustees'") === true);
        assert.equal(t.sim.statusV6().job?.state, 'running');
        assert.equal(SimStatusV5Schema.parse(t.sim.statusV5()).job, null);
        assert.equal(SimStatusSchema.parse(t.sim.status()).job, null);
        // One job at a time.
        const busy = await simRequest(t, {
          method: 'POST',
          path: '/sim/count',
          body: { electionId: E },
        });
        assert.equal(busy.statusCode, 409);
        assert.equal(ErrorBodySchema.parse(busy.json()).error, 'job_running');
        release();
        await t.sim.idle();
        assert.equal(t.sim.statusV6().job?.state, 'succeeded');
      },
      {
        runDecrypt: (world) => async (argv, out, err, options) => {
          await gate;
          return world.runDecrypt(argv, out, err, options);
        },
      },
    );
  });
});

describe('POST /sim/count route checks', () => {
  const expectError = (
    res: Awaited<ReturnType<typeof simRequest>>,
    status: number,
    error: string,
  ): string => {
    assert.equal(res.statusCode, status, res.body);
    const body = ErrorBodySchema.parse(res.json());
    assert.equal(body.error, error);
    return body.message ?? '';
  };

  it('in order: bad_request, unknown_election, bad_request (trustee), shares_unavailable', async () => {
    const world = countWorld();
    world.addElection(E, 'CLOSED');
    for (const mode of ['local', 'public'] as const) {
      const dirs = await tempRoot();
      await world.seed(dirs.dataDir, dirs.trusteesDir, [E]);
      const t = await startTestSim({ cfg: world.cfg, mode }, dirs);
      const post = (body: unknown) =>
        mode === 'public'
          ? publicRequest(t, { method: 'POST', path: '/sim/count', body })
          : simRequest(t, { method: 'POST', path: '/sim/count', body });
      try {
        expectError(await post({ electionId: E, extra: 1 }), 400, 'bad_request');
        expectError(await post({}), 400, 'bad_request');
        expectError(await post({ electionId: 'sim-20990101-000000' }), 400, 'unknown_election');
        expectError(await post({ electionId: E, lyingTrustee: 'nobody' }), 400, 'bad_request');
        await rm(join(dirs.trusteesDir, E, 'cedar.share.json'));
        const message = expectError(await post({ electionId: E }), 409, 'shares_unavailable');
        if (mode === 'public') assert.match(message, /too old to count on the shared demo/);
        else assert.match(message, /missing from the trustees folder/);
        // Nothing started.
        assert.equal(t.sim.statusV6().job, null);
      } finally {
        await t.close();
        await dirs.remove();
      }
    }
  });

  it('public limits: 4 per hour per client, 12 per hour in total, counted only when a job starts', async () => {
    const world = countWorld();
    world.addElection(E, 'CLOSED');
    const dirs = await tempRoot();
    await world.seed(dirs.dataDir, dirs.trusteesDir, [E]);
    const clock = testClock(NOW);
    // No tier is reachable: each job fails at once (no bootstrap code), which is all limits need.
    const t = await startTestSim({ cfg: world.cfg, mode: 'public', now: clock.now }, dirs);
    const start = (client: number, body: unknown = { electionId: E }) =>
      publicRequest(t, { method: 'POST', path: '/sim/count', client, body });
    const startAndFinish = async (client: number): Promise<void> => {
      const res = await start(client);
      assert.equal(res.statusCode, 202, `client ${client}: ${res.body}`);
      await t.sim.idle();
    };
    try {
      // Refused bodies cost nothing.
      for (let i = 0; i < 5; i++) expectError(await start(1, { x: 1 }), 400, 'bad_request');
      for (let i = 0; i < 4; i++) await startAndFinish(1);
      const denied = await start(1);
      assert.match(expectError(denied, 429, 'rate_limited'), /Count runs from your address/);
      assert.equal(denied.headers['retry-after'], '3600');
      for (let i = 0; i < 4; i++) await startAndFinish(2);
      for (let i = 0; i < 4; i++) await startAndFinish(3);
      assert.match(
        expectError(await start(4), 429, 'rate_limited'),
        /Count runs on this shared demo/,
      );
      clock.advance(3600 * 1000);
      await startAndFinish(4);
    } finally {
      await t.close();
      await dirs.remove();
    }
  });
});
