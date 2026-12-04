// POST /sim/my-code (hosting spec 4.3) against stub counties: the automatic simulated registrar's
// pass (site restructure B3) holds the code of a person's own application in memory; GET
// /sim/status shows only how many codes wait; the code is
// released only to a request whose status token the county itself confirms (one try, 5 s), and
// only while the application is registered and the code unexpired. Wrong tokens, unknown ids,
// another county and mismatching answers all look the same (404); a county that cannot answer is
// 503. Neither the status token nor the code ever reaches a log line. The same flow in public mode
// also shows that the simulator's own passkeys and Origin use the production web identity, and that
// the county is asked on the visitor's behalf (review F4). After a restart, a code the simulated
// registrar issued but lost is replaced when its applicant asks, never a human registrar's (F7).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { layoutOfCounty, regularIdentity } from '@vs/identities';
import {
  ErrorBodySchema,
  IDENTITY_FIELDS,
  SIM_AUTO_APPROVE,
  SimMyCodeResponseSchema,
  SimStatusSchema,
  type IdentityInput,
  type JurisdictionsConfig,
  type RegistrarApplication,
  type SimMode,
} from '@vs/shared';
import { SimStateFileSchema } from '../src/index.js';
import { MY_CODE_TIMEOUT_MS } from '../src/mycode.js';
import {
  clientIp,
  fixtureConfig,
  PROD_ORIGIN,
  publicRequest,
  simRequest,
  startTestSim,
  tempRoot,
  testClock,
  WEB_ORIGIN,
  type TempRoot,
  type TestSim,
} from './helpers.js';

const NOW = new Date('2026-12-02T10:00:00.000Z');
const CODE = 'K7M2-QX9P-4RTV';
const NEW_CODE = 'H3N8-ZW5C-6YJD';
const CODE_TTL_MS = 3_600_000;
/** 32 bytes of `n`, base64url (a well-formed token, challenge or session). */
const b64 = (n: number): string => Buffer.alloc(32, n).toString('base64url');
const TOKEN = b64(11);
const OTHER_TOKEN = b64(12);

const plain = (i: IdentityInput): IdentityInput => {
  const out: Record<string, string> = {};
  for (const k of IDENTITY_FIELDS) out[k] = i[k];
  return out as unknown as IdentityInput;
};

interface StubCounty {
  /** Every request: `<tier> <METHOD> <path>`, its Origin and its cf-connecting-ip. */
  calls: { line: string; origin: string | null; clientIp: string | null }[];
  application: RegistrarApplication;
  /** What GET /applications/:id/status answers instead of the truth. */
  statusMode: 'ok' | 'down' | 'unreachable' | 'other_id' | 'busy' | 'garbage';
  /** The status the county reports for the application. */
  reportedStatus: RegistrarApplication['status'];
  codesIssued: number;
}

/** Three stub counties (and federal, for the simulator's own admin); pine holds one submitted
 *  application from a person (not simulated). */
