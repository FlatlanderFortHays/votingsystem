// The stub world of the automatic simulated registrar's tests (site restructure spec C2) and of the
// Phase 5a check-in and recovery tests: stub counties with a registrar queue, approve,
// enrollment-code, reject and recover-account, the public status check, and a stub federal that
// only signs the simulator's admin in and answers GET /demo-year. A new application is, by default,
// old enough for the unchecked fallback (SIM_AUTO_APPROVE.uncheckedApproveAfterMs): the deployed
// site's path; `submittedAgoMs: 0` makes a fresh one that waits for its check-in. With `longCodes`
// every application has a passphrase key (the new site's): its codes have 16 characters and live
// 14 days, and are issued only to a request with `acceptLongCodes` (approve then answers no code,
// enrollment-code and recover-account 409 long_code_not_accepted), as at the county.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { LightMyRequestResponse } from 'fastify';
import { layoutOfCounty, regularIdentity, simulatedVoterIdentity } from '@vs/identities';
import {
  calendarYear,
  DEMO_YEAR_STATUS_FORMAT,
  IDENTITY_FIELDS,
  RECOVER_ACCOUNT_FORMAT,
  RegistrarQueueSchema,
  SIM_AUTO_APPROVE,
  SimMyCodeResponseSchema,
  type IdentityInput,
  type JurisdictionsConfig,
  type RegistrarApplication,
  type SimMode,
} from '@vs/shared';
import type { SimulatorOptions } from '../src/index.js';
import {
  fixtureConfig,
  publicRequest,
  simRequest,
  startTestSim,
  tempRoot,
  testClock,
  type TempRoot,
  type TestSim,
} from './helpers.js';

export const NOW = new Date('2026-12-02T10:00:00.000Z');
export const CODE_TTL_MS = 900_000;
export const LONG_CODE_TTL_MS = 14 * 86_400_000;
export const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** 32 bytes of `n`, base64url (a well-formed token, challenge or session). */
export const b64 = (n: number): string => Buffer.alloc(32, n % 256).toString('base64url');
/** A well-formed, distinct enrollment code per n. */
export const codeFor = (n: number, long = false): string => {
  let tail = '';
  for (let i = 0, v = n; i < 4; i++, v = Math.floor(v / 32)) tail = CROCKFORD[v % 32] + tail;
  return long ? `K7M2-QX9P-H3N8-${tail}` : `K7M2-QX9P-${tail}`;
};
export const plain = (i: IdentityInput): IdentityInput => {
  const out: Record<string, string> = {};
  for (const k of IDENTITY_FIELDS) out[k] = i[k];
  return out as unknown as IdentityInput;
};

export type FailMode =
  'none' | 'unreachable' | 'approve_503' | 'approve_401' | 'queue_429' | 'queue_403';

export interface StubApp {
  app: RegistrarApplication;
  token: string;
}

/** Stub counties (and a stub federal that only signs the simulator's admin in). */
export class World {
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
  /** How recover-account answers (Phase 5a): an outcome, or a refusal with this status and code. */
  recoverAnswer: 'recovered' | 'code_issued' | 'revoked_held' | { status: number; error: string } =
    'recovered';
  /** Every recover-account and reject request: application id and body. */
  readonly recoverCalls: { id: string; body: Record<string, unknown> }[] = [];
  readonly rejectCalls: { id: string; body: Record<string, unknown> }[] = [];
  /** Every approve and enrollment-code request: application id, action and body. */
  readonly actionCalls: { id: string; action: string; body: Record<string, unknown> }[] = [];
  /** Every application has a passphrase key: 16-character, 14-day codes, only with the opt-in. */
  longCodes = false;
  /** How GET /applications/:id/status fails per county: 'down' (503) or 'busy' (429). */
  readonly statusFail = new Map<string, 'down' | 'busy'>();
  #token = 100;

  constructor(cfg: JurisdictionsConfig, rpId: string, clock: ReturnType<typeof testClock>) {
    this.cfg = cfg;
    this.rpId = rpId;
    this.clock = clock;
  }

  at(): string {
    return this.clock.now().toISOString();
  }

