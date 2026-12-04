// Phase 5a end to end (spec 12.5): per-year registration, "Start next year" and elections with
// their own name and team names, across all six fixture tiers in this process with their real
// service options. The shared clock is pinned in June 2026, so the years are fixed (2026, then 2027
// and 2028 through federal's signed year records), whatever the real calendar says. Harbor runs with
// DEMO_YEAR_ENABLED off (tierEnv), every other tier with it on.
//  1. register for 2026 -> the same details again are "already registered" -> vote (three
//     confirmations); the old site's calls (no registrationYear) keep working;
//  2. S10: cross-state duplicates are still caught within a year;
//  3. Start next year (federal, as the election admin): refused while an election is OPEN and for
//     any year but the next; stale years: a county that has not applied the record answers 503
//     year_not_current, a passed-year application is rejected registration_year_passed, a state
//     behind its county answers 503 and the county's loop completes the registration later;
//  4. in a 2027 election the 2026 registration gets no alias and no voting key (403
//     not_registered, so nothing in the roster and no cast); renewal keeps the same account and the
//     same login passkey (no code) and then votes;
//  5. renamed teams: bad labels refused at create; a renamed election is stored as a version 2
//     manifest by every follower, passes the browser-side check and trustee:check, and the voting
//     client shows the new names;
//  6. a stub federal: forged, tampered, replayed, lower-year, too-far-ahead and conflicting year
//     records are refused by every state and county (and every record by the flag-off county); a
//     signed v2 manifest with a duplicate label is refused by every follower;
//  7. federal's fingerprints of one person differ in 2026, 2027 and 2028 and never flag each other;
//  8. no election name or team name in any tier's log.
// Only ever runs on the throwaway `npm test` cluster.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { generateTrusteeKey } from '@vs/crypto/ballot';
import {
  buildDemoYearRecord,
  manifestExpectations,
  manifestHash,
  signDemoYearRecord,
  signManifest,
  verifyDemoYearRecord,
  verifySignedManifest,
  type TaggedSigner,
} from '@vs/crypto/election';
import { layoutOfCounty, moverIdentity, regularIdentity } from '@vs/identities';
import { createBoardStore, createPool, createTierContext, parseServerEnv } from '@vs/server-core';
import {
  runDemoYearSync,
  runElectionSync,
  type DemoYearSyncReport,
  type ElectionSyncReport,
} from '@vs/server-core/lifecycle';
import {
  ApplicationCreatedSchema,
  ApplicationRegistrationViewSchema,
  ApplicationStatusViewSchema,
  BoardPageSchema,
  DEMO_YEAR_STATUS_FORMAT,
  DemoYearStatusSchema,
  ElectionDetailSchema,
  ElectionListSchema,
  getTier,
  listTrustees,
  LoginOptionsResponseSchema,
  LoginVerifyResponseSchema,
  matchManifestTemplate,
  PasskeyRegisterOptionsResponseSchema,
  PasskeyRegisterVerifyResponseSchema,
  RegistrarActionResponseSchema,
  RosterPageSchema,
  TierCountsSchema,
  TierElectionStatusSchema,
  TrusteePublicKeySchema,
  VoterRegistrationsViewSchema,
  VoterRegistrationViewSchema,
  type ApplicationCreated,
  type ApplicationRegistrationView,
  type BoardEntryWire,
  type DemoYearStatus,
  type ElectionDetail,
  type ElectionList,
  type ElectionManifest,
  type IdentityInput,
  type OptionLabelRef,
  type RegistrarActionResponse,
  type RegistrationResponseJson,
  type SignedDemoYearRecord,
  type SignedManifest,
} from '@vs/shared';
import { computeFingerprint } from '@vs/state/extension';
import { demoDb, superuserUrlFor, underHarness } from '@vs/test-harness/env';
import { runCheckManifest, runKeygen } from '@vs/trustee';
import { VirtualAuthenticator } from '@vs/virtual-authenticator';
import {
  castToAllTiers,
  createVotingKey,
  loadBallotContext,
  prepareBallot,
  buildCastRequest,
  castChallengeFor,
  TIER_ROLES,
  type BallotContext,
  type RetrySchedule,
  type VotingClientEnv,
} from '@vs/voting-client';
import {
  plainIdentity,
  RP_ID,
  startCluster,
  WEB_ORIGIN,
  type E2eCluster,
  type HttpResult,
} from '../src/harness.js';

type CreationOptions = Parameters<VirtualAuthenticator['createCredential']>[0];
type RequestOptions = Parameters<VirtualAuthenticator['getAssertion']>[0];

// June 2026 in America/Chicago: far from either January 1st.
const START_AT = new Date('2026-06-15T17:00:00.000Z');
const Y = 2026;
const ALL_TIERS = ['federal', 'aurora', 'borealis', 'pine', 'cedar', 'harbor'] as const;
const FOLLOWERS = ['aurora', 'borealis', 'pine', 'cedar', 'harbor'] as const;
const YEAR_FOLLOWERS = ['aurora', 'borealis', 'pine', 'cedar'] as const; // flag on
const FLAG_OFF = 'harbor';
const DAY = 86_400_000;
const E26 = 'e2e-year-2026';
const E27 = 'e2e-year-2027';
const RENAMED = 'e2e-year-renamed';
const BAD_LABELS = 'e2e-year-bad-labels';
const RENAMED_TITLE = 'Riverside Presidential Election 2027';
const RENAMED_LABELS: OptionLabelRef[] = [
  { contestId: 'president', optionId: 'rivers', label: 'Team Crimson Kestrel' },
  { contestId: 'president', optionId: 'summit', label: 'Team Azure Heron' },
  { contestId: 'president', optionId: 'vale', label: 'Team Jade Osprey' },
];
const VALE_REF = { contestId: 'president', optionId: 'vale' };
const FAST_RETRY: RetrySchedule = {
  delaysMs: [100, 200, 400],
  maxAttempts: 4,
  maxRetryAfterMs: 1_000,
  timeoutMs: 15_000,
};