function stubCounties(cfg: JurisdictionsConfig, rpId: string, clock: { now: () => Date }) {
  const layout = layoutOfCounty(cfg, 'pine');
  const at = (): string => clock.now().toISOString();
  const world: StubCounty = {
    calls: [],
    application: {
      applicationId: randomUUID(),
      countyId: 'pine',
      status: 'submitted',
      reason: null,
      identity: plain(regularIdentity(layout, 'pine', 5)),
      statewideId: null,
      // Old enough for the unchecked fallback (the deployed site never checks in; Phase 5a).
      submittedAt: new Date(
        clock.now().getTime() - SIM_AUTO_APPROVE.uncheckedApproveAfterMs,
      ).toISOString(),
      updatedAt: at(),
      decidedAt: null,
      enrollment: { principalCreated: false, activePasskeys: 0, activeCodeExpiresAt: null },
    },
    statusMode: 'ok',
    reportedStatus: 'registered',
    codesIssued: 0,
  };
  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const issue = (): { code: string; expiresAt: string; purpose: 'initial' } => {
    world.codesIssued += 1;
    const expiresAt = new Date(clock.now().getTime() + CODE_TTL_MS).toISOString();
    world.application.enrollment.activeCodeExpiresAt = expiresAt;
    return { code: world.codesIssued === 1 ? CODE : NEW_CODE, expiresAt, purpose: 'initial' };
  };

  const fetchStub: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const [, tierId = '', ...rest] = url.pathname.split('/');
    const path = `/${rest.join('/')}`;
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    world.calls.push({
      line: `${tierId} ${method} ${path}`,
      origin: headers.get('origin'),
      clientIp: headers.get('cf-connecting-ip'),
    });
    const body =
      init?.body !== undefined ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const role = tierId === cfg.federal.id ? 'admin' : 'registrar';

    // ---- the simulator's passkeys and sessions (accepted without checks: a stub) ----
    if (path === '/passkeys/register/options') {
      return json(200, {
        challengeId: randomUUID(),
        role,
        via: 'bootstrap_code',
        options: {
          challenge: b64(1),
          rp: { name: 'VotingSystem', id: rpId },
          user: { id: 'dXNlcg', name: `${tierId}-${role}`, displayName: tierId },
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        },
      });
    }
    if (path === '/passkeys/register/verify') {
      const response = body.response as { id: string };
      return json(200, {
        credentialId: response.id,
        role,
        via: 'bootstrap_code',
        boardSeq: 1,
      });
    }
    if (path === '/login/options') {
      return json(200, { challengeId: randomUUID(), options: { challenge: b64(2), rpId } });
    }
    if (path === '/login/verify') {
      return json(200, {
        token: b64(3),
        session: {
          role,
          countyId: tierId,
          label: `${tierId}-${role}`,
          createdAt: at(),
          expiresAt: at(),
          idleExpiresAt: at(),
        },
      });
    }

    // ---- the registrar's queue and actions ----
    const app = world.application;
    if (method === 'GET' && path === '/registrar/queue') {
      const mine = tierId === 'pine' ? [app] : [];
      return json(200, {
        countyId: tierId,
        submitted: mine.filter((a) => a.status === 'submitted'),
        recent: mine.filter((a) => a.status !== 'submitted'),
      });
    }
    if (method === 'POST' && path === `/registrar/applications/${app.applicationId}/approve`) {
      app.status = 'registered';
      app.decidedAt = at();
      return json(200, { application: app, enrollmentCode: issue(), stateContacted: true });
    }
    if (
      method === 'POST' &&
      path === `/registrar/applications/${app.applicationId}/enrollment-code`
    ) {
      return json(200, { application: app, enrollmentCode: issue(), stateContacted: false });
    }

    // ---- the public status check ----
    const m = /^\/applications\/([^/]+)\/status$/.exec(path);
    if (method === 'GET' && m !== null) {
      if (world.statusMode === 'unreachable') throw new TypeError('fetch failed');
      if (world.statusMode === 'down') return json(500, { error: 'internal' });
      if (world.statusMode === 'busy') {
        return new Response(JSON.stringify({ error: 'rate_limited' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '7' },
        });
      }
      if (world.statusMode === 'garbage') return json(200, { hello: 'world' });
      const auth = headers.get('authorization');
      if (auth === null) return json(401, { error: 'unauthenticated' });
      if (tierId !== 'pine' || m[1] !== app.applicationId || auth !== `Bearer ${TOKEN}`) {
        return json(404, { error: 'not_found' });
      }
      return json(200, {
        applicationId: world.statusMode === 'other_id' ? randomUUID() : app.applicationId,
        countyId: 'pine',
        status: world.reportedStatus,
        reason: null,
        submittedAt: app.submittedAt,
        updatedAt: at(),
      });
    }
    return json(404, { error: 'not_found' });
  };
  return { world, fetch: fetchStub };
}

async function withWorld(
  mode: SimMode,
  fn: (
    t: TestSim,
    world: StubCounty,
    clock: ReturnType<typeof testClock>,
    ask: (body: Record<string, unknown>) => ReturnType<typeof simRequest>,
  ) => Promise<void>,
): Promise<void> {
  const cfg = fixtureConfig();
  const web = mode === 'public' ? cfg.web.production : cfg.web.dev;
  const clock = testClock(NOW);
  const stub = stubCounties(cfg, web.rpId, clock);
  const t = await startStubSim(mode, stub.fetch, clock);
  const ask = (body: Record<string, unknown>) =>
    mode === 'public'
      ? publicRequest(t, { method: 'POST', path: '/sim/my-code', body })
      : simRequest(t, { method: 'POST', path: '/sim/my-code', body });
  try {
    await fn(t, stub.world, clock, ask);
  } finally {
    await t.close();
  }
}

