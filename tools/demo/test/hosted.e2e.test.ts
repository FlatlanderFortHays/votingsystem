// The hosted mode end to end (hosting spec 10.2): the six fixture tiers in PRODUCTION web mode with
// the hosted rate-limit classes, the simulator in public mode and the real front proxy, all in this
// process on ephemeral ports. Every request below goes through the proxy exactly as the public site
// sends it: the production Origin and a synthetic cf-connecting-ip (one 2001:db8:<n>::/64 per
// visitor, as Cloudflare's edge would set it). It covers CORS preflights at a tier and at /sim,
// Randomize and Simulate registration while one visitor is throttled (the simulator, a local
// client, is not), a visitor's own registration (approved by the automatic simulated registrar,
// no button pressed) with a passkey bound to the production RP ID, the
// applicant's own code through POST /sim/my-code, Become a registrar / election admin, the proxy's
// refusals and that no secret reaches any log. Phase 4b: that visitor signs in, gets an alias,
// makes a voting passkey and casts one ballot to the three tiers through the proxy with
// @vs/voting-client (the website's logic); no alias, tc or voting key reaches a log. Phase 5a: the
// visitor's application checks in (POST /sim/check-in) as the voting wizard does; then, through the
// proxy, /sim/status/v5, federal's /demo-year, the county's /applications/:id/registration,
// "Lost your passkey?" (POST /sim/recovery-check-in), New election (POST /sim/elections) and Start
// next year (POST /sim/next-year), with the frozen v3 and v4 status documents still parsing. Phase
// 5b, through the proxy: /sim/status/v6 (with the demo's cheat insider configured), POST /sim/cheat
// and /sim/count refusals with CORS, one simulated cheat (N=1), federal's count view and a county's
// /results, /reconcile/summary, with v5, v4 and v3 still parsing. Only ever runs on the throwaway
// `npm test` cluster.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { plainIdentity, startCluster, type E2eCluster } from '@vs/e2e/harness';
import { layoutOfCounty, regularIdentity } from '@vs/identities';
import {
  ApplicationCreatedSchema,
  ApplicationStatusViewSchema,
  HostHealthSchema,
  listCountyIds,
  listTiers,
  LoginOptionsResponseSchema,
  LoginVerifyResponseSchema,
  PasskeyRegisterOptionsResponseSchema,
  PasskeyRegisterVerifyResponseSchema,
  RegistrarQueueSchema,
  SessionViewSchema,
  SIM_PATHS,
  SimAccessGrantSchema,
  SimJobViewSchema,
  SimMyCodeResponseSchema,
  SimCheckInResponseSchema,
  SimJobViewV5Schema,
  SimRecoveryResponseSchema,
  SimStatusSchema,
  SimStatusV3Schema,
  SimStatusV5Schema,
  ApplicationRegistrationViewSchema,
  CountViewSchema,
  DemoYearStatusSchema,
  ReconcileSummarySchema,
  SimJobViewV6Schema,
  SimStatusV6Schema,
  TierResultsSchema,
  TierCountsSchema,
  TierElectionStatusSchema,
  VoterRegistrationViewSchema,
  type SimJobView,
  type SimRandomizeResult,
  type SimRegisterResult,
  type SimStatus,
  type RegistrationResponseJson,
} from '@vs/shared';
import { createSimulator, type Simulator } from '@vs/simulator';
import { underHarness } from '@vs/test-harness/env';
import { VirtualAuthenticator } from '@vs/virtual-authenticator';
import {
  pinnedTierKey,
  runVote,
  SIMULATOR_RETRY,
  tiersForCounty,
  TIER_ROLES,
  verifyConfirmation,
  type Choices,
  type VotingClientEnv,
} from '@vs/voting-client';
import { demoCheats } from '../src/cheat.js';
import { startFrontProxy, type FrontProxyHandle } from '../src/proxy.js';

const PROD_ORIGIN = 'https://votingsystem-61a.pages.dev';
const EVIL_ORIGIN = 'https://evil.example';
/** A synthetic visitor address (documentation prefix), one /64 per visitor. */
const visitorIp = (n: number): string => `2001:db8:${n.toString(16)}::1`;
// A code standing alone (no letter, digit or dash next to it): a run of digits inside a job's UUID
// (about 1% of UUIDs hold one) is not a code.
const ENROLLMENT_CODE_RE =
  /(?<![0-9A-Za-z-])[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}(?![0-9A-Za-z-])/;

// The visitors of this file (one bucket each).
const V = {
  admin: 1, // presses the simulator's job buttons
  throttled: 2, // runs into pine's apply limit
  voter: 3, // registers on /register and enrolls
  registrar: 4, // Become a registrar
  electionAdmin: 5, // Become election admin
  stranger: 6, // the refusals
  wizard: 7, // Phase 5a: New election, Start next year, the recovery check-in
  cheater: 8, // Phase 5b: Simulate cheating and the count routes
} as const;

let c: E2eCluster;
let sim: Simulator;
let proxy: FrontProxyHandle;
let tmp: string;
const proxyLogs: string[] = [];
const simLogs: string[] = [];
const secrets: string[] = []; // every code and token this file saw; none may reach a log
let electionId = ''; // the Randomize election
let proxyElectionId = ''; // Phase 5a's New election through the proxy (CLOSED by Start next year)
// The registered visitor (V.voter): login passkey and session, kept for the ballot test.
let voterVa: VirtualAuthenticator | null = null;
let voterToken = '';
let voterApp: { applicationId: string; statusToken: string } | null = null;

// Everything written to stdout/stderr while this file runs (passed through unchanged).
const captured: string[] = [];
const realStdout = process.stdout.write.bind(process.stdout);
const realStderr = process.stderr.write.bind(process.stderr);
function startCapture(): void {
  const wrap =
    (real: typeof process.stdout.write): typeof process.stdout.write =>
    (chunk: unknown, ...rest: unknown[]): boolean => {
      captured.push(
        typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString(),
      );
      return (real as (c: unknown, ...r: unknown[]) => boolean)(chunk, ...rest);
    };
  process.stdout.write = wrap(realStdout);
  process.stderr.write = wrap(realStderr);
}
function stopCapture(): void {
  process.stdout.write = realStdout;
  process.stderr.write = realStderr;
}