let c: E2eCluster;
let adminToken = '';
const logLines: string[] = [];
const registrarTokens = new Map<string, string>();

// ---- small helpers ----

function expectError(res: HttpResult, status: number, error: string): void {
  assert.equal(
    res.status,
    status,
    `expected ${status} ${error}, got ${res.status} ${JSON.stringify(res.body)}`,
  );
  assert.equal((res.body as { error?: string }).error, error, JSON.stringify(res.body));
}

function expectOk(res: HttpResult, status = 200): void {
  assert.equal(res.status, status, JSON.stringify(res.body));
}

function newAuthenticator(): VirtualAuthenticator {
  return new VirtualAuthenticator({ origin: WEB_ORIGIN, rpId: RP_ID });
}

function env(): VotingClientEnv {
  return {
    cfg: c.cfg,
    tierUrl: (id) => c.baseUrl(id),
    fetch: (url, init) => fetch(url, init),
    headers: { origin: WEB_ORIGIN },
  };
}

async function enroll(tierId: string, va: VirtualAuthenticator, code: string): Promise<string> {
  const optionsRes = await c.request(tierId, 'POST', '/passkeys/register/options', {
    body: { enrollmentCode: code },
  });
  expectOk(optionsRes);
  const options = PasskeyRegisterOptionsResponseSchema.parse(optionsRes.body);
  const verifyRes = await c.request(tierId, 'POST', '/passkeys/register/verify', {
    body: {
      challengeId: options.challengeId,
      response: va.createCredential(options.options as unknown as CreationOptions),
    },
  });
  expectOk(verifyRes);
  return PasskeyRegisterVerifyResponseSchema.parse(verifyRes.body).role;
}

async function login(tierId: string, va: VirtualAuthenticator): Promise<string> {
  const optionsRes = await c.request(tierId, 'POST', '/login/options', { body: {} });
  expectOk(optionsRes);
  const options = LoginOptionsResponseSchema.parse(optionsRes.body);
  const res = await c.request(tierId, 'POST', '/login/verify', {
    body: {
      challengeId: options.challengeId,
      response: va.getAssertion(options.options as unknown as RequestOptions),
    },
  });
  expectOk(res);
  return LoginVerifyResponseSchema.parse(res.body).token;
}

function admin(path: string, body: unknown = {}): Promise<HttpResult> {
  return c.request('federal', 'POST', path, { body, token: adminToken });
}

async function adminOk(path: string, body: unknown = {}, status = 200): Promise<ElectionDetail> {
  const res = await admin(path, body);
  expectOk(res, status);
  return ElectionDetailSchema.parse(res.body);
}

async function registrarToken(countyId: string): Promise<string> {
  const known = registrarTokens.get(countyId);
  if (known !== undefined) return known;
  const { code } = await c.bootstrapRegistrar(countyId);
  const va = newAuthenticator();
  assert.equal(await enroll(countyId, va, code), 'registrar');
  const token = await login(countyId, va);
  registrarTokens.set(countyId, token);
  return token;
}

async function runFollowers(ids: readonly string[] = FOLLOWERS): Promise<void> {
  for (const id of ids) await c.tier(id).runOnce();
}

async function demoYearAt(tierId: string): Promise<DemoYearStatus> {
  const res = await c.request(tierId, 'GET', '/demo-year');
  expectOk(res);
  const view = DemoYearStatusSchema.parse(res.body);
  assert.equal(view.tier, tierId);
  return view;
}

async function boardEntries(tierId: string): Promise<BoardEntryWire[]> {
  const out: BoardEntryWire[] = [];
  let after = 0;
  for (;;) {
    const res = await c.request(tierId, 'GET', `/board?after=${after}&limit=500`);
    expectOk(res);
    const page = BoardPageSchema.parse(res.body);
    out.push(...page.entries);
    const last = page.entries.at(-1);
    if (last === undefined || page.entries.length < 500) return out;
    after = last.seq;
  }
}

async function tierState(tierId: string, electionId: string) {
  const res = await c.request(tierId, 'GET', `/election-status/${electionId}`);
  expectOk(res);
  return TierElectionStatusSchema.parse(res.body);
}

async function federalDetail(electionId: string): Promise<ElectionDetail> {
  const res = await c.request('federal', 'GET', `/elections/${electionId}`);
  expectOk(res);
  return ElectionDetailSchema.parse(res.body);
}

/** Create (optionally named and relabelled), key ceremony, finalize, open; every follower applies. */
async function openElection(
  electionId: string,
  extra: Record<string, unknown> = {},
): Promise<ElectionDetail> {
  await adminOk('/elections', { electionId, ...extra }, 201);
  await adminOk(`/elections/${electionId}/start-ceremony`);
  for (const t of listTrustees(c.cfg)) {
    await adminOk(
      `/elections/${electionId}/trustees`,
      generateTrusteeKey(electionId, t.id).json,
      201,
    );
  }
  await adminOk(
    `/elections/${electionId}/finalize`,
    {
      opensAt: c.clock.now().toISOString(),
      closesAt: new Date(c.clock.now().getTime() + DAY).toISOString(),
    },
    201,
  );
  const opened = await adminOk(`/elections/${electionId}/open`);
  await runFollowers();
  for (const id of ALL_TIERS) assert.equal((await tierState(id, electionId)).state, 'OPEN', id);
  return opened;
}

async function closeElection(electionId: string): Promise<void> {
  await adminOk(`/elections/${electionId}/close`, { confirm: true });
  await runFollowers();
  for (const id of ALL_TIERS) assert.equal((await tierState(id, electionId)).state, 'CLOSED', id);
}

// ---- registration ----

function pineIdentity(index: number): IdentityInput {
  return plainIdentity(regularIdentity(layoutOfCounty(c.cfg, 'pine'), 'pine', index));
}

async function apply(
  countyId: string,
  identity: IdentityInput,
  registrationYear?: number,
): Promise<HttpResult> {
  return c.request(countyId, 'POST', '/applications', {
    body: {
      countyId,
      identity,
      ...(registrationYear !== undefined ? { registrationYear } : {}),
    },
  });
}

