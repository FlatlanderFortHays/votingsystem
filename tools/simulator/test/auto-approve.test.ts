// The automatic simulated registrar (site restructure spec B, C2) against stub counties (no
// PostgreSQL): off by default; waiting for setup without a single tier call; a pass approves only a
// person's own applications (never a simulated identity or a cached simulated voter) and holds the
// code of a registered-at-once approval for its applicant's own status token; per-pass budgets;
// county failures back off on the simulator's clock and never stop the other counties; code
// requests from POST /sim/my-code start the next pass early and never replace a human registrar's
// code; held codes the county no longer reports are dropped; the approver's calls are local (no
// cf-connecting-ip); it never blocks a job start; it stops cleanly; passes never overlap; and a
// registrar session shared by concurrent callers logs in once. No code, token, application id or
// identity value reaches a log line or the status. The applications here are old enough for the
// unchecked fallback (the deployed site's path, Phase 5a); check-ins are in check-in.test.ts.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { RegistrarQueueSchema, SIM_AUTO_APPROVE, SimStatusSchema } from '@vs/shared';
import { ActorSession, enrollWithCode, newAuthenticator } from '../src/actors.js';
import { SimStore } from '../src/index.js';
import { createTierClient } from '../src/tiers.js';
import {
  approveCalls,
  assertClean,
  b64,
  CODE_TTL_MS,
  codeCalls,
  FAST,
  NOW,
  sleep,
  tierCalls,
  withRig,
  World,
} from './approve-world.js';
import {
  clientIp,
  fixtureConfig,
  publicRequest,
  simRequest,
  testClock,
  waitFor,
} from './helpers.js';