interface Answer {
  status: number;
  headers: Headers;
  body: unknown;
}

interface CallOptions {
  visitor?: number | null; // cf-connecting-ip from visitorIp(n); null: no header
  origin?: string | null; // default PROD_ORIGIN
  body?: unknown; // POST: JSON (default {})
  token?: string; // Authorization: Bearer
  headers?: Record<string, string>;
}

/** One request through the front proxy, as the public site's fetch sends it. */
async function call(method: string, path: string, o: CallOptions = {}): Promise<Answer> {
  const headers: Record<string, string> = {};
  const origin = o.origin === undefined ? PROD_ORIGIN : o.origin;
  if (origin !== null) headers.origin = origin;
  const visitor = o.visitor === undefined ? V.stranger : o.visitor;
  if (visitor !== null) headers['cf-connecting-ip'] = visitorIp(visitor);
  if (o.token !== undefined) headers.authorization = `Bearer ${o.token}`;
  let body: string | undefined;
  if (method === 'POST') {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(o.body ?? {});
  }
  Object.assign(headers, o.headers ?? {});
  const res = await fetch(`${proxy.url}${path}`, {
    method,
    headers,
    redirect: 'manual',
    ...(body !== undefined ? { body } : {}),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    // keep the text
  }
  return { status: res.status, headers: res.headers, body: parsed };
}

/** A raw request through the proxy with exactly this target (fetch would normalize '..'). */
function rawCall(
  method: string,
  target: string,
  headers: Record<string, string>,
  body?: Buffer,
): Promise<{ status: number; headers: IncomingHttpHeaders; body: unknown }> {
  return new Promise((resolve, reject) => {
    let answered = false;
    const req = httpRequest(
      { host: '127.0.0.1', port: proxy.port, method, path: target, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (d: Buffer) => chunks.push(d));
        res.on('end', () => {
          answered = true;
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: unknown = text;
          try {
            parsed = text.length > 0 ? JSON.parse(text) : null;
          } catch {
            // keep the text
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: parsed });
          req.destroy();
        });
      },
    );
    // The proxy may close while a refused body is still being written: only an error before
    // the answer counts.
    req.on('error', (error) => {
      if (!answered) reject(error);
    });
    req.end(body);
  });
}

const errorOf = (a: { body: unknown }): string | undefined =>
  (a.body as { error?: string } | null)?.error;

async function simStatus(visitor: number = V.admin): Promise<{ text: string; status: SimStatus }> {
  const res = await fetch(`${proxy.url}${SIM_PATHS.statusV4}`, {
    headers: { origin: PROD_ORIGIN, 'cf-connecting-ip': visitorIp(visitor) },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), PROD_ORIGIN);
  const text = await res.text();
  return { text, status: SimStatusSchema.parse(JSON.parse(text)) };
}

async function waitFor(check: () => boolean, timeoutMs: number): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Starts a job through the proxy and waits for it (in-process, so the polling is not rate-limited). */
async function runJob(path: string, body: unknown, visitor: number = V.admin): Promise<SimJobView> {
  const res = await call('POST', path, { visitor, body });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const started = SimJobViewSchema.parse(res.body);
  await waitFor(
    () => sim.status().job?.jobId === started.jobId && sim.status().job?.state !== 'running',
    150_000,
  );
  const job = (await simStatus(visitor)).status.job;
  assert.ok(job);
  assert.equal(job.jobId, started.jobId);
  assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
  return job;
}

type CreationOptions = Parameters<VirtualAuthenticator['createCredential']>[0];
type RequestOptions = Parameters<VirtualAuthenticator['getAssertion']>[0];

/** The /enroll ceremony through the proxy. `prefix` is /api/federal or /api/county/<id>. */
async function enroll(
  prefix: string,
  va: VirtualAuthenticator,
  enrollmentCode: string,
  visitor: number,
): Promise<string> {
  const opts = await call('POST', `${prefix}/passkeys/register/options`, {
    visitor,
    body: { enrollmentCode },
  });
  assert.equal(opts.status, 200, JSON.stringify(opts.body));
  assert.equal(opts.headers.get('access-control-allow-origin'), PROD_ORIGIN);
  const options = PasskeyRegisterOptionsResponseSchema.parse(opts.body);
  const response = va.createCredential(options.options as unknown as CreationOptions);
  const verified = await call('POST', `${prefix}/passkeys/register/verify`, {
    visitor,
    body: { challengeId: options.challengeId, response },
  });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  return PasskeyRegisterVerifyResponseSchema.parse(verified.body).role;
}

/** The /login ceremony through the proxy; returns the session token. */
async function login(prefix: string, va: VirtualAuthenticator, visitor: number): Promise<string> {
  const opts = await call('POST', `${prefix}/login/options`, { visitor, body: {} });
  assert.equal(opts.status, 200, JSON.stringify(opts.body));
  const options = LoginOptionsResponseSchema.parse(opts.body);
  const response = va.getAssertion(options.options as unknown as RequestOptions);
  const verified = await call('POST', `${prefix}/login/verify`, {
    visitor,
    body: { challengeId: options.challengeId, response },
  });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  const out = LoginVerifyResponseSchema.parse(verified.body);
  secrets.push(out.token);
  return out.token;
}