async function applyOk(
  countyId: string,
  identity: IdentityInput,
  registrationYear?: number,
): Promise<ApplicationCreated> {
  const res = await apply(countyId, identity, registrationYear);
  expectOk(res, 201);
  return ApplicationCreatedSchema.parse(res.body);
}

async function approve(countyId: string, applicationId: string): Promise<RegistrarActionResponse> {
  const res = await c.request(
    countyId,
    'POST',
    `/registrar/applications/${applicationId}/approve`,
    {
      body: {},
      token: await registrarToken(countyId),
    },
  );
  expectOk(res);
  return RegistrarActionResponseSchema.parse(res.body);
}

async function registrationView(
  countyId: string,
  app: ApplicationCreated,
): Promise<ApplicationRegistrationView> {
  const res = await c.request(countyId, 'GET', `/applications/${app.applicationId}/registration`, {
    token: app.statusToken,
  });
  expectOk(res);
  return ApplicationRegistrationViewSchema.parse(res.body);
}

/** The voter followed across years: one login passkey, a statewide id per year. */
interface Voter {
  countyId: string;
  identity: IdentityInput;
  loginVa: VirtualAuthenticator;
  voteVa: VirtualAuthenticator;
  statewideIds: Map<number, string>;
  principalId: string;
}

async function vote(v: Voter, electionId: string, pick: number): Promise<void> {
  const token = await login(v.countyId, v.loginVa);
  const who = { countyId: v.countyId, electionId, token };
  // The ballot context first: GET /me/ballot issues the alias the voting key belongs to.
  const ctx: BallotContext = await loadBallotContext(env(), who);
  const created = await createVotingKey(env(), {
    ...who,
    create: async (options) =>
      v.voteVa.createCredential(
        options as unknown as CreationOptions,
      ) as unknown as RegistrationResponseJson,
  });
  assert.equal(created.ready, true);
  const choices: Record<string, string> = {};
  for (const contest of ctx.contests) {
    choices[contest.contestId] = contest.options[pick % contest.options.length]!.optionId;
  }
  const prepared = prepareBallot(ctx, { seq: ctx.nextSeq, choices });
  const r = v.voteVa.signChallenge(castChallengeFor(prepared), {
    rpId: RP_ID,
    credentialId: created.credentialId,
  });
  const outcome = await castToAllTiers(
    env(),
    buildCastRequest(prepared, {
      credentialId: r.id,
      authenticatorData: r.response.authenticatorData,
      clientDataJSON: r.response.clientDataJSON,
      signature: r.response.signature,
    }),
    { schedule: FAST_RETRY },
  );
  for (const role of TIER_ROLES) {
    assert.equal(outcome.lines[role].state, 'confirmed', `${role}: ${JSON.stringify(outcome)}`);
  }
  assert.equal(outcome.allConfirmed, true);
}

async function registeredCount(countyId: string, year: number): Promise<number> {
  const rows = await c.sql<{ n: string }>(
    countyId,
    "SELECT count(*) AS n FROM applications WHERE status = 'registered' AND registration_year = $1",
    [year],
  );
  return Number(rows[0]?.n);
}

async function countsRegistered(
  tierId: string,
  electionId: string,
  countyId: string,
): Promise<number | null> {
  const res = await c.request(tierId, 'GET', `/counts?election=${electionId}`);
  expectOk(res);
  const counts = TierCountsSchema.parse(res.body);
  return counts.counties.find((x) => x.countyId === countyId)?.registeredVoters ?? null;
}

// ---- the stub federal ----

interface StubState {
  demoYear: unknown;
  list: ElectionList;
  details: Map<string, unknown>;
  requests: number;
}

