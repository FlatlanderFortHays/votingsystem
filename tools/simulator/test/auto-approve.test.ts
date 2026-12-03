// The automatic simulated registrar (site restructure spec B, C2) against stub counties (no
// PostgreSQL): off by default; waiting for setup without a single tier call; a pass approves only a
// person's own applications (never a simulated identity or a cached simulated voter) and holds the
// code of a registered-at-once approval for its applicant's own status token; per-pass budgets;
// county failures back off on the simulator's clock and never stop the other counties; code
// requests from POST /sim/my-code start the next pass early and never replace a human registrar's
// code; held codes the county no longer reports are dropped; the approver's calls are local (no
// cf-connecting-ip); it never blocks a job start; it stops cleanly; passes never overlap; and a
// registrar session shared by concurrent callers logs in once. No code, token, application id or
// identity value reaches a log line or the status.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { layoutOfCounty, regularIdentity, simulatedVoterIdentity } from '@vs/identities';
import {
  IDENTITY_FIELDS,
  RegistrarQueueSchema,
  SIM_AUTO_APPROVE,
  SimMyCodeResponseSchema,
  SimStatusSchema,
  type IdentityInput,
  type JurisdictionsConfig,
  type RegistrarApplication,
  type SimMode,
} from '@vs/shared';
import { ActorSession, enrollWithCode, newAuthenticator } from '../src/actors.js';
import { SimStore, type SimulatorOptions } from '../src/index.js';
import { createTierClient } from '../src/tiers.js';
import {
  clientIp,
  fixtureConfig,
  publicRequest,
  simRequest,
  startTestSim,
  tempRoot,
  testClock,
  waitFor,
  type TempRoot,
  type TestSim,
} from './helpers.js';

const NOW = new Date('2026-12-02T10:00:00.000Z');
const CODE_TTL_MS = 900_000;
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** 32 bytes of `n`, base64url (a well-formed token, challenge or session). */
const b64 = (n: number): string => Buffer.alloc(32, n % 256).toString('base64url');
/** A well-formed, distinct enrollment code per n. */
const codeFor = (n: number): string => {
  let tail = '';
  for (let i = 0, v = n; i < 4; i++, v = Math.floor(v / 32)) tail = CROCKFORD[v % 32] + tail;
  return `K7M2-QX9P-${tail}`;
};
const plain = (i: IdentityInput): IdentityInput => {
  const out: Record<string, string> = {};
  for (const k of IDENTITY_FIELDS) out[k] = i[k];
  return out as unknown as IdentityInput;
};

type FailMode = 'none' | 'unreachable' | 'approve_503' | 'approve_401' | 'queue_429' | 'queue_403';

interface StubApp {
  app: RegistrarApplication;
  token: string;
}

/** Stub counties (and a stub federal that only signs the simulator's admin in). */
class World {
  readonly cfg: JurisdictionsConfig;
  readonly rpId: string;
  readonly clock: ReturnType<typeof testClock>;
  /** Every request: `<tier> <METHOD> <path>` and its cf-connecting-ip. */
  readonly calls: { line: string; tier: string; clientIp: string | null }[] = [];
  readonly apps = new Map<string, StubApp>(); // by application id
  readonly codes: string[] = []; // every code the stub issued (secrets for the log scan)
  readonly fail = new Map<string, FailMode>();
  /** Counties whose /login/options refuses with 400 (a refused re-login). */
  readonly loginRefused = new Set<string>();
  /** 'registered': an approval registers at once (with a code); 'approved': the state is slow. */
  approveResult: 'registered' | 'approved' = 'registered';
  /** While set for a county, its queue answers wait for this promise (or the request's abort). */
  readonly queueGate = new Map<string, Promise<void>>();
  readonly queueInFlight = new Map<string, number>();
  readonly queueMaxInFlight = new Map<string, number>();
  queueDelayMs = 0;
  #token = 100;

  constructor(cfg: JurisdictionsConfig, rpId: string, clock: ReturnType<typeof testClock>) {
    this.cfg = cfg;
    this.rpId = rpId;
    this.clock = clock;
  }

  at(): string {
    return this.clock.now().toISOString();
  }