function startStubSim(
  mode: SimMode,
  stubFetch: typeof fetch,
  clock: ReturnType<typeof testClock>,
  dirs?: TempRoot,
): Promise<TestSim> {
  return startTestSim(
    {
      mode,
      fetch: stubFetch,
      tierBaseUrl: (id) => `http://stub.invalid/${id}`,
      bootstrap: {
        admin: async () => 'AAAA-BBBB-CCCC',
        registrar: async () => 'AAAA-BBBB-CCCC',
      },
      now: clock.now,
    },
    dirs,
  );
}

/** Setup (once: the simulator's own accounts), then one pass of the simulated registrar. */
async function approvalPass(t: TestSim): Promise<void> {
  if (!t.sim.status().ready) {
    const setup = await t.sim.setup();
    assert.equal(setup.state, 'succeeded', JSON.stringify(setup.error));
  }
  const pass = await t.sim.runApprovalPass();
  assert.equal(pass.problem, null, JSON.stringify(pass.problem));
}

const errorOf = (res: { json(): unknown }): string => ErrorBodySchema.parse(res.json()).error;

describe('POST /sim/my-code (stub counties)', () => {
  it('releases the held code to the right status token only, never in the status or a log', async () => {
    await withWorld('local', async (t, world, _clock, ask) => {
      const id = world.application.applicationId;
      // Nothing is held yet: a confirmed request gets null.
      world.reportedStatus = 'submitted';
      const early = SimMyCodeResponseSchema.parse(
        (await ask({ countyId: 'pine', applicationId: id, statusToken: TOKEN })).json(),
      );
      assert.deepEqual(early.enrollmentCode, null);
      assert.equal(early.status, 'submitted');

      world.reportedStatus = 'registered';
      await approvalPass(t);
      assert.equal(world.codesIssued, 1);

      // The status shows the count only.
      const statusRes = await simRequest(t, { path: '/sim/status/v4' });
      assert.equal(statusRes.body.includes(CODE), false);
      assert.equal(SimStatusSchema.parse(statusRes.json()).codesWaiting, 1);

      // The right token: the code (twice: it stays held until it expires).
      for (let i = 0; i < 2; i++) {
        const res = await ask({ countyId: 'pine', applicationId: id, statusToken: TOKEN });
        assert.equal(res.statusCode, 200, res.body);
        assert.equal(res.headers['cache-control'], 'no-store');
        const answer = SimMyCodeResponseSchema.parse(res.json());
        assert.deepEqual(answer, {
          format: 'vs-sim-my-code/v1',
          countyId: 'pine',
          applicationId: id,
          status: 'registered',
          enrollmentCode: {
            code: CODE,
            expiresAt: new Date(NOW.getTime() + CODE_TTL_MS).toISOString(),
          },
        });
      }
      // An upper-case id is the same application.
      const upper = await ask({
        countyId: 'pine',
        applicationId: id.toUpperCase(),
        statusToken: TOKEN,
      });
      assert.equal(SimMyCodeResponseSchema.parse(upper.json()).enrollmentCode?.code, CODE);

      // The county was asked with the token, once per request, one try each.
      const checks = world.calls.filter((c) => c.line === `pine GET /applications/${id}/status`);
      assert.equal(checks.length, 4);

      // A wrong token, an unknown id and another county look the same: 404, no code.
      for (const body of [
        { countyId: 'pine', applicationId: id, statusToken: OTHER_TOKEN },
        { countyId: 'pine', applicationId: randomUUID(), statusToken: TOKEN },
        { countyId: 'cedar', applicationId: id, statusToken: TOKEN },
      ]) {
        const res = await ask(body);
        assert.equal(res.statusCode, 404, JSON.stringify(body));
        assert.equal(errorOf(res), 'not_found');
        assert.equal(res.body.includes(CODE), false);
      }

      // The log has the release, never the token, the code or the application id.
      const text = t.logs.join('\n');
      assert.ok(t.logs.some((l) => l.includes('enrollment code released')));
      for (const secret of [TOKEN, OTHER_TOKEN, CODE, id]) {
        assert.equal(text.includes(secret), false, 'a secret is in the log');
      }
    });
  });

  it('no code unless the county says registered; none after expiry; a new code replaces it', async () => {
    await withWorld('local', async (t, world, clock, ask) => {
      const id = world.application.applicationId;
      await approvalPass(t);
      const body = { countyId: 'pine', applicationId: id, statusToken: TOKEN };

      // Held, but the county reports another status: null.
      world.reportedStatus = 'pending_review';
      const notRegistered = SimMyCodeResponseSchema.parse((await ask(body)).json());
      assert.equal(notRegistered.status, 'pending_review');
      assert.equal(notRegistered.enrollmentCode, null);
      world.reportedStatus = 'registered';
      assert.equal(
        SimMyCodeResponseSchema.parse((await ask(body)).json()).enrollmentCode?.code,
        CODE,
      );

      // Expired: null, and the status no longer counts it. That ask is a code request ...
      clock.advance(CODE_TTL_MS);
      assert.equal(SimMyCodeResponseSchema.parse((await ask(body)).json()).enrollmentCode, null);
      assert.equal(t.sim.status().codesWaiting, 0);

      // ... so the next pass issues a fresh code for the registered applicant.
      await approvalPass(t);
      assert.equal(world.codesIssued, 2);
      assert.equal(
        SimMyCodeResponseSchema.parse((await ask(body)).json()).enrollmentCode?.code,
        NEW_CODE,
      );
    });
  });

  it('a county that answers for another application is 404; one that cannot answer is 503', async () => {
    await withWorld('local', async (t, world, _clock, ask) => {
      const id = world.application.applicationId;
      await approvalPass(t);
      const body = { countyId: 'pine', applicationId: id, statusToken: TOKEN };
      world.statusMode = 'other_id';
      const other = await ask(body);
      assert.equal(other.statusCode, 404);
      assert.equal(errorOf(other), 'not_found');
      for (const mode of ['down', 'unreachable', 'busy', 'garbage'] as const) {
        world.statusMode = mode;
        const before = world.calls.length;
        const res = await ask(body);
        assert.equal(res.statusCode, 503, mode);
        assert.equal(errorOf(res), 'tier_unavailable', mode);
        assert.equal(res.body.includes(CODE), false, mode);
        // One try only, even for 429 and network errors (no job retry backoff).
        assert.equal(world.calls.length - before, 1, mode);
      }
      assert.equal(MY_CODE_TIMEOUT_MS, 5_000);
      assert.equal(t.logs.join('\n').includes(TOKEN), false);
    });
  });

  it('public mode: the same flow through the public gate, with the production web identity', async () => {
    await withWorld('public', async (t, world, _clock, ask) => {
      const id = world.application.applicationId;
      await approvalPass(t);
      const res = await ask({ countyId: 'pine', applicationId: id, statusToken: TOKEN });
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(res.headers['access-control-allow-origin'], PROD_ORIGIN);
      assert.equal(SimMyCodeResponseSchema.parse(res.json()).enrollmentCode?.code, CODE);
      const wrong = await ask({ countyId: 'pine', applicationId: id, statusToken: OTHER_TOKEN });
      assert.equal(wrong.statusCode, 404);

      // Every tier call carried the production origin, and the registrars' passkeys are bound to
      // the production RP ID.
      assert.ok(world.calls.length > 10);
      assert.deepEqual([...new Set(world.calls.map((c) => c.origin))], [PROD_ORIGIN]);
      const state = SimStateFileSchema.parse(
        JSON.parse(await readFile(join(t.dirs.dataDir, 'state.json'), 'utf8')),
      );
      const rpIds = Object.values(state.registrars).flatMap((a) =>
        a.credentials.map((c) => c.rpId),
      );
      assert.equal(rpIds.length, 3);
      assert.deepEqual([...new Set(rpIds)], ['votingsystem-61a.pages.dev']);
      assert.equal(t.logs.join('\n').includes(CODE), false);
    });
  });

  it('local mode keeps the dev web identity', async () => {
    await withWorld('local', async (t, world) => {
      await approvalPass(t);
      assert.deepEqual([...new Set(world.calls.map((c) => c.origin))], [WEB_ORIGIN]);
      const state = SimStateFileSchema.parse(
        JSON.parse(await readFile(join(t.dirs.dataDir, 'state.json'), 'utf8')),
      );
      const rpIds = Object.values(state.registrars).flatMap((a) =>
        a.credentials.map((c) => c.rpId),
      );
      assert.deepEqual([...new Set(rpIds)], ['localhost']);
    });
  });

  it("public mode: the county is asked as the visitor, so its 429 is the visitor's own (F4)", async () => {
    await withWorld('public', async (t, world, _clock, ask) => {
      const id = world.application.applicationId;
      await approvalPass(t);
      const statusPath = `pine GET /applications/${id}/status`;
      // The job's own calls are local (no header) ...
      assert.ok(world.calls.filter((c) => c.line !== statusPath).every((c) => c.clientIp === null));
      // ... while my-code passes on the requesting visitor's own address.
      const res = await ask({ countyId: 'pine', applicationId: id, statusToken: TOKEN });
      assert.equal(res.statusCode, 200, res.body);
      const check = world.calls.filter((c) => c.line === statusPath).at(-1);
      assert.equal(check?.clientIp, clientIp(1));
      // The county refusing that visitor: 429 with its retry-after, not 503.
      world.statusMode = 'busy';
      const busy = await ask({ countyId: 'pine', applicationId: id, statusToken: TOKEN });
      assert.equal(busy.statusCode, 429, busy.body);
      assert.equal(errorOf(busy), 'rate_limited');
      assert.equal(busy.headers['retry-after'], '7');
      assert.equal(busy.body.includes(CODE), false);
    });
  });

  it('after a restart, a lost code is replaced on request, never another one (F7)', async () => {
    const cfg = fixtureConfig();
    const clock = testClock(NOW);
    const stub = stubCounties(cfg, cfg.web.dev.rpId, clock);
    const world = stub.world;
    const dirs = await tempRoot();
    const id = world.application.applicationId;
    const body = { countyId: 'pine', applicationId: id, statusToken: TOKEN };
    const myCode = async (t: TestSim) => {
      const res = await simRequest(t, { method: 'POST', path: '/sim/my-code', body });
      assert.equal(res.statusCode, 200, res.body);
      return SimMyCodeResponseSchema.parse(res.json()).enrollmentCode;
    };
    try {
      const first = await startStubSim('local', stub.fetch, clock, dirs);
      await approvalPass(first);
      assert.equal(world.codesIssued, 1);
      assert.equal((await myCode(first))?.code, CODE);
      // Only ids and expiry are on disk, never the code.
      const issued = await readFile(join(dirs.dataDir, 'issued-codes.json'), 'utf8');
      assert.equal(issued.includes(CODE), false);
      assert.ok(issued.includes(id));
      await first.close();

      // A restart: the held code is gone, though the county still reports it active. The
      // applicant's ask is a code request; the next pass replaces the code it lost.
      clock.advance(60_000);
      const second = await startStubSim('local', stub.fetch, clock, dirs);
      assert.equal(await myCode(second), null);
      await approvalPass(second);
      assert.equal(world.codesIssued, 2, 'the lost code was replaced');
      assert.equal((await myCode(second))?.code, NEW_CODE);
      await second.close();

      // A human registrar issued the active code (its expiry is not one the simulator recorded):
      // after another restart, the applicant's request does not replace it.
      clock.advance(60_000);
      world.application.enrollment.activeCodeExpiresAt = new Date(
        clock.now().getTime() + CODE_TTL_MS,
      ).toISOString();
      const third = await startStubSim('local', stub.fetch, clock, dirs);
      assert.equal(await myCode(third), null);
      await approvalPass(third);
      assert.equal(world.codesIssued, 2, "a human registrar's code is never replaced");
      assert.equal(await myCode(third), null);
      await third.close();
    } finally {
      await dirs.remove();
    }
  });
});