describe(
  'hosted mode end to end through the front proxy',
  { skip: underHarness() ? false : 'npm test only' },
  () => {
    let prodRpId: string;

    before(
      async () => {
        startCapture();
        c = await startCluster({
          backgroundSync: true,
          syncIntervalMs: 200,
          env: {
            VS_WEB_MODE: 'production',
            RATE_LIMIT_MULTIPLIER: '1',
            LOCAL_RATE_LIMIT_MULTIPLIER: '1000',
            APPLICATION_LIMIT: '2000',
            DEMO_YEAR_ENABLED: 'true', // as `npm run host` forces it (Phase 5a)
          },
        });
        assert.equal(c.cfg.web.production.origin, PROD_ORIGIN);
        prodRpId = c.cfg.web.production.rpId;
        tmp = await mkdtemp(join(tmpdir(), 'vs-hosted-e2e-'));
        const keep = (code: string): string => {
          secrets.push(code);
          return code;
        };
        sim = await createSimulator({
          cfg: c.cfg,
          configPath: c.configPath,
          dataDir: join(tmp, 'sim-data'),
          trusteesDir: join(tmp, 'trustees'),
          instanceId: 'hosted-e2e',
          mode: 'public',
          bootstrap: {
            admin: async () => keep((await c.bootstrapAdmin()).code),
            registrar: async (countyId) => keep((await c.bootstrapRegistrar(countyId)).code),
          },
          // The demo's demoAccessGrants does the same on the demo database.
          access: {
            admin: () => c.bootstrapAdmin(),
            registrar: (countyId) => c.bootstrapRegistrar(countyId),
          },
          tierBaseUrl: (id) => c.baseUrl(id),
          log: (level, message, data) =>
            simLogs.push(`${level} ${message} ${JSON.stringify(data ?? {})}`),
          pollIntervalMs: 100,
          registeredTimeoutMs: 60_000,
          followTimeoutMs: 60_000,
          requestTimeoutMs: 10_000,
          // The automatic simulated registrar, as `npm run host` runs it, with short intervals.
          autoApprove: { activeIntervalMs: 200, idleIntervalMs: 300, nudgeMinGapMs: 50 },
          // Phase 5b: Simulate cheating's insider, as `npm run host` builds it.
          cheat: demoCheats(c.cfg, c.databaseUrls(), {
            keysDir: c.keysDir,
            webOrigin: PROD_ORIGIN,
          }),
        });
        const simUrl = await sim.listen(0);
        proxy = await startFrontProxy({
          cfg: c.cfg,
          webOrigin: PROD_ORIGIN,
          port: 0,
          tierPort: (id) => c.tier(id).port,
          simPort: Number(new URL(simUrl).port),
          healthIntervalMs: 0,
          log: (line) => proxyLogs.push(line),
        });
      },
      { timeout: 180_000 },
    );
    after(async () => {
      stopCapture();
      await proxy?.close();
      await sim?.close();
      await c?.close();
      if (tmp !== undefined) {
        await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
    });

    it('/healthz: every tier healthy and the simulator up', async () => {
      const starting = await call('GET', '/healthz', { visitor: null });
      assert.equal(starting.status, 503); // starting: no check has run (no background loop)
      const health = await proxy.checkHealth();
      assert.equal(health.status, 'ok');
      assert.deepEqual(health.tiers, { healthy: 6, total: 6 });
      assert.equal(health.simulator, 'ok');
      const res = await call('GET', '/healthz');
      assert.equal(res.status, 200);
      assert.equal(HostHealthSchema.parse(res.body).status, 'ok');
    });

    it('CORS preflights: granted for the production origin only, at a tier and at /sim', async () => {
      for (const [path, method] of [
        ['/api/county/pine/applications', 'POST'],
        [SIM_PATHS.randomize, 'POST'],
      ] as const) {
        const ok = await call('OPTIONS', path, {
          headers: {
            'access-control-request-method': method,
            'access-control-request-headers': 'content-type',
          },
        });
        assert.equal(ok.status, 204, `${path} ${JSON.stringify(ok.body)}`);
        assert.equal(ok.headers.get('access-control-allow-origin'), PROD_ORIGIN, path);
        assert.match(ok.headers.get('access-control-allow-methods') ?? '', /POST/, path);
        assert.match(ok.headers.get('access-control-allow-headers') ?? '', /content-type/, path);

        const evil = await call('OPTIONS', path, {
          origin: EVIL_ORIGIN,
          headers: { 'access-control-request-method': method },
        });
        assert.equal(evil.status, 403, path);
        assert.equal(evil.headers.get('access-control-allow-origin'), null, path);
      }
      // A tier's signed-in calls carry authorization: the tier allows that header too.
      const auth = await call('OPTIONS', '/api/county/pine/voter/registration', {
        headers: {
          'access-control-request-method': 'GET',
          'access-control-request-headers': 'authorization',
        },
      });
      assert.equal(auth.status, 204);
      assert.match(auth.headers.get('access-control-allow-headers') ?? '', /authorization/);
      // A forwarded answer carries the tier's CORS grant for the production origin.
      const elections = await call('GET', '/api/federal/elections');
      assert.equal(elections.status, 200);
      assert.equal(elections.headers.get('access-control-allow-origin'), PROD_ORIGIN);
      assert.equal(elections.headers.get('cache-control'), 'no-store');
    });

    it(
      'setup, Randomize and Simulate registration through the proxy while one visitor is throttled',
      { timeout: 300_000 },
      async () => {
        const setup = SimJobViewSchema.parse(await sim.setup());
        assert.equal(setup.state, 'succeeded', JSON.stringify(setup.error));
        const first = await simStatus();
        assert.equal(first.status.mode, 'public');
        assert.equal(first.status.ready, true);
        assert.ok(first.status.limits);

        // Visitor "throttled" spends pine's apply budget (5 per 10 min at multiplier 1); the
        // limit runs before the body check, so empty bodies count.
        const apply = (): Promise<Answer> =>
          call('POST', '/api/county/pine/applications', { visitor: V.throttled, body: {} });
        for (let i = 0; i < 5; i += 1) {
          const res = await apply();
          assert.equal(res.status, 400, `apply ${i + 1}: ${JSON.stringify(res.body)}`);
        }
        const sixth = await apply();
        assert.equal(sixth.status, 429);
        assert.equal(errorOf(sixth), 'rate_limited');
        assert.ok(Number(sixth.headers.get('retry-after')) > 0);
        assert.equal(sixth.headers.get('access-control-allow-origin'), PROD_ORIGIN);

        const randomize = await runJob(SIM_PATHS.randomize, {});
        const r = randomize.result as SimRandomizeResult;
        assert.equal(r.kind, 'randomize');
        electionId = r.electionId;
        // Phase 5a: twelve steps in both modes (closing the previous elections is step 12).
        assert.equal(randomize.total, 12);
        const followers = listTiers(c.cfg).filter((t) => t.kind !== 'federal');
        assert.deepEqual(r.followers, { open: followers.length, total: followers.length });
        for (const t of followers) {
          const prefix = t.kind === 'state' ? `/api/state/${t.id}` : `/api/county/${t.id}`;
          const res = await call('GET', `${prefix}/election-status/${r.electionId}`);
          assert.equal(res.status, 200, `${t.id} ${JSON.stringify(res.body)}`);
          assert.equal(TierElectionStatusSchema.parse(res.body).state, 'OPEN', t.id);
        }

        // The simulator applies 3 voters per county at pine too: a local client, not throttled.
        const register = await runJob(SIM_PATHS.register, { perCounty: 3 });
        const result = register.result as SimRegisterResult;
        assert.deepEqual(
          result.counties.map((x) => [x.countyId, x.enrolled, x.waiting, x.failed]),
          listCountyIds(c.cfg).map((id) => [id, 3, 0, 0]),
        );
        // The visitor is still throttled.
        const after = await apply();
        assert.equal(after.status, 429);
        assert.equal(errorOf(after), 'rate_limited');
      },
    );

    it(
      'a voter registers through the proxy, gets their own code with their status token and enrolls',
      { timeout: 180_000 },
      async () => {
        const layout = layoutOfCounty(c.cfg, 'pine');
        const applied = await call('POST', '/api/county/pine/applications', {
          visitor: V.voter,
          body: { countyId: 'pine', identity: plainIdentity(regularIdentity(layout, 'pine', 5)) },
        });
        assert.equal(applied.status, 201, JSON.stringify(applied.body));
        const app = ApplicationCreatedSchema.parse(applied.body);
        secrets.push(app.statusToken);
        voterApp = { applicationId: app.applicationId, statusToken: app.statusToken };

        // Phase 5a: the voting wizard's "DMV check-in (simulated)" step, through the proxy.
        const checkIn = await call('POST', SIM_PATHS.checkIn, {
          visitor: V.voter,
          body: {
            countyId: 'pine',
            applicationId: app.applicationId,
            statusToken: app.statusToken,
          },
        });
        assert.equal(checkIn.status, 200, JSON.stringify(checkIn.body));
        assert.equal(checkIn.headers.get('access-control-allow-origin'), PROD_ORIGIN);
        assert.equal(SimCheckInResponseSchema.parse(checkIn.body).checkedIn, true);

        // No button: the simulated registrar approves it within seconds (in-process wait, then the
        // state's and federal's checks; neither spends the visitor's status budget).
        await waitFor(() => sim.status().autoApprove.totals.approved >= 1, 30_000);
        const deadline = Date.now() + 30_000;
        for (;;) {
          const direct = await c.request(
            'pine',
            'GET',
            `/applications/${app.applicationId}/status`,
            {
              token: app.statusToken,
            },
          );
          if (ApplicationStatusViewSchema.parse(direct.body).status === 'registered') break;
          assert.ok(Date.now() < deadline, 'not registered within 30 s');
          await new Promise((r) => setTimeout(r, 200));
        }
        assert.equal(sim.status().autoApprove.totals.approved, 1);
        // One status check through the proxy, as the visitor's browser makes it.
        const checked = await call(
          'GET',
          `/api/county/pine/applications/${app.applicationId}/status`,
          {
            visitor: V.voter,
            token: app.statusToken,
          },
        );
        assert.equal(checked.status, 200, JSON.stringify(checked.body));
        assert.equal(ApplicationStatusViewSchema.parse(checked.body).status, 'registered');

        // A different well-formed token, or the right token for another county: nothing.
        const wrongToken = app.statusToken.startsWith('A')
          ? `B${app.statusToken.slice(1)}`
          : `A${app.statusToken.slice(1)}`;
        for (const body of [
          { countyId: 'pine', applicationId: app.applicationId, statusToken: wrongToken },
          { countyId: 'cedar', applicationId: app.applicationId, statusToken: app.statusToken },
        ]) {
          const refused = await call('POST', SIM_PATHS.myCode, { visitor: V.stranger, body });
          assert.equal(refused.status, 404, JSON.stringify(refused.body));
          assert.equal(errorOf(refused), 'not_found');
          assert.equal(ENROLLMENT_CODE_RE.test(JSON.stringify(refused.body)), false);
        }
        // The applicant's own browser: the code (held from the approval, or issued on the code
        // request its first ask records, as the website's flow asks again).
        const askMine = async (): Promise<Answer> => {
          const res = await call('POST', SIM_PATHS.myCode, {
            visitor: V.voter,
            body: {
              countyId: 'pine',
              applicationId: app.applicationId,
              statusToken: app.statusToken,
            },
          });
          assert.equal(res.status, 200, JSON.stringify(res.body));
          assert.equal(res.headers.get('access-control-allow-origin'), PROD_ORIGIN);
          return res;
        };
        let answer = SimMyCodeResponseSchema.parse((await askMine()).body);
        for (let i = 0; answer.enrollmentCode === null && i < 10; i++) {
          await new Promise((r) => setTimeout(r, 1_000));
          answer = SimMyCodeResponseSchema.parse((await askMine()).body);
        }
        assert.equal(answer.status, 'registered');
        const code = answer.enrollmentCode?.code;
        assert.ok(code);
        secrets.push(code);

        // The status anyone can read holds a count, never a code.
        const { text, status } = await simStatus(V.stranger);
        assert.equal(status.codesWaiting, 1);
        assert.equal(status.autoApprove.state, 'on');
        assert.equal(ENROLLMENT_CODE_RE.test(text), false);
        assert.equal(text.includes('manualCodes'), false);
        assert.equal(text.includes(app.applicationId), false);

        // Enroll a passkey bound to the production RP ID, sign in, read the registration.
        const va = new VirtualAuthenticator({ origin: PROD_ORIGIN, rpId: prodRpId });
        assert.equal(await enroll('/api/county/pine', va, code, V.voter), 'voter');
        const token = await login('/api/county/pine', va, V.voter);
        voterVa = va;
        voterToken = token;
        const reg = await call('GET', '/api/county/pine/voter/registration', {
          visitor: V.voter,
          token,
        });
        assert.equal(reg.status, 200, JSON.stringify(reg.body));
        const view = VoterRegistrationViewSchema.parse(reg.body);
        assert.equal(view.applicationId, app.applicationId);
        assert.equal(view.status, 'registered');
        // The tiers run in production web mode: their ceremonies name the production RP ID.
        const opts = await call('POST', '/api/county/pine/login/options', {
          visitor: V.voter,
          body: {},
        });
        assert.equal(LoginOptionsResponseSchema.parse(opts.body).options.rpId, prodRpId);
      },
    );

    it(
      'Phase 4b: the visitor votes through the proxy; three confirmations verify under the pinned keys',
      { timeout: 120_000 },
      async () => {
        assert.ok(voterVa, 'the registration test ran');
        assert.ok(electionId);
        // The browser's preflight for the signed-in ballot calls.
        const preflight = await call('OPTIONS', '/api/county/pine/me/voting-key/options', {
          visitor: V.voter,
          headers: {
            'access-control-request-method': 'POST',
            'access-control-request-headers': 'authorization, content-type',
          },
        });
        assert.equal(preflight.status, 204);
        assert.equal(preflight.headers.get('access-control-allow-origin'), PROD_ORIGIN);

        // Exactly the website's production wiring: <api origin>/api/<kind>/<id>, the production
        // Origin, and the visitor's address as Cloudflare's edge would set it.
        const kindOf = (id: string): string =>
          listTiers(c.cfg).find((t) => t.id === id)?.kind ?? 'unknown';
        const env: VotingClientEnv = {
          cfg: c.cfg,
          tierUrl: (id) =>
            kindOf(id) === 'federal'
              ? `${proxy.url}/api/federal`
              : `${proxy.url}/api/${kindOf(id)}/${id}`,
          fetch: (url, init) => fetch(url, init),
          headers: { origin: PROD_ORIGIN, 'cf-connecting-ip': visitorIp(V.voter) },
        };
        const voteVa = new VirtualAuthenticator({ origin: PROD_ORIGIN, rpId: prodRpId });
        let chosen: Choices | null = null;
        const result = await runVote(env, {
          countyId: 'pine',
          electionId,
          token: voterToken,
          create: async (options) =>
            voteVa.createCredential(
              options as unknown as CreationOptions,
            ) as unknown as RegistrationResponseJson,
          sign: async ({ challenge, rpId, allowCredentialIds }) => {
            const r = voteVa.signChallenge(challenge, {
              rpId,
              credentialId: allowCredentialIds[0],
            });
            return {
              credentialId: r.id,
              authenticatorData: r.response.authenticatorData,
              clientDataJSON: r.response.clientDataJSON,
              signature: r.response.signature,
            };
          },
          rpId: prodRpId,
          heldKey: () => null,
          choose: (ctx) => {
            const out: Record<string, string> = {};
            for (const contest of ctx.contests)
              out[contest.contestId] = contest.options[0]!.optionId;
            chosen = out;
            return out;
          },
          schedule: SIMULATOR_RETRY,
          keyReadyPollMs: 500,
          keyReadyTimeoutMs: 30_000,
        });
        assert.equal(result.kind, 'cast');
        assert.ok(chosen);
        const { outcome, tc, seq } = result;
        assert.equal(seq, 1);
        assert.equal(outcome.allConfirmed, true, JSON.stringify(outcome.lines));
        const tiers = tiersForCounty(c.cfg, 'pine');
        const [credential] = voteVa.exportCredentials();
        assert.ok(credential);
        const alias = outcome.lines.county.signed?.confirmation.alias ?? '';
        assert.ok(alias.length === 22);
        secrets.push(alias, tc, credential.credentialId, credential.publicKeyCose);
        for (const role of TIER_ROLES) {
          const line = outcome.lines[role];
          assert.equal(line.state, 'confirmed', role);
          const check = verifyConfirmation(
            c.cfg,
            { tierId: tiers[role], electionId, countyId: 'pine', alias, seq: 1, tc },
            line.signed,
          );
          assert.ok(check.ok, `${role}: ${JSON.stringify(check)}`);
          assert.ok(pinnedTierKey(c.cfg, tiers[role]));
        }
        // The voting passkey names the election; it is a separate passkey from the sign-in one.
        assert.notEqual(credential.credentialId, voterVa.exportCredentials()[0]?.credentialId);
        for (const tierId of [tiers.county, tiers.state, tiers.federal]) {
          const counts = await c.request(tierId, 'GET', `/counts?election=${electionId}`);
          const pine = TierCountsSchema.parse(counts.body).counties.find(
            (x) => x.countyId === 'pine',
          );
          assert.equal(pine?.ballotCount, 1, tierId);
        }

        // A visitor cannot reach the tier-signed roster route: the proxy drops every x-vs-*
        // header, so even a forged signature arrives unsigned.
        const forged = await call('POST', '/api/state/aurora/roster', {
          visitor: V.stranger,
          body: { entry: {} },
          headers: {
            'x-vs-tier': 'pine',
            'x-vs-audience': 'aurora',
            'x-vs-timestamp': String(Date.now()),
            'x-vs-nonce': 'forged-nonce-0001',
            'x-vs-signature': 'forged',
          },
        });
        assert.equal(forged.status, 401, JSON.stringify(forged.body));

        // The deployed site's simulator status (v3) still parses.
        const v3 = await fetch(`${proxy.url}${SIM_PATHS.status}`, {
          headers: { origin: PROD_ORIGIN, 'cf-connecting-ip': visitorIp(V.stranger) },
        });
        assert.equal(v3.status, 200);
        SimStatusV3Schema.parse(await v3.json());
      },
    );

    it(
      'Become a registrar and Become election admin: one-time codes, own passkeys, real roles',
      { timeout: 120_000 },
      async () => {
        const granted = await call('POST', SIM_PATHS.becomeRegistrar, {
          visitor: V.registrar,
          body: { countyId: 'pine' },
        });
        assert.equal(granted.status, 201, JSON.stringify(granted.body));
        assert.equal(granted.headers.get('access-control-allow-origin'), PROD_ORIGIN);
        const grant = SimAccessGrantSchema.parse(granted.body);
        secrets.push(grant.code);
        assert.equal(grant.role, 'registrar');
        assert.equal(grant.tierId, 'pine');

        const va = new VirtualAuthenticator({ origin: PROD_ORIGIN, rpId: prodRpId });
        assert.equal(await enroll('/api/county/pine', va, grant.code, V.registrar), 'registrar');
        const token = await login('/api/county/pine', va, V.registrar);
        const queue = await call('GET', '/api/county/pine/registrar/queue', {
          visitor: V.registrar,
          token,
        });
        assert.equal(queue.status, 200, JSON.stringify(queue.body));
        assert.equal(RegistrarQueueSchema.parse(queue.body).countyId, 'pine');
        const rows = await c.sql<{ role: string }>(
          'pine',
          'SELECT role FROM principals WHERE id = $1',
          [grant.principalId],
        );
        assert.deepEqual(rows, [{ role: 'registrar' }]);

        const adminRes = await call('POST', SIM_PATHS.becomeAdmin, {
          visitor: V.electionAdmin,
          body: {},
        });
        assert.equal(adminRes.status, 201, JSON.stringify(adminRes.body));
        const adminGrant = SimAccessGrantSchema.parse(adminRes.body);
        secrets.push(adminGrant.code);
        assert.equal(adminGrant.role, 'admin');
        assert.equal(adminGrant.tierId, c.cfg.federal.id);
        const adminVa = new VirtualAuthenticator({ origin: PROD_ORIGIN, rpId: prodRpId });
        assert.equal(
          await enroll('/api/federal', adminVa, adminGrant.code, V.electionAdmin),
          'admin',
        );
        const adminToken = await login('/api/federal', adminVa, V.electionAdmin);
        const session = await call('GET', '/api/federal/session', {
          visitor: V.electionAdmin,
          token: adminToken,
        });
        assert.equal(session.status, 200, JSON.stringify(session.body));
        assert.equal(SessionViewSchema.parse(session.body).role, 'admin');

        // The status shows counts only; the codes were in those two answers and nowhere else.
        const { text, status } = await simStatus(V.stranger);
        assert.deepEqual(status.access, {
          available: true,
          registrarGrants: 1,
          adminGrants: 1,
          remaining: 498,
        });
        for (const code of [grant.code, adminGrant.code]) {
          assert.equal(text.includes(code), false);
        }
        assert.ok(
          simLogs.some((l) => l.includes('access granted') && l.includes(grant.principalId)),
        );
        assert.ok(
          simLogs.some((l) => l.includes('access granted') && l.includes(adminGrant.principalId)),
        );
      },
    );

    it(
      'Phase 5a through the proxy: status v5, the year, the registration view, recovery, New election, Start next year',
      { timeout: 300_000 },
      async () => {
        assert.ok(voterApp, 'the registration test ran');
        const v5res = await call('GET', SIM_PATHS.statusV5, { visitor: V.wizard });
        assert.equal(v5res.status, 200, JSON.stringify(v5res.body));
        assert.equal(v5res.headers.get('access-control-allow-origin'), PROD_ORIGIN);
        const v5 = SimStatusV5Schema.parse(v5res.body);
        assert.equal(v5.mode, 'public');
        assert.ok(v5.limits);
        assert.equal(v5.year.enabled, true);
        const year = v5.year.current;

        const demoYear = await call('GET', '/api/federal/demo-year', { visitor: V.wizard });
        assert.equal(demoYear.status, 200, JSON.stringify(demoYear.body));
        const federalYear = DemoYearStatusSchema.parse(demoYear.body);
        assert.equal(federalYear.enabled, true);
        assert.equal(federalYear.currentYear, year);
        const pineYear = await call('GET', '/api/county/pine/demo-year', { visitor: V.wizard });
        assert.equal(DemoYearStatusSchema.parse(pineYear.body).tier, 'pine');

        const registration = await call(
          'GET',
          `/api/county/pine/applications/${voterApp.applicationId}/registration`,
          { visitor: V.voter, token: voterApp.statusToken },
        );
        assert.equal(registration.status, 200, JSON.stringify(registration.body));
        const view = ApplicationRegistrationViewSchema.parse(registration.body);
        assert.equal(view.registrationYear, year);
        assert.equal(view.account, 'new');
        assert.equal(view.passkeyEnrolled, true);

        // "Lost your passkey?": the same details again, then the recovery check-in.
        const layout = layoutOfCounty(c.cfg, 'pine');
        const vehicle = await call('POST', '/api/county/pine/applications', {
          visitor: V.voter,
          body: {
            countyId: 'pine',
            identity: plainIdentity(regularIdentity(layout, 'pine', 5)),
            registrationYear: year,
          },
        });
        assert.equal(vehicle.status, 201, JSON.stringify(vehicle.body));
        const recoveryApp = ApplicationCreatedSchema.parse(vehicle.body);
        secrets.push(recoveryApp.statusToken);
        const recovered = await call('POST', SIM_PATHS.recoveryCheckIn, {
          visitor: V.voter,
          body: {
            countyId: 'pine',
            applicationId: recoveryApp.applicationId,
            statusToken: recoveryApp.statusToken,
          },
        });
        assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
        assert.equal(recovered.headers.get('access-control-allow-origin'), PROD_ORIGIN);
        const recovery = SimRecoveryResponseSchema.parse(recovered.body);
        assert.equal(recovery.outcome, 'recovered');
        assert.ok(recovery.enrollmentCode);
        secrets.push(recovery.enrollmentCode.code);
        const fresh = new VirtualAuthenticator({ origin: PROD_ORIGIN, rpId: prodRpId });
        assert.equal(
          await enroll('/api/county/pine', fresh, recovery.enrollmentCode.code, V.voter),
          'voter',
        );
        await login('/api/county/pine', fresh, V.voter);

        // New election from the form (a v5 job view), through the proxy.
        const created = await call('POST', SIM_PATHS.elections, {
          visitor: V.wizard,
          body: {
            title: 'Proxy Test Election',
            options: [
              { optionId: 'rivers', label: 'Team North', percent: 50 },
              { optionId: 'summit', label: 'Team South', percent: 40 },
              { optionId: 'meadow', label: 'Casey Meadow', percent: 5 },
              { optionId: 'skip', label: 'Skip this contest', percent: 5 },
            ],
          },
        });
        assert.equal(created.status, 202, JSON.stringify(created.body));
        const createJob = SimJobViewV5Schema.parse(created.body);
        assert.equal(createJob.kind, 'create');
        await waitFor(
          () =>
            sim.statusV5().job?.jobId === createJob.jobId &&
            sim.statusV5().job?.state !== 'running',
          150_000,
        );
        const createdJob = sim.statusV5().job;
        assert.equal(createdJob?.state, 'succeeded', JSON.stringify(createdJob?.error));
        assert.ok(createdJob?.result?.kind === 'create');
        assert.equal(createdJob.result.year, year);
        proxyElectionId = createdJob.result.electionId;

        // Start next year (it closes the open election first).
        const next = await call('POST', SIM_PATHS.nextYear, {
          visitor: V.wizard,
          body: { year: year + 1, confirm: true },
        });
        assert.equal(next.status, 202, JSON.stringify(next.body));
        const nextJob = SimJobViewV5Schema.parse(next.body);
        assert.equal(nextJob.kind, 'next_year');
        await waitFor(
          () =>
            sim.statusV5().job?.jobId === nextJob.jobId && sim.statusV5().job?.state !== 'running',
          150_000,
        );
        const moved = sim.statusV5().job;
        assert.equal(moved?.state, 'succeeded', JSON.stringify(moved?.error));
        assert.ok(moved?.result?.kind === 'next_year');
        assert.equal(moved.result.year, year + 1);
        assert.equal(moved.result.followers.current, moved.result.followers.total);
        const after = SimStatusV5Schema.parse(
          (await call('GET', SIM_PATHS.statusV5, { visitor: V.wizard })).body,
        );
        assert.equal(after.year.current, year + 1);
        assert.ok(after.voters.every((v) => v.registered === 0));

        // The deployed site's documents (v3, v4) are unchanged and still parse.
        const { status } = await simStatus(V.wizard);
        assert.equal(status.job, null, 'a next_year job is not shown to the old site');
        const v3 = await call('GET', SIM_PATHS.status, { visitor: V.wizard });
        assert.equal(v3.status, 200);
        SimStatusV3Schema.parse(v3.body);
      },
    );

    it(
      'Phase 5b through the proxy: status v6, cheat and count refusals, one cheat, the count routes',
      { timeout: 120_000 },
      async () => {
        assert.ok(proxyElectionId, 'the Phase 5a test ran');
        const v6res = await call('GET', SIM_PATHS.statusV6, { visitor: V.cheater });
        assert.equal(v6res.status, 200, JSON.stringify(v6res.body));
        assert.equal(v6res.headers.get('access-control-allow-origin'), PROD_ORIGIN);
        const v6 = SimStatusV6Schema.parse(v6res.body);
        assert.equal(v6.mode, 'public');
        assert.equal(v6.cheat.available, true);
        assert.ok(v6.limits);
        assert.equal(v6.limits.cheatMaxBallots, 50);
        assert.equal(v6.limits.cheatsPerElection, 10);

        // Refusals before any job, with CORS for the production origin.
        for (const [path, body] of [
          [
            SIM_PATHS.cheat,
            { electionId: 'sim-nope', method: 'toss', countyId: 'pine', optionId: null, count: 1 },
          ],
          [SIM_PATHS.count, { electionId: 'sim-nope', lyingTrustee: null }],
        ] as const) {
          const refused = await call('POST', path, { visitor: V.cheater, body });
          assert.equal(refused.status, 400, JSON.stringify(refused.body));
          assert.equal(errorOf(refused), 'unknown_election');
          assert.equal(refused.headers.get('access-control-allow-origin'), PROD_ORIGIN);
        }

        // One simulated cheat (N=1) on the CLOSED election: the insider writes pine's database.
        const before = await call(
          'GET',
          `/api/county/pine/reconcile/summary?election=${proxyElectionId}`,
          { visitor: V.cheater },
        );
        assert.equal(before.status, 200, JSON.stringify(before.body));
        const rosterBefore = ReconcileSummarySchema.parse(before.body).counties.find(
          (x) => x.snapshot.countyId === 'pine',
        )?.rosterAliases;
        assert.ok(rosterBefore !== undefined);
        const started = await call('POST', SIM_PATHS.cheat, {
          visitor: V.cheater,
          body: {
            electionId: proxyElectionId,
            method: 'stuff',
            countyId: 'pine',
            optionId: 'rivers',
            count: 1,
          },
        });
        assert.equal(started.status, 202, JSON.stringify(started.body));
        const job = SimJobViewV6Schema.parse(started.body);
        assert.equal(job.kind, 'cheat');
        await waitFor(
          () => sim.statusV6().job?.jobId === job.jobId && sim.statusV6().job?.state !== 'running',
          60_000,
        );
        const done = sim.statusV6().job;
        assert.equal(done?.state, 'succeeded', JSON.stringify(done?.error));
        assert.ok(done?.result?.kind === 'cheat');
        assert.deepEqual([done.result.tierId, done.result.affected], ['pine', 1]);
        const after = await call(
          'GET',
          `/api/county/pine/reconcile/summary?election=${proxyElectionId}`,
          { visitor: V.cheater },
        );
        assert.equal(
          ReconcileSummarySchema.parse(after.body).counties.find(
            (x) => x.snapshot.countyId === 'pine',
          )?.rosterAliases,
          rosterBefore + 1,
        );
        const listed = SimStatusV6Schema.parse(
          (await call('GET', SIM_PATHS.statusV6, { visitor: V.cheater })).body,
        ).elections.find((e) => e.electionId === proxyElectionId);
        assert.deepEqual(
          listed?.cheats.map((x) => [x.method, x.countyId, x.requested]),
          [['stuff', 'pine', 1]],
        );

        // The count's public routes answer through the proxy (the count has not started).
        const view = await call('GET', `/api/federal/elections/${proxyElectionId}/count`, {
          visitor: V.cheater,
        });
        assert.equal(view.status, 200, JSON.stringify(view.body));
        assert.equal(view.headers.get('access-control-allow-origin'), PROD_ORIGIN);
        const count = CountViewSchema.parse(view.body);
        assert.equal(count.state, 'CLOSED');
        assert.equal(count.basis, null);
        const results = await call('GET', `/api/county/pine/results?election=${proxyElectionId}`, {
          visitor: V.cheater,
        });
        assert.equal(results.status, 200, JSON.stringify(results.body));
        const pine = TierResultsSchema.parse(results.body);
        assert.deepEqual([pine.tier, pine.state, pine.basis.status], ['pine', 'CLOSED', 'none']);

        // The deployed site's documents still parse; the cheat job is no job there.
        const v5 = SimStatusV5Schema.parse(
          (await call('GET', SIM_PATHS.statusV5, { visitor: V.cheater })).body,
        );
        assert.equal(v5.job, null);
        assert.equal(JSON.stringify(v5).includes('"cheats"'), false);
        const { status } = await simStatus(V.cheater);
        assert.equal(status.job, null);
        SimStatusV3Schema.parse((await call('GET', SIM_PATHS.status, { visitor: V.cheater })).body);
      },
    );

    it('the proxy refuses unknown paths, traversal, oversized bodies, no client address, PUT', async () => {
      const unknown = await call('GET', '/api/nowhere');
      assert.equal(unknown.status, 404);
      assert.equal(errorOf(unknown), 'not_found');
      assert.equal(unknown.headers.get('access-control-allow-origin'), PROD_ORIGIN);
      const unknownCounty = await call('GET', '/api/county/atlantis/health');
      assert.equal(unknownCounty.status, 404);

      const visitorHeaders = {
        origin: PROD_ORIGIN,
        'cf-connecting-ip': visitorIp(V.stranger),
      };
      const traversal = await rawCall(
        'GET',
        '/api/county/pine/../federal/elections',
        visitorHeaders,
      );
      assert.equal(traversal.status, 400);
      assert.equal(errorOf(traversal), 'bad_request');

      const big = Buffer.alloc(300 * 1024, 0x61);
      const tooLarge = await rawCall(
        'POST',
        '/api/county/pine/applications',
        { ...visitorHeaders, 'content-type': 'application/json' },
        big,
      );
      assert.equal(tooLarge.status, 413);
      assert.equal(errorOf(tooLarge), 'payload_too_large');

      const noIp = await call('GET', '/api/federal/elections', { visitor: null });
      assert.equal(noIp.status, 400);
      assert.equal(errorOf(noIp), 'client_ip_required');
      const noIpSim = await call('GET', SIM_PATHS.status, { visitor: null });
      assert.equal(noIpSim.status, 400);
      assert.equal(errorOf(noIpSim), 'client_ip_required');

      const put = await call('PUT', '/api/federal/elections');
      assert.equal(put.status, 405);
      assert.equal(errorOf(put), 'method_not_allowed');

      // Refusals are logged with a client tag, never the address.
      assert.ok(proxyLogs.some((l) => l.startsWith('[proxy] 404 not_found GET /api/nowhere')));
      assert.ok(proxyLogs.some((l) => l.startsWith('[proxy] 413 payload_too_large POST')));
    });

    it('no code, token or client address in the proxy log, the simulator log or stdout', async () => {
      assert.ok(secrets.length >= 10, String(secrets.length));
      assert.ok(proxyLogs.length > 3);
      assert.ok(simLogs.length > 5);
      const texts = [proxyLogs.join('\n'), simLogs.join('\n'), captured.join('')];
      for (const text of texts) {
        for (const secret of secrets) {
          assert.equal(text.includes(secret), false, 'a code or token reached a log');
        }
        for (const n of Object.values(V)) {
          assert.equal(text.includes(visitorIp(n)), false, 'a client address reached a log');
        }
        assert.equal(/bearer\s/i.test(text), false, 'an Authorization value reached a log');
        // Visitors' free text (an election title, team names) never reaches a log either.
        for (const word of ['Proxy Test Election', 'Team North', 'Team South']) {
          assert.equal(text.includes(word), false, `${word} reached a log`);
        }
        assert.equal(/postgres(ql)?:\/\//.test(text), false, 'a database URL reached a log');
      }
      for (const line of proxyLogs) assert.ok(line.startsWith('[proxy] '), line);
    });
  },
);