function startStub(port: number, state: StubState): Promise<Server> {
  const server = createServer((req, res) => {
    state.requests++;
    const path = (req.url ?? '').split('?')[0] ?? '';
    let body: unknown = null;
    if (req.method === 'GET' && path === '/demo-year') body = state.demoYear;
    else if (req.method === 'GET' && path === '/elections') body = state.list;
    else if (req.method === 'GET' && path.startsWith('/elections/')) {
      body = state.details.get(decodeURIComponent(path.slice('/elections/'.length))) ?? null;
    }
    if (body === null) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found', message: 'stub' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

function stopStub(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

/** A follower's follow pass through the library itself, on its demo database (reasons visible). */
async function probe(
  tierId: string,
  demoYearEnabled: boolean,
): Promise<{
  demoYear: () => Promise<DemoYearSyncReport>;
  elections: () => Promise<ElectionSyncReport>;
  close: () => Promise<void>;
}> {
  const url = superuserUrlFor(demoDb(tierId).database);
  const pool = createPool(url, 1);
  const identity = await c.identity(tierId);
  const ctx = createTierContext({
    tier: getTier(c.cfg, tierId),
    jurisdictions: c.cfg,
    identity,
    pool,
    board: createBoardStore(identity),
    env: parseServerEnv({
      TIER_ID: tierId,
      DATABASE_URL: url,
      VS_KEYS_DIR: c.keysDir,
      DEMO_YEAR_ENABLED: demoYearEnabled ? 'true' : 'false',
    }),
    peerBaseUrl: (id) => c.baseUrl(id),
    now: c.clock.now,
  });
  return {
    demoYear: () => runDemoYearSync({ ctx, peers: ctx.peers }),
    elections: () => runElectionSync({ ctx, peers: ctx.peers }),
    close: () => pool.end(),
  };
}

// ---- shared state between the numbered tests ----

let voter: Voter; // pine, registered in 2026, renewed in 2027 and 2028
let record2027: SignedDemoYearRecord;
let renamed: ElectionDetail;
let lateApp: ApplicationCreated; // applied for 2027 while aurora was still in 2026

describe(
  'Phase 5a per-year registration, Start next year and renamed teams end to end',
  { skip: underHarness() ? false : 'npm test only' },
  () => {
    before(
      async () => {
        c = await startCluster({
          startAt: START_AT,
          env: { DEMO_YEAR_ENABLED: 'true', LOG_LEVEL: 'debug' },
          tierEnv: { [FLAG_OFF]: { DEMO_YEAR_ENABLED: 'false' } },
          logSink: (text) => logLines.push(text),
        });
      },
      { timeout: 120_000 },
    );
    after(async () => {
      await c?.close();
    });

    test('0. every tier reports the 2026 calendar year and no year record; the admin signs in', async () => {
      for (const id of ALL_TIERS) {
        const view = await demoYearAt(id);
        assert.equal(view.format, DEMO_YEAR_STATUS_FORMAT);
        assert.equal(view.enabled, id !== FLAG_OFF, id);
        assert.equal(view.calendarYear, Y, id);
        assert.equal(view.currentYear, Y, id);
        assert.deepEqual(view.records, [], id);
      }
      const { code } = await c.bootstrapAdmin();
      const va = newAuthenticator();
      assert.equal(await enroll('federal', va, code), 'admin');
      adminToken = await login('federal', va);
    });

    test(
      '1. register for 2026, "already registered" on a second try, then vote; the old site still works',
      { timeout: 120_000 },
      async () => {
        const identity = pineIdentity(1);
        const app = await applyOk('pine', identity, Y);
        const submitted = await registrationView('pine', app);
        assert.equal(submitted.registrationYear, Y);
        assert.equal(submitted.status, 'submitted');
        assert.equal(submitted.account, null);
        assert.equal(submitted.passkeyEnrolled, null);

        const approved = await approve('pine', app.applicationId);
        assert.equal(approved.application.status, 'registered');
        assert.ok(approved.enrollmentCode);
        assert.equal(approved.enrollmentCode.purpose, 'initial');
        const statewideId = approved.application.statewideId;
        assert.ok(statewideId);
        const fresh = await registrationView('pine', app);
        assert.equal(fresh.account, 'new');
        assert.equal(fresh.passkeyEnrolled, false);
        const loginVa = newAuthenticator();
        assert.equal(await enroll('pine', loginVa, approved.enrollmentCode.code), 'voter');
        assert.equal((await registrationView('pine', app)).passkeyEnrolled, true);
        // No PII and no account id in the view.
        assert.deepEqual(Object.keys(fresh).sort(), [
          'account',
          'applicationId',
          'countyId',
          'format',
          'passkeyEnrolled',
          'reason',
          'registrationYear',
          'status',
          'submittedAt',
          'updatedAt',
        ]);
        const rows = await c.sql<{ principal_id: string }>(
          'pine',
          'SELECT principal_id FROM applications WHERE id = $1',
          [app.applicationId],
        );
        voter = {
          countyId: 'pine',
          identity,
          loginVa,
          voteVa: newAuthenticator(),
          statewideIds: new Map([[Y, statewideId]]),
          principalId: rows[0]!.principal_id,
        };

        // The same details again in the same year: "already registered" (detected at the state).
        const again = await applyOk('pine', identity, Y);
        const second = await approve('pine', again.applicationId);
        assert.equal(second.application.status, 'rejected');
        assert.equal(second.application.reason, 'already_registered');
        assert.equal(second.enrollmentCode, null);
        const againView = await registrationView('pine', again);
        assert.equal(againView.status, 'rejected');
        assert.equal(againView.reason, 'already_registered');
        assert.equal(againView.account, null);

        // A 2026 election (a version 2 manifest with year 2026): the 2026 registration votes.
        const opened = await openElection(E26);
        assert.equal(opened.manifest?.manifest.version, 2);
        assert.equal(
          opened.manifest?.manifest.version === 2 ? opened.manifest.manifest.year : null,
          Y,
        );
        await vote(voter, E26, 0);

        // The deployed (old) site: no registrationYear, the unchanged views and schemas.
        const oldSite = await applyOk('pine', pineIdentity(2));
        const status = await c.request(
          'pine',
          'GET',
          `/applications/${oldSite.applicationId}/status`,
          { token: oldSite.statusToken },
        );
        expectOk(status);
        assert.equal(ApplicationStatusViewSchema.parse(status.body).status, 'submitted');
        assert.equal((await registrationView('pine', oldSite)).registrationYear, Y);
        const oldApproved = await approve('pine', oldSite.applicationId);
        assert.ok(oldApproved.enrollmentCode);
        const oldVa = newAuthenticator();
        await enroll('pine', oldVa, oldApproved.enrollmentCode.code);
        const token = await login('pine', oldVa);
        const mine = await c.request('pine', 'GET', '/voter/registration', { token });
        expectOk(mine);
        assert.equal(VoterRegistrationViewSchema.parse(mine.body).status, 'registered');
        const list = await c.request('federal', 'GET', '/elections');
        expectOk(list);
        assert.ok(ElectionListSchema.parse(list.body).elections.some((e) => e.electionId === E26));
        // Registered voters in /counts (county and state; federal holds none) are the election's
        // year's.
        for (const tierId of ['pine', 'aurora']) {
          assert.equal(
            await countsRegistered(tierId, E26, 'pine'),
            await registeredCount('pine', Y),
          );
        }
      },
    );

    test('2. S10 per year: a cross-state double registration in one year is still flagged', async () => {
      const atPine = plainIdentity(moverIdentity(layoutOfCounty(c.cfg, 'pine'), 0));
      const atHarbor = plainIdentity(moverIdentity(layoutOfCounty(c.cfg, 'harbor'), 0));
      const pineApp = await applyOk('pine', atPine, Y);
      const pineResult = await approve('pine', pineApp.applicationId);
      assert.equal(pineResult.application.status, 'registered');
      const harborApp = await applyOk('harbor', atHarbor, Y);
      const harborResult = await approve('harbor', harborApp.applicationId);
      assert.equal(harborResult.application.status, 'pending_review');
      assert.equal(harborResult.application.reason, 'cross_state_match');
      const flags = await c.sql<{ state_id: string; matched_state_id: string }>(
        'federal',
        `SELECT state_id, matched_state_id FROM fingerprint_flags
          WHERE statewide_id = ANY($1) ORDER BY state_id`,
        [[pineResult.application.statewideId, harborResult.application.statewideId]],
      );
      assert.deepEqual(flags, [
        { state_id: 'aurora', matched_state_id: 'borealis' },
        { state_id: 'borealis', matched_state_id: 'aurora' },
      ]);
      const years = await c.sql<{ registration_year: number }>(
        'federal',
        'SELECT DISTINCT registration_year FROM fingerprints WHERE statewide_id = ANY($1)',
        [[pineResult.application.statewideId, harborResult.application.statewideId]],
      );
      assert.deepEqual(years, [{ registration_year: Y }]);
    });

    test(
      '3. Start next year: refusals, then 2027 everywhere it is enabled; stale years are refused',
      { timeout: 120_000 },
      async () => {
        // Refused while an election is OPEN, and for any year but the next.
        expectError(
          await admin('/demo-year', { year: Y + 1, confirm: true }),
          409,
          'election_open',
        );
        await closeElection(E26);
        expectError(
          await admin('/demo-year', { year: Y, confirm: true }),
          409,
          'demo_year_not_next',
        );
        expectError(
          await admin('/demo-year', { year: Y + 2, confirm: true }),
          409,
          'demo_year_not_next',
        );
        expectError(await admin('/demo-year', { year: Y + 1 }), 400, 'bad_request');
        expectError(
          await c.request('federal', 'POST', '/demo-year', {
            body: { year: Y + 1, confirm: true },
          }),
          401,
          'unauthenticated',
        );

        const started = await admin('/demo-year', { year: Y + 1, confirm: true });
        expectOk(started, 201);
        const federalView = DemoYearStatusSchema.parse(started.body);
        assert.equal(federalView.currentYear, Y + 1);
        assert.equal(federalView.records.length, 1);
        record2027 = federalView.records[0]!;
        assert.equal(record2027.record.year, Y + 1);
        assert.ok(verifyDemoYearRecord(record2027, c.cfg.federal.publicKey!).ok);
        const actions = await c.sql('federal', 'SELECT year FROM demo_year_actions');
        assert.deepEqual(actions, [{ year: Y + 1 }]);

        // Before any follower has applied the record: a county answers an application for 2027
        // with 503 year_not_current (retryable); the old site (no year) gets a 2026 application.
        expectError(await apply('pine', pineIdentity(3), Y + 1), 503, 'year_not_current');
        const stale = await applyOk('pine', pineIdentity(3));
        assert.equal((await registrationView('pine', stale)).registrationYear, Y);

        // Pine applies the record; aurora (its state) has not yet.
        await c.tier('pine').runOnce();
        assert.equal((await demoYearAt('pine')).currentYear, Y + 1);
        assert.equal((await demoYearAt('aurora')).currentYear, Y);
        // An application of the passed year is rejected (attributed to the registrar), no DMV.
        const rejected = await approve('pine', stale.applicationId);
        assert.equal(rejected.application.status, 'rejected');
        assert.equal(rejected.application.reason, 'registration_year_passed');
        assert.equal(rejected.stateContacted, false);
        expectError(await apply('pine', pineIdentity(3), Y), 409, 'registration_year_passed');
        // A 2027 application while the state is still in 2026: the state answers 503, the
        // application stays approved, and the county's loop completes it once the state moves.
        lateApp = await applyOk('pine', pineIdentity(4), Y + 1);
        const waiting = await approve('pine', lateApp.applicationId);
        assert.equal(waiting.application.status, 'approved');
        assert.equal(waiting.stateContacted, false);
        await runFollowers(['aurora', 'borealis', 'cedar', 'harbor']);
        for (let pass = 0; pass < 4; pass++) {
          if ((await registrationView('pine', lateApp)).status === 'registered') break;
          await c.tier('aurora').runOnce();
          await c.tier('pine').runOnce();
        }
        const late = await registrationView('pine', lateApp);
        assert.equal(late.status, 'registered');
        assert.equal(late.registrationYear, Y + 1);
        assert.equal(late.account, 'new');

        // Every flag-on follower stored federal's record word for word with its board entry; the
        // flag-off county ignores it and stays in the calendar year.
        for (const id of YEAR_FOLLOWERS) {
          const view = await demoYearAt(id);
          assert.equal(view.enabled, true, id);
          assert.equal(view.currentYear, Y + 1, id);
          assert.deepEqual(view.records, [record2027], id);
          const entries = (await boardEntries(id)).filter((e) => e.entryType === 'demo_year');
          assert.deepEqual(
            entries.map((e) => e.body),
            [record2027],
            id,
          );
        }
        const off = await demoYearAt(FLAG_OFF);
        assert.equal(off.enabled, false);
        assert.equal(off.currentYear, Y);
        assert.deepEqual(off.records, []);
        assert.deepEqual(
          (await boardEntries(FLAG_OFF)).filter((e) => e.entryType === 'demo_year'),
          [],
        );
        assert.equal((await demoYearAt('federal')).currentYear, Y + 1);
      },
    );

    test(
      '4. a 2026 registration cannot vote in a 2027 election; renewal keeps the passkey, then votes',
      { timeout: 120_000 },
      async () => {
        const opened = await openElection(E27);
        assert.equal(
          opened.manifest?.manifest.version === 2 ? opened.manifest.manifest.year : null,
          Y + 1,
        );
        const token = await login('pine', voter.loginVa);
        const ballot = await c.request('pine', 'GET', `/me/ballot?election=${E27}`, { token });
        expectError(ballot, 403, 'not_registered');
        assert.match((ballot.body as { message?: string }).message ?? '', /2027/);
        expectError(
          await c.request('pine', 'POST', '/me/voting-key/options', {
            body: { electionId: E27 },
            token,
          }),
          403,
          'not_registered',
        );
        const verify = await c.request('pine', 'POST', '/me/voting-key/verify', {
          body: { challengeId: '00000000-0000-4000-8000-000000000001', response: {} },
          token,
        });
        assert.ok(verify.status >= 400 && verify.status < 500, JSON.stringify(verify.body));
        // So the county issued no alias and no voting key: nothing to cast with.
        for (const tierId of ['pine', 'aurora', 'federal']) {
          const res = await c.request(tierId, 'GET', `/roster?election=${E27}&county=pine`);
          expectOk(res);
          assert.deepEqual(RosterPageSchema.parse(res.body).aliases, [], tierId);
        }
        const links = await c.sql('pine', 'SELECT 1 FROM alias_links WHERE election_id = $1', [
          E27,
        ]);
        assert.equal(links.length, 0);

        // Renewal: the same details for 2027 link the same account; no code, the passkey stays.
        const renewal = await applyOk('pine', voter.identity, Y + 1);
        const renewed = await approve('pine', renewal.applicationId);
        assert.equal(renewed.application.status, 'registered');
        assert.equal(renewed.enrollmentCode, null, 'a renewal with a passkey gets no code');
        const statewideId = renewed.application.statewideId;
        assert.ok(statewideId);
        assert.notEqual(statewideId, voter.statewideIds.get(Y), 'a new statewide id every year');
        voter.statewideIds.set(Y + 1, statewideId);
        const view = await registrationView('pine', renewal);
        assert.equal(view.account, 'renewal');
        assert.equal(view.passkeyEnrolled, true);
        const principals = await c.sql<{ principal_id: string; registration_year: number }>(
          'pine',
          `SELECT principal_id, registration_year FROM applications
            WHERE licence_number = $1 AND status = 'registered' ORDER BY registration_year`,
          [voter.identity.licenceNumber],
        );
        assert.deepEqual(principals, [
          { principal_id: voter.principalId, registration_year: Y },
          { principal_id: voter.principalId, registration_year: Y + 1 },
        ]);

        const fresh = await login('pine', voter.loginVa); // the same login passkey
        const regs = await c.request('pine', 'GET', '/voter/registrations', { token: fresh });
        expectOk(regs);
        const parsed = VoterRegistrationsViewSchema.parse(regs.body);
        assert.equal(parsed.currentYear, Y + 1);
        assert.deepEqual(
          parsed.registrations
            .filter((r) => r.status === 'registered')
            .map((r) => r.registrationYear),
          [Y + 1, Y],
        );
        await vote(voter, E27, 1);
        assert.equal(
          await countsRegistered('pine', E27, 'pine'),
          await registeredCount('pine', Y + 1),
        );
        assert.equal(
          await countsRegistered('aurora', E27, 'pine'),
          await registeredCount('pine', Y + 1),
        );
        assert.equal(
          await countsRegistered('aurora', E26, 'pine'),
          await registeredCount('pine', Y),
        );
        assert.equal(await countsRegistered('federal', E27, 'pine'), null);
      },
    );

    test(
      '5. renamed teams: bad labels refused at create; every follower, the browser check and trustee:check accept the new names',
      { timeout: 120_000 },
      async () => {
        const bad: [string, Record<string, unknown>, number, string][] = [
          [
            '41 characters',
            {
              optionLabels: [{ contestId: 'president', optionId: 'rivers', label: 'x'.repeat(41) }],
            },
            400,
            'bad_request',
          ],
          [
            'a bidi override',
            {
              optionLabels: [{ contestId: 'president', optionId: 'rivers', label: 'Team ‮Red' }],
            },
            400,
            'bad_request',
          ],
          ['a name with a newline', { title: 'Two\nlines' }, 400, 'bad_request'],
          [
            "another option's label, other case",
            {
              optionLabels: [{ contestId: 'president', optionId: 'rivers', label: 'blair SUMMIT' }],
            },
            400,
            'duplicate_label',
          ],
          [
            'an optional option not on this ballot',
            { optionLabels: [{ contestId: 'president', optionId: 'vale', label: 'Team Vale' }] },
            400,
            'unknown_option_label',
          ],
        ];
        for (const [what, extra, status, error] of bad) {
          const res = await admin('/elections', { electionId: `${RENAMED}-bad`, ...extra });
          assert.equal(res.status, status, `${what}: ${JSON.stringify(res.body)}`);
          assert.equal((res.body as { error?: string }).error, error, what);
        }
        assert.equal(
          (await c.request('federal', 'GET', `/elections/${RENAMED}-bad`)).status,
          404,
          'nothing was created',
        );

        const created = await adminOk(
          '/elections',
          {
            electionId: RENAMED,
            includeOptional: [VALE_REF],
            title: RENAMED_TITLE,
            optionLabels: RENAMED_LABELS,
          },
          201,
        );
        assert.equal(created.title, RENAMED_TITLE);
        await adminOk(`/elections/${RENAMED}/start-ceremony`);
        const dir = await mkdtemp(join(tmpdir(), 'vs-e2e-year-trustees-'));
        try {
          const out: string[] = [];
          const err: string[] = [];
          const keygen = await runKeygen(
            ['--election', RENAMED, '--all', '--out', dir, '--config', c.configPath],
            (l) => out.push(l),
            (l) => err.push(l),
          );
          assert.equal(keygen, 0, err.join('\n'));
          for (const t of listTrustees(c.cfg)) {
            const pub = TrusteePublicKeySchema.parse(
              JSON.parse(await readFile(join(dir, `${t.id}.pub.json`), 'utf8')),
            );
            await adminOk(`/elections/${RENAMED}/trustees`, pub, 201);
          }
          const finalized = await adminOk(
            `/elections/${RENAMED}/finalize`,
            {
              opensAt: c.clock.now().toISOString(),
              closesAt: new Date(c.clock.now().getTime() + DAY).toISOString(),
            },
            201,
          );
          assert.ok(finalized.manifest);
          const m = finalized.manifest.manifest;
          assert.equal(m.version, 2);
          assert.equal(m.version === 2 ? m.year : null, Y + 1);
          assert.equal(m.title, RENAMED_TITLE);
          const president = m.contests.find((x) => x.contestId === 'president');
          assert.deepEqual(
            president?.options.map((o) => [o.optionId, o.label]),
            [
              ['rivers', 'Team Crimson Kestrel'],
              ['summit', 'Team Azure Heron'],
              ['meadow', 'Casey Meadow'],
              ['skip', 'Skip this contest'],
              ['vale', 'Team Jade Osprey'],
            ],
          );
          // The browser's check: the pinned federal key and the config template (labels free).
          const check = verifySignedManifest(
            finalized.manifest,
            manifestExpectations(c.cfg, RENAMED),
          );
          assert.ok(check.ok, JSON.stringify(check));
          assert.deepEqual(matchManifestTemplate(c.cfg.ballotTemplate.contests, m), {
            ok: true,
            includeOptional: [VALE_REF],
          });

          await runFollowers();
          for (const id of FOLLOWERS) {
            const stored = (await boardEntries(id)).filter(
              (e) =>
                e.entryType === 'manifest' &&
                (e.body as SignedManifest).manifest.electionId === RENAMED,
            );
            assert.equal(stored.length, 1, id);
            assert.deepEqual(stored[0]?.body, finalized.manifest, id);
            assert.equal((await tierState(id, RENAMED)).manifestHash, finalized.manifestHash, id);
          }
          // Every trustee's check passes (cross-checked at every follower).
          for (const t of listTrustees(c.cfg)) {
            const lines: string[] = [];
            const errs: string[] = [];
            const code = await runCheckManifest(
              [
                '--share',
                join(dir, `${t.id}.share.json`),
                '--federal',
                c.baseUrl('federal'),
                '--config',
                c.configPath,
              ],
              (l) => lines.push(l),
              (l) => errs.push(l),
            );
            assert.equal(code, 0, `${t.id}: ${errs.join('\n')}`);
          }
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
        renamed = await adminOk(`/elections/${RENAMED}/open`);
        await runFollowers();
        for (const id of ALL_TIERS) assert.equal((await tierState(id, RENAMED)).state, 'OPEN', id);
        const detail = await federalDetail(RENAMED);
        assert.equal(detail.title, RENAMED_TITLE);

        // The voting client (the website's library) shows the renamed teams to a 2027 voter.
        const token = await login('pine', voter.loginVa);
        const ctx = await loadBallotContext(env(), {
          countyId: 'pine',
          electionId: RENAMED,
          token,
        });
        assert.equal(ctx.title, RENAMED_TITLE);
        assert.deepEqual(
          ctx.contests.find((x) => x.contestId === 'president')?.options.map((o) => o.label),
          [
            'Team Crimson Kestrel',
            'Team Azure Heron',
            'Casey Meadow',
            'Skip this contest',
            'Team Jade Osprey',
          ],
        );
      },
    );

    test(
      '6. a stub federal: every bad year record and a duplicate-label manifest are refused by every follower',
      { timeout: 180_000 },
      async () => {
        // An election at KEY_CEREMONY (applied everywhere) for the bad manifest below.
        await adminOk('/elections', { electionId: BAD_LABELS }, 201);
        await adminOk(`/elections/${BAD_LABELS}/start-ceremony`);
        await runFollowers();

        // The real federal's answers, served verbatim by the stub unless a variant changes them.
        const listRes = await c.request('federal', 'GET', '/elections');
        expectOk(listRes);
        const realList = ElectionListSchema.parse(listRes.body);
        const realDetails = new Map<string, unknown>();
        for (const e of realList.elections) {
          realDetails.set(e.electionId, await federalDetail(e.electionId));
        }
        const realYear = await demoYearAt('federal');

        const federal: TaggedSigner = await c.identity('federal');
        const aurora: TaggedSigner = await c.identity('aurora');
        const at = c.clock.now().toISOString();
        const signedYear = (year: number, signer = federal, when = at): SignedDemoYearRecord =>
          signDemoYearRecord(buildDemoYearRecord({ year, at: when }), signer);
        const demoYearAnswer = (records: unknown[]) => ({
          ...realYear,
          currentYear: Math.max(realYear.calendarYear, ...records.map(() => Y + 1)),
          records,
        });
        const tampered = signedYear(Y + 2);
        const variants: [string, unknown[], string[]][] = [
          [
            'a 2028 record signed by aurora',
            [record2027, signedYear(Y + 2, aurora)],
            ['bad_signature'],
          ],
          [
            'a 2028 record changed after signing',
            [record2027, { ...tampered, record: { ...tampered.record, year: Y + 3 } }],
            ['bad_signature'],
          ],
          ['the 2027 record replayed', [record2027, record2027], []],
          ['a lower year signed by federal', [record2027, signedYear(Y)], ['not_forward']],
          ['a lower year on its own', [signedYear(Y - 1)], ['not_forward']],
          ['six years past the calendar year', [record2027, signedYear(Y + 6)], ['too_far_ahead']],
          [
            'a second 2027 record signed by federal',
            [signedYear(Y + 1, federal, new Date(START_AT.getTime() + 1).toISOString())],
            ['demo_year_conflict'],
          ],
        ];

        // A version 2 manifest for BAD_LABELS, signed by federal, whose labels repeat (case aside).
        assert.ok(renamed.manifest);
        const badManifest = structuredClone(renamed.manifest.manifest) as ElectionManifest;
        badManifest.electionId = BAD_LABELS;
        const president = badManifest.contests.find((x) => x.contestId === 'president');
        assert.ok(president);
        president.options[1]!.label = president.options[0]!.label.toUpperCase();
        const badSigned = signManifest(badManifest, federal);
        const badHash = manifestHash(badManifest);
        const realBad = realDetails.get(BAD_LABELS) as ElectionDetail;

        const demoYearBoards = new Map<string, number>();
        for (const id of FOLLOWERS) {
          demoYearBoards.set(
            id,
            (await boardEntries(id)).filter((e) => e.entryType === 'demo_year').length,
          );
        }
        const assertYearUnchanged = async (what: string): Promise<void> => {
          for (const id of YEAR_FOLLOWERS) {
            const view = await demoYearAt(id);
            assert.equal(view.currentYear, Y + 1, `${what}: ${id}`);
            assert.deepEqual(view.records, [record2027], `${what}: ${id}`);
          }
          const off = await demoYearAt(FLAG_OFF);
          assert.equal(off.currentYear, Y, `${what}: ${FLAG_OFF}`);
          assert.deepEqual(off.records, [], `${what}: ${FLAG_OFF}`);
          for (const id of FOLLOWERS) {
            assert.equal(
              (await boardEntries(id)).filter((e) => e.entryType === 'demo_year').length,
              demoYearBoards.get(id),
              `${what}: ${id} wrote no year entry`,
            );
          }
        };

        const stub: StubState = {
          demoYear: realYear,
          list: realList,
          details: realDetails,
          requests: 0,
        };
        const pine = await probe('pine', true);
        const harbor = await probe(FLAG_OFF, false);
        const federalTier = c.tier('federal');
        try {
          await federalTier.stop();
          const server = await startStub(federalTier.port, stub);
          try {
            for (const [what, records, refused] of variants) {
              stub.demoYear = demoYearAnswer(records);
              assert.ok(DemoYearStatusSchema.safeParse(stub.demoYear).success, what);
              const requests = stub.requests;
              await runFollowers();
              assert.ok(stub.requests > requests, `${what}: fetched`);
              const report = await pine.demoYear();
              assert.equal(report.reachable, true, what);
              assert.deepEqual(report.applied, [], what);
              assert.deepEqual(
                report.refused.map((r) => r.reason),
                refused,
                `${what}: ${JSON.stringify(report.refused)}`,
              );
              await assertYearUnchanged(what);
            }
            // The flag-off county refuses every record, even federal's genuine one.
            stub.demoYear = demoYearAnswer([record2027]);
            const offReport = await harbor.demoYear();
            assert.deepEqual(
              offReport.refused.map((r) => [r.year, r.reason]),
              [[Y + 1, 'disabled']],
            );
            assert.deepEqual(offReport.applied, []);
            await assertYearUnchanged('flag off');

            // The duplicate-label manifest: a parse failure (malformed), nothing stored anywhere.
            stub.demoYear = realYear;
            stub.list = {
              tier: 'federal',
              elections: realList.elections.map((e) =>
                e.electionId === BAD_LABELS ? { ...e, manifestHash: badHash } : e,
              ),
            };
            stub.details = new Map(realDetails);
            stub.details.set(BAD_LABELS, {
              ...realBad,
              manifest: badSigned,
              manifestHash: badHash,
            });
            await runFollowers();
            const report = await pine.elections();
            assert.equal(report.reachable, true);
            assert.ok(
              report.refused.some((r) => r.electionId === BAD_LABELS && r.reason === 'malformed'),
              JSON.stringify(report.refused),
            );
            assert.ok(!report.applied.some((a) => a.electionId === BAD_LABELS));
            for (const id of FOLLOWERS) {
              const status = await tierState(id, BAD_LABELS);
              assert.equal(status.state, 'KEY_CEREMONY', id);
              assert.equal(status.manifestHash, null, id);
            }
          } finally {
            await stopStub(server);
          }
        } finally {
          await federalTier.start();
          await pine.close();
          await harbor.close();
        }
        // The real federal again: nothing changed, every follower keeps 2027.
        await runFollowers();
        await assertYearUnchanged('after the stub');
      },
    );

    test(
      "7. one person's federal fingerprints differ in 2026, 2027 and 2028 and never match each other",
      { timeout: 120_000 },
      async () => {
        for (const id of [E27, RENAMED]) await closeElection(id);
        const started = await admin('/demo-year', { year: Y + 2, confirm: true });
        expectOk(started, 201);
        await runFollowers();
        await runFollowers();
        for (const id of YEAR_FOLLOWERS)
          assert.equal((await demoYearAt(id)).currentYear, Y + 2, id);

        const renewal = await applyOk('pine', voter.identity, Y + 2);
        const renewed = await approve('pine', renewal.applicationId);
        assert.equal(renewed.application.status, 'registered');
        assert.equal(renewed.enrollmentCode, null);
        assert.ok(renewed.application.statewideId);
        voter.statewideIds.set(Y + 2, renewed.application.statewideId);

        const ids = [...voter.statewideIds.values()];
        assert.equal(new Set(ids).size, 3);
        const rows = await c.sql<{ fp: Buffer; registration_year: number; status: string }>(
          'federal',
          `SELECT fp, registration_year, status FROM fingerprints
            WHERE state_id = 'aurora' AND statewide_id = ANY($1) ORDER BY registration_year`,
          [ids],
        );
        assert.deepEqual(
          rows.map((r) => [r.registration_year, r.status]),
          [
            [Y, 'clear'],
            [Y + 1, 'clear'],
            [Y + 2, 'clear'],
          ],
        );
        const hexes = rows.map((r) => r.fp.toString('hex'));
        assert.equal(new Set(hexes).size, 3, 'a different fingerprint every year');
        for (const r of rows) {
          assert.equal(
            r.fp.toString('hex'),
            Buffer.from(
              computeFingerprint(c.statesKey(), voter.identity, r.registration_year),
            ).toString('hex'),
          );
        }
        const flags = await c.sql(
          'federal',
          "SELECT 1 FROM fingerprint_flags WHERE state_id = 'aurora' AND statewide_id = ANY($1)",
          [ids],
        );
        assert.equal(flags.length, 0);
      },
    );

    test('8. no tier logged an election name or a team name', () => {
      assert.ok(logLines.length > 0, 'the tiers logged at debug');
      const text = logLines.join('');
      for (const needle of [RENAMED_TITLE, ...RENAMED_LABELS.map((l) => l.label)]) {
        assert.equal(text.includes(needle), false, `a log line contains ${JSON.stringify(needle)}`);
      }
    });
  },
);