  /**
   * A submitted application in `countyId`. `kind` picks the identity. `submittedAgoMs` (default
   * SIM_AUTO_APPROVE.uncheckedApproveAfterMs: old enough for the unchecked fallback; 0: fresh).
   */
  add(
    countyId: string,
    kind: { regular: number } | { simulated: number },
    id: string = randomUUID(),
    submittedAgoMs: number = SIM_AUTO_APPROVE.uncheckedApproveAfterMs,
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
        submittedAt: new Date(this.clock.now().getTime() - submittedAgoMs).toISOString(),
        updatedAt: this.at(),
        decidedAt: null,
        enrollment: { principalCreated: false, activePasskeys: 0, activeCodeExpiresAt: null },
      },
    };
    this.apps.set(id, entry);
    return entry;
  }

  issue(app: RegistrarApplication): { code: string; expiresAt: string; purpose: 'initial' } {
    const code = codeFor(this.codes.length + 1, this.longCodes);
    this.codes.push(code);
    const ttl = this.longCodes ? LONG_CODE_TTL_MS : CODE_TTL_MS;
    const expiresAt = new Date(this.clock.now().getTime() + ttl).toISOString();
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

    if (method === 'GET' && path === '/demo-year') {
      const year = calendarYear(this.clock.now());
      return json(200, {
        format: DEMO_YEAR_STATUS_FORMAT,
        tier: tierId,
        enabled: false,
        calendarYear: year,
        currentYear: year,
        records: [],
      });
    }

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
    const other = /^\/registrar\/applications\/([^/]+)\/(recover-account|reject)$/.exec(path);
    if (method === 'POST' && other !== null) {
      if (mode === 'unreachable') throw new TypeError('fetch failed');
      const id = other[1] ?? '';
      const entry = this.apps.get(id);
      if (entry === undefined || entry.app.countyId !== tierId) {
        return json(404, { error: 'not_found' });
      }
      const app = entry.app;
      if (other[2] === 'reject') {
        this.rejectCalls.push({ id, body });
        if (app.status !== 'submitted') return json(409, { error: 'not_submitted' });
        app.status = 'rejected';
        app.reason = body.reason as RegistrarApplication['reason'];
        app.decidedAt = this.at();
        return json(200, { application: app, enrollmentCode: null, stateContacted: false });
      }
      this.recoverCalls.push({ id, body });
      const answer = this.recoverAnswer;
      if (typeof answer === 'object') return json(answer.status, { error: answer.error });
      if (app.status !== 'submitted') return json(409, { error: 'invalid_status' });
      if (this.longCodes && body.acceptLongCodes !== true) {
        return json(409, { error: 'long_code_not_accepted' });
      }
      app.status = 'rejected';
      app.reason = 'duplicate_application';
      app.decidedAt = this.at();
      let enrollmentCode = null;
      if (answer !== 'revoked_held') {
        const code = codeFor(this.codes.length + 1, this.longCodes);
        this.codes.push(code);
        const ttl = this.longCodes ? LONG_CODE_TTL_MS : CODE_TTL_MS;
        enrollmentCode = {
          code,
          expiresAt: new Date(this.clock.now().getTime() + ttl).toISOString(),
          purpose: answer === 'recovered' ? 'recovery' : 'initial',
        };
      }
      return json(200, {
        format: RECOVER_ACCOUNT_FORMAT,
        applicationId: id,
        countyId: tierId,
        registrationYear: calendarYear(this.clock.now()),
        outcome: answer,
        enrollmentCode,
      });
    }
    const action = /^\/registrar\/applications\/([^/]+)\/(approve|enrollment-code)$/.exec(path);
    if (method === 'POST' && action !== null) {
      if (mode === 'unreachable') throw new TypeError('fetch failed');
      const entry = this.apps.get(action[1] ?? '');
      if (entry === undefined || entry.app.countyId !== tierId) {
        return json(404, { error: 'not_found' });
      }
      const app = entry.app;
      this.actionCalls.push({ id: app.applicationId, action: action[2] ?? '', body });
      const refusesLong = this.longCodes && body.acceptLongCodes !== true;
      if (action[2] === 'approve') {
        if (mode === 'approve_503') return json(503, { error: 'state_unavailable' });
        if (mode === 'approve_401') return json(401, { error: 'unauthenticated' });
        if (app.status !== 'submitted') return json(409, { error: 'not_submitted' });
        app.status = this.approveResult;
        app.decidedAt = this.at();
        app.updatedAt = this.at();
        const code = app.status === 'registered' && !refusesLong ? this.issue(app) : null;
        return json(200, { application: app, enrollmentCode: code, stateContacted: true });
      }
      if (app.status !== 'registered' || app.enrollment.activePasskeys > 0) {
        return json(409, { error: 'not_registered' });
      }
      if (refusesLong) return json(409, { error: 'long_code_not_accepted' });
      return json(200, {
        application: app,
        enrollmentCode: this.issue(app),
        stateContacted: false,
      });
    }

    // ---- the public status check (POST /sim/my-code) ----
    const m = /^\/applications\/([^/]+)\/status$/.exec(path);
    if (method === 'GET' && m !== null) {
      const failing = this.statusFail.get(tierId);
      if (failing === 'down') return json(503, { error: 'unavailable' });
      if (failing === 'busy') return json(429, { error: 'rate_limited' }, { 'retry-after': '9' });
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

export interface Rig {
  t: TestSim;
  world: World;
  clock: ReturnType<typeof testClock>;
  bootstrapCalls: number;
  myCode(entry: StubApp, token?: string): Promise<ReturnType<typeof SimMyCodeResponseSchema.parse>>;
  /** A POST in the rig's mode (public: through the "front proxy", with a client address). */
  post(path: string, body: unknown): Promise<LightMyRequestResponse>;
  /** The {countyId, applicationId, statusToken} body for an application. */
  handle(entry: StubApp, token?: string): Record<string, string>;
}

export async function withRig(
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
  rig.post = (path, body) =>
    mode === 'public'
      ? publicRequest(t, { method: 'POST', path, body })
      : simRequest(t, { method: 'POST', path, body });
  rig.handle = (entry, token) => ({
    countyId: entry.app.countyId,
    applicationId: entry.app.applicationId,
    statusToken: token ?? entry.token,
  });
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

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export const approveCalls = /POST \/registrar\/applications\/[^/]+\/approve$/;
export const codeCalls = /POST \/registrar\/applications\/[^/]+\/enrollment-code$/;
export const tierCalls = /(\/registrar\/|\/login\/|\/passkeys\/)/;

/** No code, token, application id or identity value in any log line or in the status. */
export function assertClean(rig: Rig): void {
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

export const FAST = { activeIntervalMs: 60, idleIntervalMs: 100, nudgeMinGapMs: 20 };