  /** A submitted application in `countyId`. `kind` picks the identity. */
  add(
    countyId: string,
    kind: { regular: number } | { simulated: number },
    id: string = randomUUID(),
  ): StubApp {
    const layout = layoutOfCounty(this.cfg, countyId);
    const identity =
      'regular' in kind
        ? regularIdentity(layout, countyId, kind.regular)
        : simulatedVoterIdentity(layout, countyId, kind.simulated);
    const entry: StubApp = {
      token: b64(this.#token++),
      app: {
        applicationId: id,
        countyId,
        status: 'submitted',
        reason: null,
        identity: plain(identity),
        statewideId: null,
        submittedAt: this.at(),
        updatedAt: this.at(),
        decidedAt: null,
        enrollment: { principalCreated: false, activePasskeys: 0, activeCodeExpiresAt: null },
      },
    };
    this.apps.set(id, entry);
    return entry;
  }

  issue(app: RegistrarApplication): { code: string; expiresAt: string; purpose: 'initial' } {
    const code = codeFor(this.codes.length + 1);
    this.codes.push(code);
    const expiresAt = new Date(this.clock.now().getTime() + CODE_TTL_MS).toISOString();
    app.enrollment.activeCodeExpiresAt = expiresAt;
    return { code, expiresAt, purpose: 'initial' };
  }

  count(re: RegExp, tier?: string): number {
    return this.calls.filter((c) => (tier === undefined || c.tier === tier) && re.test(c.line))
      .length;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const [, tierId = '', ...rest] = url.pathname.split('/');
    const path = `/${rest.join('/')}`;
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    this.calls.push({
      line: `${tierId} ${method} ${path}`,
      tier: tierId,
      clientIp: headers.get('cf-connecting-ip'),
    });
    const body =
      init?.body !== undefined ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const json = (status: number, value: unknown, extra: Record<string, string> = {}): Response =>
      new Response(JSON.stringify(value), {
        status,
        headers: { 'content-type': 'application/json', ...extra },
      });
    const role = tierId === this.cfg.federal.id ? 'admin' : 'registrar';

    // ---- the simulator's own passkeys and sessions (accepted without checks: a stub) ----
    if (path === '/passkeys/register/options') {
      return json(200, {
        challengeId: randomUUID(),
        role,
        via: 'bootstrap_code',
        options: {
          challenge: b64(1),
          rp: { name: 'VotingSystem', id: this.rpId },
          user: { id: 'dXNlcg', name: `${tierId}-${role}`, displayName: tierId },
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        },
      });
    }
    if (path === '/passkeys/register/verify') {
      const response = body.response as { id: string };
      return json(200, { credentialId: response.id, role, via: 'bootstrap_code', boardSeq: 1 });
    }
    if (path === '/login/options') {
      if (this.loginRefused.has(tierId)) return json(400, { error: 'challenge_invalid' });
      return json(200, {
        challengeId: randomUUID(),
        options: { challenge: b64(2), rpId: this.rpId },
      });
    }
    if (path === '/login/verify') {
      return json(200, {
        token: b64(3),
        session: {
          role,
          countyId: tierId,
          label: `${tierId}-${role}`,
          createdAt: this.at(),
          expiresAt: this.at(),
          idleExpiresAt: this.at(),
        },
      });
    }

    const mode = this.fail.get(tierId) ?? 'none';
    // ---- the registrar's queue and actions ----
    if (method === 'GET' && path === '/registrar/queue') {
      if (mode === 'unreachable') throw new TypeError('fetch failed');
      if (mode === 'queue_429') {
        return json(429, { error: 'rate_limited' }, { 'retry-after': '7' });
      }
      if (mode === 'queue_403') return json(403, { error: 'forbidden' });
      const inFlight = (this.queueInFlight.get(tierId) ?? 0) + 1;
      this.queueInFlight.set(tierId, inFlight);
      this.queueMaxInFlight.set(tierId, Math.max(inFlight, this.queueMaxInFlight.get(tierId) ?? 0));
      try {
        const gate = this.queueGate.get(tierId);
        const signal = init?.signal ?? undefined;
        if (gate !== undefined) {
          await new Promise<void>((resolve, reject) => {
            if (signal?.aborted === true) reject(new DOMException('aborted', 'AbortError'));
            signal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError')),
            );
            void gate.then(resolve);
          });
        }
        if (this.queueDelayMs > 0) await new Promise((r) => setTimeout(r, this.queueDelayMs));
      } finally {
        this.queueInFlight.set(tierId, (this.queueInFlight.get(tierId) ?? 1) - 1);
      }
      const mine = [...this.apps.values()].map((e) => e.app).filter((a) => a.countyId === tierId);
      return json(
        200,
        RegistrarQueueSchema.parse({
          countyId: tierId,
          submitted: mine.filter((a) => a.status === 'submitted').slice(0, 100),
          recent: mine.filter((a) => a.status !== 'submitted').slice(0, 50),
        }),
      );
    }
    const action = /^\/registrar\/applications\/([^/]+)\/(approve|enrollment-code)$/.exec(path);
    if (method === 'POST' && action !== null) {
      if (mode === 'unreachable') throw new TypeError('fetch failed');
      const entry = this.apps.get(action[1] ?? '');
      if (entry === undefined || entry.app.countyId !== tierId) {
        return json(404, { error: 'not_found' });
      }
      const app = entry.app;
      if (action[2] === 'approve') {
        if (mode === 'approve_503') return json(503, { error: 'state_unavailable' });
        if (mode === 'approve_401') return json(401, { error: 'unauthenticated' });
        if (app.status !== 'submitted') return json(409, { error: 'not_submitted' });
        app.status = this.approveResult;
        app.decidedAt = this.at();
        app.updatedAt = this.at();
        const code = app.status === 'registered' ? this.issue(app) : null;
        return json(200, { application: app, enrollmentCode: code, stateContacted: true });
      }
      if (app.status !== 'registered' || app.enrollment.activePasskeys > 0) {
        return json(409, { error: 'not_registered' });
      }
      return json(200, {
        application: app,
        enrollmentCode: this.issue(app),
        stateContacted: false,
      });
    }

    // ---- the public status check (POST /sim/my-code) ----
    const m = /^\/applications\/([^/]+)\/status$/.exec(path);
    if (method === 'GET' && m !== null) {
      const entry = this.apps.get(m[1] ?? '');
      if (
        entry === undefined ||
        entry.app.countyId !== tierId ||
        headers.get('authorization') !== `Bearer ${entry.token}`
      ) {
        return json(404, { error: 'not_found' });
      }
      return json(200, {
        applicationId: entry.app.applicationId,
        countyId: tierId,
        status: entry.app.status,
        reason: entry.app.reason,
        submittedAt: entry.app.submittedAt,
        updatedAt: this.at(),
      });
    }
    return json(404, { error: 'not_found' });
  };
}