describe('the automatic simulated registrar (stub counties)', () => {
  it('is off by default: no pass, no tier call', async () => {
    await withRig({}, async ({ t, world }) => {
      const before = world.calls.length;
      await sleep(300);
      assert.equal(world.calls.length, before);
      const status = SimStatusSchema.parse(t.sim.status());
      assert.deepEqual(status.autoApprove, {
        enabled: false,
        state: 'off',
        lastPass: null,
        totals: { passes: 0, approved: 0, codesIssued: 0 },
      });
      assert.equal(status.format, 'vs-sim-status/v4');
    });
  });

  it('enabled before setup: waiting_for_setup, with no tier call and no bootstrap', async () => {
    await withRig(
      { autoApprove: { idleIntervalMs: 30 }, setup: false },
      async ({ t, world, ...rig }) => {
        world.add('pine', { regular: 5 });
        assert.equal(t.sim.status().autoApprove.state, 'waiting_for_setup');
        await sleep(300);
        // Only the startup read of federal's demo year (Phase 5a): no registrar call at all.
        assert.deepEqual(
          world.calls.map((c) => c.line),
          ['federal GET /demo-year'],
        );
        assert.equal(rig.bootstrapCalls, 0);
        const view = SimStatusSchema.parse(t.sim.status()).autoApprove;
        assert.deepEqual(view, {
          enabled: true,
          state: 'waiting_for_setup',
          lastPass: null,
          totals: { passes: 0, approved: 0, codesIssued: 0 },
        });
      },
    );
  });

  it('approves only own applications and holds a registered-at-once code for its token only', async () => {
    let cached = '';
    await withRig(
      {
        autoApprove: FAST,
        before: async (world, dirs) => {
          // A simulated voter sim-data knows (its identity is not a simulated one here, so only
          // the id cache can tell).
          cached = randomUUID();
          const store = new SimStore(dirs.dataDir);
          await store.ensureDirs();
          await store.writeVoters('pine', [
            {
              k: 0,
              identityIndex: 70,
              credential: null,
              registrations: [
                {
                  year: 2026,
                  applicationId: cached,
                  statusToken: b64(77),
                  status: 'submitted',
                  reason: null,
                  updatedAt: NOW.toISOString(),
                },
              ],
            },
          ]);
          void world;
        },
      },
      async (rig) => {
        const { t, world } = rig;
        const mine = world.add('pine', { regular: 5 });
        const simulated = world.add('pine', { simulated: 3 });
        const known = world.add('pine', { regular: 6 }, cached);
        await waitFor(() => t.sim.status().autoApprove.totals.approved >= 1, 5_000);
        await sleep(200); // a few more passes: nothing else is approved
        assert.equal(world.count(approveCalls), 1);
        assert.equal(
          world.count(new RegExp(`/applications/${mine.app.applicationId}/approve$`)),
          1,
        );
        assert.equal(simulated.app.status, 'submitted');
        assert.equal(known.app.status, 'submitted');
        const status = SimStatusSchema.parse(t.sim.status());
        assert.equal(status.codesWaiting, 1);
        assert.equal(status.autoApprove.state, 'on');
        assert.equal(status.autoApprove.totals.approved, 1);
        assert.equal(status.autoApprove.totals.codesIssued, 1);
        assert.ok(status.autoApprove.totals.passes >= 2);

        // Only the applicant's own token gets the code; the code is never issued twice.
        const wrong = await simRequest(t, {
          method: 'POST',
          path: '/sim/my-code',
          body: {
            countyId: 'pine',
            applicationId: mine.app.applicationId,
            statusToken: simulated.token,
          },
        });
        assert.equal(wrong.statusCode, 404);
        const answer = await rig.myCode(mine);
        assert.equal(answer.status, 'registered');
        assert.equal(answer.enrollmentCode?.code, world.codes[0]);
        assert.equal(world.codes.length, 1);
        assert.ok(t.logs.some((l) => l.startsWith('info auto-approve pass ')));
        assertClean(rig);
      },
    );
  });

  it('a pass approves at most maxApprovalsPerPass; the rest come at the active interval', async () => {
    assert.equal(SIM_AUTO_APPROVE.maxApprovalsPerPass, 20);
    await withRig(
      { autoApprove: { activeIntervalMs: 100, idleIntervalMs: 60_000, nudgeMinGapMs: 20 } },
      async ({ t, world }) => {
        // The loop's first check found no registrar yet: its next is an idle interval away.
        for (let i = 0; i < 25; i++) world.add('cedar', { regular: i });
        const first = await t.sim.runApprovalPass();
        assert.equal(first.approved, 20);
        assert.equal(first.codesIssued, 20);
        assert.equal(first.countiesChecked, 3);
        // The next pass is due at the active interval, long before the idle one.
        await waitFor(() => t.sim.status().autoApprove.totals.passes >= 2, 3_000);
        const second = t.sim.status().autoApprove.lastPass;
        assert.equal(second?.approved, 5);
        assert.equal(world.count(approveCalls), 25);
        assert.equal(t.sim.status().codesWaiting, 25);
      },
    );
  });

  for (const mode of ['unreachable', 'approve_503', 'queue_429', 'queue_403'] as const) {
    it(`a failing county (${mode}) is skipped, backs off on the clock and recovers`, async () => {
      await withRig({}, async (rig) => {
        const { t, world, clock } = rig;
        const pineApp = world.add('pine', { regular: 5 });
        world.add('cedar', { regular: 5 });
        world.fail.set('pine', mode);
        const retryAfter = mode === 'queue_429' ? 7_000 : 0;

        const p1 = await t.sim.runApprovalPass();
        assert.equal(p1.countiesChecked, 2);
        assert.equal(p1.countiesSkipped, 1);
        assert.equal(p1.approved, 1, 'cedar is still processed');
        assert.ok(p1.problem !== null);
        assert.equal(p1.problem.code, mode === 'unreachable' ? 'tier_unreachable' : 'tier_error');
        assert.ok(p1.problem.message.includes('pine'), p1.problem.message);
        if (mode === 'approve_503') {
          assert.ok(p1.problem.message.includes('503 state_unavailable'), p1.problem.message);
        }
        if (mode === 'queue_429') assert.ok(p1.problem.message.includes('429'));
        // Review F2: an unexpected 4xx on the queue is this county's failure, not the pass's.
        if (mode === 'queue_403') assert.ok(p1.problem.message.includes('403'), p1.problem.message);
        assert.equal(t.sim.status().autoApprove.lastPass?.problem?.code, p1.problem.code);

        // Backing off: no call to pine at all.
        const pineCalls = (): number => world.count(/\/registrar\//, 'pine');
        let before = pineCalls();
        const p2 = await t.sim.runApprovalPass();
        assert.equal(pineCalls(), before);
        assert.equal(p2.countiesSkipped, 1);
        assert.equal(p2.problem, null);
        if (retryAfter > 0) {
          clock.advance(SIM_AUTO_APPROVE.countyBackoffBaseMs);
          await t.sim.runApprovalPass();
          assert.equal(pineCalls(), before, 'retry-after is longer than the backoff');
        }
        clock.advance(Math.max(SIM_AUTO_APPROVE.countyBackoffBaseMs, retryAfter));

        // Retried, still failing: the second failure of the streak logs nothing new.
        await t.sim.runApprovalPass();
        assert.ok(pineCalls() > before);
        before = pineCalls();
        await t.sim.runApprovalPass();
        assert.equal(pineCalls(), before, 'the backoff doubled');
        clock.advance(Math.max(2 * SIM_AUTO_APPROVE.countyBackoffBaseMs, retryAfter));

        // Healed: approved, and "available again" once.
        world.fail.set('pine', 'none');
        const p5 = await t.sim.runApprovalPass();
        assert.equal(p5.countiesChecked, 3);
        assert.equal(p5.problem, null);
        assert.equal(pineApp.app.status, 'registered');
        const warns = t.logs.filter((l) => l.startsWith('warn auto-approve county unavailable'));
        assert.equal(warns.length, 1, warns.join('\n'));
        assert.ok(warns[0]?.includes('"county":"pine"'));
        const again = t.logs.filter((l) =>
          l.startsWith('info auto-approve county available again'),
        );
        assert.equal(again.length, 1);
        await t.sim.runApprovalPass();
        assert.equal(
          t.logs.filter((l) => l.startsWith('info auto-approve county available again')).length,
          1,
        );
        assertClean(rig);
      });
    });
  }

  it('a refused re-login during an approval is the county failing, not the application', async () => {
    await withRig({}, async (rig) => {
      const { t, world, clock } = rig;
      const pineApp = world.add('pine', { regular: 5 });
      world.fail.set('pine', 'approve_401'); // the session expired between the queue and the POST
      world.loginRefused.add('pine');
      const p1 = await t.sim.runApprovalPass();
      assert.equal(p1.countiesSkipped, 1);
      assert.equal(p1.countiesChecked, 2);
      assert.ok(p1.problem?.message.includes('400'), p1.problem?.message);
      assert.equal(
        t.logs.some((l) => l.startsWith('warn approve refused')),
        false,
        'not reported as a per-application refusal',
      );
      // Healed: the county is retried after its backoff, and the application is approved at once
      // (no per-application backoff was set).
      world.fail.set('pine', 'none');
      world.loginRefused.delete('pine');
      clock.advance(SIM_AUTO_APPROVE.countyBackoffBaseMs);
      const p2 = await t.sim.runApprovalPass();
      assert.equal(p2.approved, 1);
      assert.equal(pineApp.app.status, 'registered');
      assertClean(rig);
    });
  });

  it('a code request starts the next pass early and gets exactly one code', async () => {
    await withRig(
      { autoApprove: { activeIntervalMs: 60_000, idleIntervalMs: 60_000, nudgeMinGapMs: 20 } },
      async (rig) => {
        const { t, world } = rig;
        world.approveResult = 'approved'; // the state answers later: no code with the approval
        const mine = world.add('pine', { regular: 5 });
        const first = await t.sim.runApprovalPass();
        assert.equal(first.approved, 1);
        assert.equal(first.codesIssued, 0);
        assert.equal(world.count(codeCalls), 0);
        const passes = (): number => t.sim.status().autoApprove.totals.passes;
        let base = passes();

        // Still waiting for the state: no request, no early pass.
        const early = await rig.myCode(mine);
        assert.equal(early.status, 'approved');
        assert.equal(early.enrollmentCode, null);
        await sleep(100);
        assert.equal(passes(), base);

        // Registered: the applicant's ask records a request and nudges a pass.
        mine.app.status = 'registered';
        const asked = await rig.myCode(mine);
        assert.equal(asked.status, 'registered');
        assert.equal(asked.enrollmentCode, null);
        await waitFor(() => passes() >= base + 1, 3_000);
        assert.equal(world.count(codeCalls), 1);
        assert.equal(t.sim.status().autoApprove.lastPass?.codesIssued, 1);
        const got = await rig.myCode(mine);
        assert.equal(got.enrollmentCode?.code, world.codes[0]);
        await t.sim.runApprovalPass();
        assert.equal(world.count(codeCalls), 1, 'no second code');
        assert.ok(t.logs.some((l) => l.startsWith('info enrollment code requested')));

        // A human registrar's unexpired code is never replaced.
        const human = world.add('pine', { regular: 7 });
        human.app.status = 'registered';
        human.app.enrollment.activeCodeExpiresAt = new Date(
          NOW.getTime() + CODE_TTL_MS,
        ).toISOString();
        base = passes();
        assert.equal((await rig.myCode(human)).enrollmentCode, null);
        await waitFor(() => passes() >= base + 1, 3_000);
        assert.equal(world.count(codeCalls), 1);
        assert.equal((await rig.myCode(human)).enrollmentCode, null);
        assertClean(rig);
      },
    );
  });

  it('a held code is dropped once the county shows a passkey, another code or none', async () => {
    await withRig({}, async (rig) => {
      const { t, world } = rig;
      const a = world.add('harbor', { regular: 1 });
      const b = world.add('harbor', { regular: 2 });
      const c = world.add('harbor', { regular: 3 });
      await t.sim.runApprovalPass();
      assert.equal(t.sim.status().codesWaiting, 3);
      // Unchanged: still held after another pass.
      await t.sim.runApprovalPass();
      assert.equal(t.sim.status().codesWaiting, 3);
      a.app.enrollment.activePasskeys = 1;
      b.app.enrollment.activeCodeExpiresAt = new Date(NOW.getTime() + 60_000).toISOString();
      c.app.enrollment.activeCodeExpiresAt = null;
      await t.sim.runApprovalPass();
      assert.equal(t.sim.status().codesWaiting, 0);
      assert.equal((await rig.myCode(a)).enrollmentCode, null);
      assertClean(rig);
    });
  });

  it("public mode: the approver's own calls carry no cf-connecting-ip", async () => {
    await withRig({ mode: 'public' }, async (rig) => {
      const { t, world } = rig;
      world.approveResult = 'approved';
      const mine = world.add('pine', { regular: 5 });
      await t.sim.runApprovalPass();
      mine.app.status = 'registered';
      assert.equal((await rig.myCode(mine)).enrollmentCode, null);
      await t.sim.runApprovalPass();
      assert.equal(world.count(codeCalls), 1);
      assert.equal((await rig.myCode(mine)).enrollmentCode?.code, world.codes[0]);
      const approver = world.calls.filter((c) => tierCalls.test(c.line));
      assert.ok(approver.length > 5);
      assert.ok(approver.every((c) => c.clientIp === null));
      // Only the visitor's own status checks carry their address.
      const checks = world.calls.filter((c) => c.line.endsWith('/status'));
      assert.ok(checks.length >= 2);
      assert.ok(checks.every((c) => c.clientIp === clientIp(1)));
    });
  });

  it('never delays a job start: POST /sim/register answers 202 while a pass waits', async () => {
    await withRig({}, async ({ t, world }) => {
      world.add('pine', { regular: 5 });
      let open: () => void = () => undefined;
      world.queueGate.set(
        'pine',
        new Promise<void>((r) => {
          open = r;
        }),
      );
      const pass = t.sim.runApprovalPass();
      await waitFor(() => (world.queueInFlight.get('pine') ?? 0) === 1, 3_000);
      const started = Date.now();
      const res = await simRequest(t, { method: 'POST', path: '/sim/register', body: {} });
      assert.equal(res.statusCode, 202, res.body);
      assert.ok(Date.now() - started < 1_000);
      world.queueGate.delete('pine');
      open();
      const done = await pass;
      assert.equal(done.approved, 1);
      await t.sim.idle();
    });
  });

  it('close() aborts a waiting pass, makes no further call and refuses new passes', async () => {
    await withRig({ autoApprove: FAST }, async ({ t, world }) => {
      world.add('pine', { regular: 5 });
      world.queueGate.set('pine', new Promise<void>(() => undefined)); // never opens
      await waitFor(() => (world.queueInFlight.get('pine') ?? 0) === 1, 3_000);
      const started = Date.now();
      await t.sim.close();
      assert.ok(Date.now() - started < SIM_AUTO_APPROVE.callTimeoutMs);
      const calls = world.calls.length;
      await sleep(500);
      assert.equal(world.calls.length, calls);
      await assert.rejects(t.sim.runApprovalPass(), Error);
      assert.equal(
        t.logs.some((l) => l.includes('auto-approve county unavailable')),
        false,
        'a shutdown is not a county failure',
      );
    });
  });

  it('two concurrent passes never overlap', async () => {
    await withRig({}, async ({ t, world }) => {
      world.queueDelayMs = 40;
      world.add('pine', { regular: 5 });
      const [a, b] = await Promise.all([t.sim.runApprovalPass(), t.sim.runApprovalPass()]);
      assert.equal(a.approved + b.approved, 1);
      for (const county of ['pine', 'cedar', 'harbor']) {
        assert.equal(world.queueMaxInFlight.get(county), 1, county);
      }
      assert.equal(t.sim.status().autoApprove.totals.passes, 2);
    });
  });
});

describe('ActorSession (shared by a job and the simulated registrar)', () => {
  it('two concurrent calls that both get 401 cause exactly one re-login', async () => {
    const cfg = fixtureConfig();
    const web = cfg.web.dev;
    let logins = 0;
    let valid = '';
    const json = (status: number, value: unknown): Response =>
      new Response(JSON.stringify(value), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    const fetchStub: typeof fetch = async (input, init) => {
      const path = new URL(String(input)).pathname.replace(/^\/pine/, '');
      const body =
        init?.body !== undefined ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (path === '/passkeys/register/options') {
        return json(200, {
          challengeId: randomUUID(),
          role: 'registrar',
          via: 'bootstrap_code',
          options: {
            challenge: b64(1),
            rp: { name: 'VotingSystem', id: web.rpId },
            user: { id: 'dXNlcg', name: 'pine-registrar', displayName: 'pine' },
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
          },
        });
      }
      if (path === '/passkeys/register/verify') {
        const response = body.response as { id: string };
        return json(200, {
          credentialId: response.id,
          role: 'registrar',
          via: 'bootstrap_code',
          boardSeq: 1,
        });
      }
      if (path === '/login/options') {
        logins += 1;
        return json(200, {
          challengeId: randomUUID(),
          options: { challenge: b64(2), rpId: web.rpId },
        });
      }
      if (path === '/login/verify') {
        valid = b64(200 + logins);
        await sleep(20); // concurrent callers have time to pile up
        return json(200, {
          token: valid,
          session: {
            role: 'registrar',
            countyId: 'pine',
            label: 'pine-registrar',
            createdAt: NOW.toISOString(),
            expiresAt: NOW.toISOString(),
            idleExpiresAt: NOW.toISOString(),
          },
        });
      }
      if (path === '/registrar/queue') {
        const auth = new Headers(init?.headers).get('authorization');
        if (auth !== `Bearer ${valid}`) return json(401, { error: 'unauthenticated' });
        return json(200, { countyId: 'pine', submitted: [], recent: [] });
      }
      return json(404, { error: 'not_found' });
    };
    const client = createTierClient({
      baseUrl: (id) => `http://stub.invalid/${id}`,
      timeoutMs: 2_000,
      origin: web.origin,
      fetch: fetchStub,
    });
    const signal = new AbortController().signal;
    const va = newAuthenticator(web);
    await enrollWithCode(client, 'pine', va, 'AAAA-BBBB-CCCC', signal);
    const session = new ActorSession(client, 'pine', va, { role: 'registrar', countyId: 'pine' });
    await session.login(signal);
    assert.equal(logins, 1);

    // Concurrent logins share one ceremony.
    session.forget();
    await Promise.all([session.login(signal), session.login(signal)]);
    assert.equal(logins, 2);

    // The session expires at the tier: both calls get 401, one re-login serves both.
    valid = 'expired';
    const request = {
      method: 'GET' as const,
      path: '/registrar/queue',
      schema: RegistrarQueueSchema,
    };
    const [a, b] = await Promise.all([
      session.call(request, signal),
      session.call(request, signal),
    ]);
    assert.equal(a.countyId, 'pine');
    assert.equal(b.countyId, 'pine');
    assert.equal(logins, 3);
  });

  it("a caller that joins another caller's login stops waiting when its own signal aborts", async () => {
    // Review F3: the approver joins a re-login a job started; closing the approver must not wait
    // out the job's login against a hung tier.
    const cfg = fixtureConfig();
    const web = cfg.web.dev;
    const hung: { signal: AbortSignal | null } = { signal: null };
    const fetchStub: typeof fetch = async (input, init) => {
      const path = new URL(String(input)).pathname.replace(/^\/pine/, '');
      if (path === '/login/options') {
        // Hangs until the request is aborted (the job's signal or the client's timeout).
        hung.signal = init?.signal ?? null;
        await new Promise<never>((_, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        });
      }
      return new Response(JSON.stringify({ error: 'not_found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    };
    const client = createTierClient({
      baseUrl: (id) => `http://stub.invalid/${id}`,
      timeoutMs: 30_000,
      origin: web.origin,
      fetch: fetchStub,
    });
    const session = new ActorSession(client, 'pine', newAuthenticator(web), {
      role: 'registrar',
      countyId: 'pine',
    });
    const job = new AbortController();
    const approver = new AbortController();
    const jobLogin = session.login(job.signal);
    jobLogin.catch(() => undefined);
    await waitFor(() => hung.signal !== null, 3_000);
    const joined = session.login(approver.signal);
    let settled = false;
    joined.then(
      () => (settled = true),
      () => (settled = true),
    );
    approver.abort();
    const started = Date.now();
    await assert.rejects(joined, (e: Error) => e.name === 'InterruptedError');
    assert.ok(Date.now() - started < 500, 'the joiner stopped at once');
    assert.equal(settled, true);
    // The job's own login is still running, and its own abort ends it.
    assert.equal(hung.signal?.aborted, false);
    job.abort();
    await assert.rejects(jobLogin, (e: Error) => e.name === 'InterruptedError');
    // An already-aborted caller never starts a login.
    await assert.rejects(
      session.login(approver.signal),
      (e: Error) => e.name === 'InterruptedError',
    );
  });
});
