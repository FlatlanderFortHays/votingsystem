// Jobs (Phase 4a spec 7.1, 4.11): one at a time (409 job_running, Phase 4b's vote and close
// included), every answer schema-valid,
// failures carry one of the documented codes, close() interrupts a running job, and setup without
// sim-data accounts or bootstrap codes fails as bootstrap_unavailable.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  drawElectionForm,
  SimJobViewSchema,
  SimJobViewV5Schema,
  SimStatusSchema,
  type SimJobView,
} from '@vs/shared';
import { JobRunner, simErrorOf } from '../src/jobs.js';
import { SimJobError } from '../src/errors.js';
import { SimDataError } from '../src/store.js';
import { TierError } from '../src/tiers.js';
import { fixtureConfig, simRequest, startTestSim, waitFor } from './helpers.js';

const noLog = (): void => undefined;

describe('JobRunner', () => {
  it('runs one job at a time and reports progress, result and errors', async () => {
    const runner = new JobRunner({ now: () => new Date(), log: noLog });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { view, finished } = runner.start('setup', async (control) => {
      control.progress({ step: 'working', done: 1, total: 3 });
      await gate;
      return { kind: 'setup', admin: true, registrars: 3 };
    });
    assert.equal(SimJobViewV5Schema.parse(view).state, 'running');
    assert.throws(
      () => runner.start('register', async () => ({ kind: 'register', year: 2026, counties: [] })),
      {
        name: 'JobRunningError',
      },
    );
    const mid = runner.view();
    assert.ok(mid);
    assert.equal(mid.step, 'working');
    assert.equal(mid.done, 1);
    assert.equal(mid.total, 3);
    release();
    const end = SimJobViewV5Schema.parse(await finished);
    assert.equal(end.state, 'succeeded');
    assert.deepEqual(end.result, { kind: 'setup', admin: true, registrars: 3 });
    assert.ok(end.finishedAt);
    // The last finished job stays visible; a new one can start.
    assert.equal(runner.view()?.jobId, end.jobId);
    const failed = await runner.start('register', async () => {
      throw new SimJobError('setup_failed', 'pine refused the login');
    }).finished;
    assert.equal(SimJobViewV5Schema.parse(failed).state, 'failed');
    assert.deepEqual(failed.error, { code: 'setup_failed', message: 'pine refused the login' });
    assert.equal(failed.result, null);
  });

  it('maps errors to codes and never passes an unknown error message on', () => {
    assert.equal(
      simErrorOf(new TierError('tier_unreachable', 'pine', null, null)).code,
      'tier_unreachable',
    );
    assert.deepEqual(simErrorOf(new TierError('tier_error', 'pine', 409, 'invalid_status')), {
      code: 'tier_error',
      message: 'pine answered 409 invalid_status',
    });
    assert.equal(simErrorOf(new SimDataError('sim_data_invalid', 'x')).code, 'sim_data_invalid');
    const secret = 'ABCD-EFGH-JKMN';
    const internal = simErrorOf(new Error(`boom ${secret}`));
    assert.equal(internal.code, 'internal');
    assert.equal(internal.message.includes(secret), false);
  });

  it('close() aborts the running job, which ends interrupted, and refuses new jobs', async () => {
    const runner = new JobRunner({ now: () => new Date(), log: noLog });
    const { finished } = runner.start('create', async (control) => {
      await new Promise<void>((_resolve, reject) => {
        control.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
      return { kind: 'setup', admin: false, registrars: 0 };
    });
    await runner.close();
    const end = await finished;
    assert.equal(end.state, 'failed');
    assert.equal(end.error?.code, 'interrupted');
    assert.throws(() =>
      runner.start('setup', async () => ({ kind: 'setup', admin: false, registrars: 0 })),
    );
  });
});

describe('simulator jobs over /sim', () => {
  it('a second job while one runs is 409 job_running; close() interrupts it', async () => {
    // Every tier call hangs until aborted: the first job stays running.
    const hanging: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const t = await startTestSim({
      fetch: hanging,
      requestTimeoutMs: 60_000,
      bootstrap: { admin: async () => 'AAAA-BBBB-CCCC', registrar: async () => 'AAAA-BBBB-CCCC' },
    });
    try {
      const first = await simRequest(t, {
        method: 'POST',
        path: '/sim/register',
        body: { perCounty: 2 },
      });
      assert.equal(first.statusCode, 202, first.body);
      const view = SimJobViewSchema.parse(first.json());
      assert.equal(view.kind, 'register');
      assert.equal(view.state, 'running');

      for (const [path, body] of [
        ['/sim/randomize', {}],
        ['/sim/register', { scale: 0.5 }],
        ['/sim/register', {}],
        ['/sim/vote', {}],
        ['/sim/close', {}],
        // Phase 5a
        ['/sim/elections', drawElectionForm(fixtureConfig(), 2026, () => 0.5)],
        ['/sim/next-year', { year: 2027, confirm: true }],
      ] as const) {
        const res = await simRequest(t, { method: 'POST', path, body });
        assert.equal(res.statusCode, 409, path);
        assert.equal(res.json<{ error: string }>().error, 'job_running');
      }
      const status = SimStatusSchema.parse(
        (await simRequest(t, { path: '/sim/status/v4' })).json(),
      );
      assert.equal(status.job?.jobId, view.jobId);
      assert.equal(status.job?.state, 'running');

      await t.sim.close();
      const end = t.sim.status().job as SimJobView;
      assert.equal(SimJobViewSchema.parse(end).state, 'failed');
      assert.equal(end.error?.code, 'interrupted');
    } finally {
      await t.close();
    }
  });

  it('setup without sim-data accounts and without bootstrap codes is bootstrap_unavailable', async () => {
    const t = await startTestSim({ bootstrap: null });
    try {
      const view = SimJobViewSchema.parse(await t.sim.setup());
      assert.equal(view.kind, 'setup');
      assert.equal(view.state, 'failed');
      assert.equal(view.error?.code, 'bootstrap_unavailable');
      const status = SimStatusSchema.parse(
        (await simRequest(t, { path: '/sim/status/v4' })).json(),
      );
      assert.equal(status.ready, false);
      assert.equal(status.job?.jobId, view.jobId);

      // A job that needs setup runs it first, inside the same job, and fails the same way.
      const res = await simRequest(t, { method: 'POST', path: '/sim/register' });
      assert.equal(res.statusCode, 202);
      await waitFor(() => t.sim.status().job?.state !== 'running');
      const job = t.sim.status().job;
      assert.equal(job?.kind, 'register');
      assert.equal(job?.error?.code, 'bootstrap_unavailable');
    } finally {
      await t.close();
    }
  });

  it('an unreachable federal fails setup as tier_unreachable without hanging', async () => {
    const t = await startTestSim({
      bootstrap: { admin: async () => 'AAAA-BBBB-CCCC', registrar: async () => 'AAAA-BBBB-CCCC' },
      requestTimeoutMs: 200,
    });
    try {
      const view = await t.sim.setup();
      assert.equal(view.state, 'failed');
      assert.equal(view.error?.code, 'tier_unreachable');
      assert.match(view.error?.message ?? '', /could not be reached/);
    } finally {
      await t.close();
    }
  });

  it('a failing bootstrap callback never leaks its message', async () => {
    const leaky = 'postgres://user:hunter2@127.0.0.1:1/vote_federal';
    const t = await startTestSim({
      bootstrap: {
        admin: async () => {
          throw new Error(leaky);
        },
        registrar: async () => {
          throw new Error(leaky);
        },
      },
    });
    try {
      const view = await t.sim.setup();
      assert.equal(view.error?.code, 'setup_failed');
      assert.equal(JSON.stringify(view).includes('hunter2'), false);
      assert.equal(t.logs.join('\n').includes('hunter2'), false);
    } finally {
      await t.close();
    }
  });
});