interface Rig {
  t: TestSim;
  world: World;
  clock: ReturnType<typeof testClock>;
  bootstrapCalls: number;
  myCode(entry: StubApp, token?: string): Promise<ReturnType<typeof SimMyCodeResponseSchema.parse>>;
}

async function withRig(
  opts: {
    mode?: SimMode;
    autoApprove?: SimulatorOptions['autoApprove'];
    setup?: boolean;
    dirs?: TempRoot;
    before?: (world: World, dirs: TempRoot) => Promise<void>;
  },
  fn: (rig: Rig) => Promise<void>,
): Promise<void> {
  const mode = opts.mode ?? 'local';
  const cfg = fixtureConfig();
  const web = mode === 'public' ? cfg.web.production : cfg.web.dev;
  const clock = testClock(NOW);
  const world = new World(cfg, web.rpId, clock);
  const dirs = opts.dirs ?? (await tempRoot());
  await opts.before?.(world, dirs);
  const rig = { bootstrapCalls: 0 } as Rig;
  const t = await startTestSim(
    {
      mode,
      fetch: world.fetch,
      tierBaseUrl: (id) => `http://stub.invalid/${id}`,
      bootstrap: {
        admin: async () => {
          rig.bootstrapCalls += 1;
          return 'AAAA-BBBB-CCCC';
        },
        registrar: async () => {
          rig.bootstrapCalls += 1;
          return 'AAAA-BBBB-CCCC';
        },
      },
      now: clock.now,
      ...(opts.autoApprove !== undefined ? { autoApprove: opts.autoApprove } : {}),
    },
    dirs,
  );
  rig.t = t;
  rig.world = world;
  rig.clock = clock;
  rig.myCode = async (entry, token) => {
    const body = {
      countyId: entry.app.countyId,
      applicationId: entry.app.applicationId,
      statusToken: token ?? entry.token,
    };
    const res =
      mode === 'public'
        ? await publicRequest(t, { method: 'POST', path: '/sim/my-code', body })
        : await simRequest(t, { method: 'POST', path: '/sim/my-code', body });
    assert.equal(res.statusCode, 200, res.body);
    return SimMyCodeResponseSchema.parse(res.json());
  };
  try {
    if (opts.setup !== false) {
      const view = await t.sim.setup();
      assert.equal(view.state, 'succeeded', JSON.stringify(view.error));
    }
    await fn(rig);
  } finally {
    await t.close();
    if (opts.dirs === undefined) await dirs.remove();
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const approveCalls = /POST \/registrar\/applications\/[^/]+\/approve$/;
const codeCalls = /POST \/registrar\/applications\/[^/]+\/enrollment-code$/;
const tierCalls = /(\/registrar\/|\/login\/|\/passkeys\/)/;

/** No code, token, application id or identity value in any log line or in the status. */
function assertClean(rig: Rig): void {
  const forbidden: string[] = [...rig.world.codes];
  for (const { app, token } of rig.world.apps.values()) {
    forbidden.push(
      token,
      app.applicationId,
      app.identity.licenceNumber,
      app.identity.addressLine1,
      app.identity.dateOfBirth,
      `${app.identity.givenName} ${app.identity.familyName}`,
    );
  }
  const logs = rig.t.logs.join('\n');
  const status = JSON.stringify(rig.t.sim.status());
  for (const value of forbidden) {
    assert.equal(logs.includes(value), false, 'a secret or identity value is in the log');
    assert.equal(status.includes(value), false, 'a secret or identity value is in the status');
  }
}

const FAST = { activeIntervalMs: 60, idleIntervalMs: 100, nudgeMinGapMs: 20 };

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
        assert.equal(world.calls.length, 0);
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
              applicationId: cached,
              statusToken: b64(77),
              status: 'submitted',
              reason: null,
              credential: null,
              updatedAt: NOW.toISOString(),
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
