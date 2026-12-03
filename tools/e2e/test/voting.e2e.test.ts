// Phase 4b end to end (spec 7 step 4): voting across all six demo tiers in this process with their
// real service options. The voters use @vs/voting-client, the same library the website runs, with
// the virtual authenticator standing in for the browser's passkeys: an alias per voter and
// election, a separate voting passkey stored in the roster at the county, its state and federal,
// a cast to all three tiers with three confirmations verified against the PINNED keys, then every
// refusal of the shared intake (identical at all three tiers), audit + spoiled, a re-vote with
// byte-identical sealed totals, provable mismatch reports, a roster push that waits for federal,
// the close that deletes every alias link (THREAT_MODEL S24), and no alias, voting key or tracking
// code in any request log. Tests run in order and build on each other's state. Only ever runs on
// the throwaway `npm test` cluster.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import {
  ciphertextFromBytes,
  decryptWithSecret,
  generateTrusteeKey,
  scalarAdd,
} from '@vs/crypto/ballot';
import {
  bytesToB64u,
  b64uToBytes,
  computeCastChallenge,
  computeTrackingCode,
  confirmationPayload,
  ed25519Keygen,
  SIG_TAGS,
  signTagged,
  verifyConfirmationSignature,
} from '@vs/crypto/ledger';
import { layoutOfCounty, regularIdentity } from '@vs/identities';
import { createBoardStore, createPool, Reconciler, type ReconcileRunReport } from '@vs/server-core';
import { signConfirmation } from '@vs/server-core/voting';
import {
  ApplicationCreatedSchema,
  BallotCheckSchema,
  BoardPageSchema,
  ElectionDetailSchema,
  listTiers,
  listTrustees,
  LoginOptionsResponseSchema,
  LoginVerifyResponseSchema,
  MismatchReportResponseSchema,
  PasskeyRegisterOptionsResponseSchema,
  PasskeyRegisterVerifyResponseSchema,
  ReconcileSnapshotSchema,
  RegistrarActionResponseSchema,
  RosterPageSchema,
  SignedConfirmationSchema,
  SpoiledResponseSchema,
  type SpoiledRequest,
  TierCountsSchema,
  TierElectionStatusSchema,
  type BoardEntryWire,
  type CastRequestWire,
  type Confirmation,
  type EncryptedBallotWire,
  type RegistrationResponseJson,
  type SignedConfirmation,
} from '@vs/shared';
import { demoDb, superuserUrlFor, underHarness } from '@vs/test-harness/env';
import { VirtualAuthenticator } from '@vs/virtual-authenticator';
import {
  auditPrepared,
  buildCastRequest,
  buildReceipt,
  castChallengeFor,
  castToAllTiers,
  checkVote,
  createVotingKey,
  fetchMyBallot,
  loadBallotContext,
  pinnedTierKey,
  postSpoiled,
  spoilChallengeFor,
  buildSpoilRequest,
  prepareBallot,
  tiersForCounty,
  verifyConfirmation,
  verifyReceipt,
  TIER_ROLES,
  type BallotContext,
  type CastOutcome,
  type Choices,
  type PreparedBallot,
  type RetrySchedule,
  type TierRole,
  type VotingClientEnv,
  type WebAuthnAssertion,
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

const MAIN = 'e2e-vote';
// A second OPEN election with a short window: the "re-pointed to another election" request, and
// later the expired window (the shared clock moves past its closesAt; MAIN's window is longer).
const SHORT = 'e2e-vote-short';
const MAIN_WINDOW_MS = 2 * 3_600_000;
const SHORT_WINDOW_MS = 20 * 60_000;
const ALL_TIERS = ['federal', 'aurora', 'borealis', 'pine', 'cedar', 'harbor'] as const;
const FOLLOWERS = ['aurora', 'borealis', 'pine', 'cedar', 'harbor'] as const;
const PINE_TIERS = ['pine', 'aurora', 'federal'] as const;
const HARBOR_TIERS = ['harbor', 'borealis', 'federal'] as const;
// The website's schedule with short waits (tests).
const FAST_RETRY: RetrySchedule = {
  delaysMs: [100, 200, 400],
  maxAttempts: 4,
  maxRetryAfterMs: 1_000,
  timeoutMs: 15_000,
};

let c: E2eCluster;
let adminVa: VirtualAuthenticator;
let adminToken = '';
const trusteeSecrets = new Map<string, bigint[]>();
// Everything the request logs must never contain (aliases, voting keys, tracking codes).
const neverLogged = new Set<string>();
const logLines: string[] = [];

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

/** The website's environment: dev tier URLs, the pinned keys of the temp config, its Origin. */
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

async function admin(path: string, body: unknown = {}): Promise<HttpResult> {
  return c.request('federal', 'POST', path, { body, token: adminToken });
}

async function runFollowers(ids: readonly string[] = FOLLOWERS): Promise<void> {
  for (const id of ids) await c.tier(id).runOnce();
}

async function tierState(tierId: string, electionId: string): Promise<string | null> {
  const res = await c.request(tierId, 'GET', `/election-status/${electionId}`);
  expectOk(res);
  return TierElectionStatusSchema.parse(res.body).state;
}

/** Create, key ceremony (six in-process trustee keys), finalize, open; every follower applies. */
async function openElection(electionId: string, windowMs: number): Promise<void> {
  expectOk(await admin('/elections', { electionId }), 201);
  expectOk(await admin(`/elections/${electionId}/start-ceremony`));
  const secrets: bigint[] = [];
  for (const t of listTrustees(c.cfg)) {
    const key = generateTrusteeKey(electionId, t.id);
    secrets.push(key.secret);
    expectOk(await admin(`/elections/${electionId}/trustees`, key.json), 201);
  }
  trusteeSecrets.set(electionId, secrets);
  const opensAt = c.clock.now().toISOString();
  const closesAt = new Date(c.clock.now().getTime() + windowMs).toISOString();
  expectOk(await admin(`/elections/${electionId}/finalize`, { opensAt, closesAt }), 201);
  expectOk(await admin(`/elections/${electionId}/open`));
  await runFollowers();
  for (const id of ALL_TIERS) assert.equal(await tierState(id, electionId), 'OPEN', id);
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

// ---- voters ----

interface Voter {
  countyId: string;
  loginVa: VirtualAuthenticator;
  token: string;
  /** The voting passkeys, in their own authenticator (never the login one). */
  voteVa: VirtualAuthenticator;
  alias: Map<string, string>; // electionId -> alias
  key: Map<string, string>; // electionId -> active voting-key credential id
}

const registrarTokens = new Map<string, string>();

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

async function registerVoter(countyId: string, index: number): Promise<Voter> {
  const identity = plainIdentity(regularIdentity(layoutOfCounty(c.cfg, countyId), countyId, index));
  const applied = await c.request(countyId, 'POST', '/applications', {
    body: { countyId, identity },
  });
  expectOk(applied, 201);
  const app = ApplicationCreatedSchema.parse(applied.body);
  const approved = await c.request(
    countyId,
    'POST',
    `/registrar/applications/${app.applicationId}/approve`,
    { body: {}, token: await registrarToken(countyId) },
  );
  expectOk(approved);
  const action = RegistrarActionResponseSchema.parse(approved.body);
  assert.equal(action.application.status, 'registered');
  assert.ok(action.enrollmentCode);
  const loginVa = newAuthenticator();
  assert.equal(await enroll(countyId, loginVa, action.enrollmentCode.code), 'voter');
  return {
    countyId,
    loginVa,
    token: await login(countyId, loginVa),
    voteVa: newAuthenticator(),
    alias: new Map(),
    key: new Map(),
  };
}

const who = (v: Voter, electionId: string) => ({
  countyId: v.countyId,
  electionId,
  token: v.token,
});

async function myBallot(v: Voter, electionId: string) {
  const mine = await fetchMyBallot(env(), who(v, electionId));
  const known = v.alias.get(electionId);
  if (known !== undefined) assert.equal(mine.alias, known, 'the alias is stable');
  v.alias.set(electionId, mine.alias);
  neverLogged.add(mine.alias);
  return mine;
}

async function context(v: Voter, electionId: string): Promise<BallotContext> {
  const ctx = await loadBallotContext(env(), who(v, electionId));
  v.alias.set(electionId, ctx.alias);
  neverLogged.add(ctx.alias);
  return ctx;
}

async function newVotingKey(v: Voter, electionId: string) {
  const created = await createVotingKey(env(), {
    ...who(v, electionId),
    create: async (options) =>
      v.voteVa.createCredential(
        options as unknown as CreationOptions,
      ) as unknown as RegistrationResponseJson,
  });
  v.key.set(electionId, created.credentialId);
  neverLogged.add(created.credentialId);
  for (const k of v.voteVa.exportCredentials()) neverLogged.add(k.publicKeyCose);
  return created;
}

/** One option per contest: the `pick`-th option (wrapping), so different picks differ. */
function choose(ctx: BallotContext, pick: number): Choices {
  const out: Record<string, string> = {};
  for (const contest of ctx.contests) {
    out[contest.contestId] = contest.options[pick % contest.options.length]!.optionId;
  }
  return out;
}

function prepare(ctx: BallotContext, seq: number, choices: Choices): PreparedBallot {
  const p = prepareBallot(ctx, { seq, choices });
  neverLogged.add(p.tc);
  return p;
}

function assertionFor(v: Voter, challenge: Uint8Array, credentialId: string): WebAuthnAssertion {
  const r = v.voteVa.signChallenge(challenge, { rpId: RP_ID, credentialId });
  return {
    credentialId: r.id,
    authenticatorData: r.response.authenticatorData,
    clientDataJSON: r.response.clientDataJSON,
    signature: r.response.signature,
  };
}

/** The browser's cast request: the prepared ballot signed with the voter's voting key. */
function castRequest(v: Voter, p: PreparedBallot, credentialId?: string): CastRequestWire {
  const keyId = credentialId ?? v.key.get(p.electionId);
  assert.ok(keyId, 'the voter has a voting key');
  return buildCastRequest(p, assertionFor(v, castChallengeFor(p), keyId));
}

/** The audit's spoil request: the prepared ballot's spoil challenge signed with the voting key. */
function spoilRequest(v: Voter, p: PreparedBallot): SpoiledRequest {
  const keyId = v.key.get(p.electionId);
  assert.ok(keyId, 'the voter has a voting key');
  return buildSpoilRequest(p, assertionFor(v, spoilChallengeFor(p), keyId));
}

/** A hand-built request: tc recomputed from `ballot`, the challenge signed by `signer`'s key. */
function forgedRequest(
  signer: Voter,
  credentialId: string,
  r: { electionId: string; countyId: string; alias: string; seq: number },
  ballot: EncryptedBallotWire,
): CastRequestWire {
  const tcBytes = computeTrackingCode(ballot);
  const tc = bytesToB64u(tcBytes);
  neverLogged.add(tc);
  const challenge = computeCastChallenge({ ...r, tc: tcBytes });
  return { ...r, ballot, tc, webauthn: assertionFor(signer, challenge, credentialId) };
}

interface RawAnswer {
  tierId: string;
  status: number;
  text: string;
  body: unknown;
}

/** The identical body to every tier (as castToAllTiers sends it), keeping each raw answer. */
async function sendTo(tiers: readonly string[], path: string, body: unknown): Promise<RawAnswer[]> {
  const text = JSON.stringify(body);
  return Promise.all(
    tiers.map(async (tierId) => {
      const res = await fetch(`${c.baseUrl(tierId)}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
        body: text,
      });
      const answer = await res.text();
      let parsed: unknown = answer;
      try {
        parsed = JSON.parse(answer);
      } catch {
        // keep the text
      }
      return { tierId, status: res.status, text: answer, body: parsed };
    }),
  );
}

/** Same status and error code at every tier (decision 4: one intake module, unchanged). */
function refusedIdentically(answers: RawAnswer[], status: number, error: string): void {
  for (const a of answers) {
    assert.equal(a.status, status, `${a.tierId}: ${a.status} ${a.text}`);
    assert.equal((a.body as { error?: string }).error, error, `${a.tierId}: ${a.text}`);
  }
}

function sameRefusal(answers: RawAnswer[]): { status: number; error: string } {
  const first = answers[0];
  assert.ok(first);
  const error = (first.body as { error?: string }).error ?? '';
  refusedIdentically(answers, first.status, error);
  assert.ok(first.status >= 400 && first.status < 500, first.text);
  return { status: first.status, error };
}

function assertAllConfirmed(outcome: CastOutcome, p: PreparedBallot): void {
  const tiers = tiersForCounty(c.cfg, p.countyId);
  for (const role of TIER_ROLES) {
    const line = outcome.lines[role];
    assert.equal(line.state, 'confirmed', `${role}: ${JSON.stringify(line.problem)}`);
    assert.ok(line.signed);
    const check = verifyConfirmation(
      c.cfg,
      {
        tierId: tiers[role],
        electionId: p.electionId,
        countyId: p.countyId,
        alias: p.alias,
        seq: p.seq,
        tc: p.tc,
      },
      line.signed,
    );
    assert.ok(check.ok, `${role}: ${JSON.stringify(check)}`);
    // And independently of the library: the pinned key of that tier signed it.
    assert.ok(
      verifyConfirmationSignature(
        line.signed.confirmation,
        line.signed.signature,
        pinnedTierKey(c.cfg, tiers[role]),
      ),
    );
    assert.equal(line.signed.confirmation.tc, p.tc);
  }
  assert.equal(outcome.allConfirmed, true);
  assert.deepEqual(outcome.reports, []);
}

async function cast(v: Voter, p: PreparedBallot): Promise<CastOutcome> {
  const outcome = await castToAllTiers(env(), castRequest(v, p), { schedule: FAST_RETRY });
  assertAllConfirmed(outcome, p);
  return outcome;
}

async function countsAt(tierId: string, electionId: string, countyId: string) {
  const res = await c.request(tierId, 'GET', `/counts?election=${electionId}`);
  expectOk(res);
  const counts = TierCountsSchema.parse(res.body);
  const county = counts.counties.find((x) => x.countyId === countyId);
  assert.ok(county, `${tierId} lists ${countyId}`);
  return { ballotCount: county.ballotCount, submissionCount: county.submissionCount };
}

async function rosterAt(tierId: string, electionId: string, countyId: string) {
  const res = await c.request(tierId, 'GET', `/roster?election=${electionId}&county=${countyId}`);
  expectOk(res);
  const page = RosterPageSchema.parse(res.body);
  assert.equal(page.tier, tierId);
  return page;
}

/** The reconciler at every tier with no grace period (as election e2e test 10). */
async function reconcileEverywhere(): Promise<void> {
  for (const tierId of ALL_TIERS) {
    const pool = createPool(superuserUrlFor(demoDb(tierId).database), 1);
    try {
      const reconciler = new Reconciler({
        tierId,
        jurisdictions: c.cfg,
        pool,
        board: createBoardStore(await c.identity(tierId)),
        peerBaseUrl: (id) => c.baseUrl(id),
        graceMs: 0,
        unreachableMs: 0,
      });
      // Twice: a difference only becomes an alert once it outlives the grace period.
      for (let run = 0; run < 2; run++) {
        const report: ReconcileRunReport = await reconciler.runOnce();
        assert.deepEqual(report.errors, [], `${tierId} run ${run}`);
        assert.deepEqual(report.alertsCreated, [], `${tierId} run ${run}`);
        for (const pair of report.pairs) {
          assert.equal(pair.state, 'match', `${tierId}: ${JSON.stringify(pair)}`);
        }
      }
    } finally {
      await pool.end();
    }
  }
}

interface TotalsRow {
  contest_id: string;
  option_id: string;
  alpha: Buffer;
  beta: Buffer;
  ballot_count: number;
}

async function totalsRows(tierId: string, electionId: string, countyId: string) {
  return c.sql<TotalsRow>(
    tierId,
    `SELECT contest_id, option_id, alpha, beta, ballot_count FROM totals
      WHERE election_id = $1 AND county_id = $2 ORDER BY contest_id, option_id`,
    [electionId, countyId],
  );
}

function hexRows(rows: TotalsRow[]): string[] {
  return rows.map(
    (r) =>
      `${r.contest_id}/${r.option_id} ${r.alpha.toString('hex')} ${r.beta.toString('hex')} ${r.ballot_count}`,
  );
}

/** Totals rows are byte-identical at the county's three tiers and decrypt to `expected`. */
async function assertTotals(
  electionId: string,
  countyId: string,
  active: Choices[],
): Promise<void> {
  const tiers = countyId === 'pine' ? PINE_TIERS : HARBOR_TIERS;
  const [first, ...rest] = await Promise.all(tiers.map((t) => totalsRows(t, electionId, countyId)));
  assert.ok(first);
  for (const [i, rows] of rest.entries()) {
    assert.deepEqual(hexRows(rows), hexRows(first), `${tiers[i + 1]} totals equal ${tiers[0]}'s`);
  }
  const hashes = await Promise.all(
    tiers.map(async (t) => {
      const res = await c.request(t, 'GET', `/reconcile?election=${electionId}&county=${countyId}`);
      expectOk(res);
      return ReconcileSnapshotSchema.parse(res.body);
    }),
  );
  for (const h of hashes) {
    assert.equal(h.totalsHash, hashes[0]?.totalsHash);
    assert.equal(h.activeSetHash, hashes[0]?.activeSetHash);
    assert.equal(h.ballotCount, active.length);
  }
  const secrets = trusteeSecrets.get(electionId);
  assert.ok(secrets);
  const secret = secrets.reduce((s, x) => scalarAdd(s, x), 0n);
  for (const row of first) {
    const expected = active.filter((ch) => ch[row.contest_id] === row.option_id).length;
    const got = decryptWithSecret(
      ciphertextFromBytes({ alpha: Uint8Array.from(row.alpha), beta: Uint8Array.from(row.beta) }),
      secret,
      50,
    );
    assert.equal(got, expected, `${countyId} ${row.contest_id}/${row.option_id}`);
    assert.equal(Number(row.ballot_count), active.length);
  }
}

/** Runs one statement as the tier's app or owner role (not the superuser). */
async function asRole(
  tierId: string,
  role: 'app' | 'owner',
  text: string,
  values: unknown[] = [],
): Promise<pg.QueryResult> {
  const client = new pg.Client({ connectionString: demoDb(tierId)[role] });
  await client.connect();
  try {
    return await client.query(text, values);
  } finally {
    await client.end();
  }
}

async function sqlState(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return (error as { code?: string }).code ?? 'no code';
  }
  return 'no error';
}

// ---- shared state between the numbered tests ----

let a: Voter; // pine
let b: Voter; // pine
let h: Voter; // harbor
let ctxA: BallotContext;
let a1: PreparedBallot; // A's first ballot (seq 1)
let a1Outcome: CastOutcome;
let a2: PreparedBallot; // A's re-vote (seq 2)
let a2Outcome: CastOutcome;
let b1: PreparedBallot;
let oldKeyA = '';
let closedRequest: CastRequestWire; // signed before close, sent after
let expiredRequest: CastRequestWire; // SHORT election, sent after its window
const linkCounts = new Map<string, number>(); // county -> MAIN alias links before close

describe(
  'Phase 4b voting end to end',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    before(
      async () => {
        c = await startCluster({
          env: { LOG_LEVEL: 'debug' },
          logSink: (text) => logLines.push(text),
        });
      },
      { timeout: 120_000 },
    );
    after(async () => {
      await c?.close();
    });

    test('1. setup: admin, two open elections, two pine voters and one harbor voter', async () => {
      const { code } = await c.bootstrapAdmin();
      adminVa = newAuthenticator();
      assert.equal(await enroll('federal', adminVa, code), 'admin');
      adminToken = await login('federal', adminVa);
      await openElection(MAIN, MAIN_WINDOW_MS);
      await openElection(SHORT, SHORT_WINDOW_MS);
      a = await registerVoter('pine', 1);
      b = await registerVoter('pine', 2);
      h = await registerVoter('harbor', 1);
      // Every tier runs the voting routes (a nonsense request is a 400, not a 404).
      for (const id of ALL_TIERS) {
        expectError(await c.request(id, 'POST', '/ballots', { body: {} }), 400, 'bad_request');
      }
    });

    test('2. alias (one per voter and election), voting key in the roster at all three tiers', async () => {
      const first = await myBallot(a, MAIN);
      assert.match(first.alias, /^[A-Za-z0-9_-]{21}[AQgw]$/);
      assert.equal(first.nextSeq, 1);
      assert.equal(first.lastBallot, null);
      assert.deepEqual(first.votingKeys, []);
      assert.equal((await myBallot(a, MAIN)).alias, first.alias);

      // Ten parallel first calls of a fresh voter make exactly one alias.
      const ten = await Promise.all(
        Array.from({ length: 10 }, () => fetchMyBallot(env(), who(b, MAIN))),
      );
      assert.equal(new Set(ten.map((m) => m.alias)).size, 1);
      b.alias.set(MAIN, ten[0]!.alias);
      neverLogged.add(ten[0]!.alias);
      assert.notEqual(b.alias.get(MAIN), first.alias);
      const links = await c.sql<{ n: string }>(
        'pine',
        'SELECT count(*) AS n FROM alias_links WHERE election_id = $1',
        [MAIN],
      );
      assert.equal(Number(links[0]?.n), 2);

      const created = await newVotingKey(a, MAIN);
      assert.equal(created.ready, true);
      assert.ok(created.boardSeq !== null);
      const after = await myBallot(a, MAIN);
      assert.deepEqual(after.votingKeys, [
        { credentialId: created.credentialId, boardSeq: created.boardSeq, ready: true },
      ]);
      assert.equal(after.votingKeysLeft, 9);
      // Never in the login passkeys table.
      const asLogin = await c.sql('pine', 'SELECT 1 FROM passkeys WHERE credential_id = $1', [
        created.credentialId,
      ]);
      assert.equal(asLogin.length, 0);

      for (const tierId of PINE_TIERS) {
        const page = await rosterAt(tierId, MAIN, 'pine');
        assert.deepEqual(
          page.aliases.map((x) => [x.alias, x.keys.map((k) => [k.credentialId, k.status])]),
          [[first.alias, [[created.credentialId, 'active']]]],
          tierId,
        );
        assert.equal(page.aliases[0]?.keys[0]?.countyBoardSeq, created.boardSeq);
        const entries = (await boardEntries(tierId)).filter(
          (e) =>
            e.entryType === 'roster_entry' && (e.body as { alias: string }).alias === first.alias,
        );
        assert.equal(entries.length, 1, tierId);
        // No voter id or name on any board entry of the roster.
        assert.deepEqual(Object.keys(entries[0]!.body as object).sort(), [
          'alias',
          'countyId',
          'credentials',
          'electionId',
        ]);
      }
      // The other counties' rosters know nothing of it.
      assert.deepEqual((await rosterAt('federal', MAIN, 'harbor')).aliases, []);
      // B's voting key too (used for the re-pointing checks and B's own ballot).
      assert.equal((await newVotingKey(b, MAIN)).ready, true);
    });

    test('3. cast to all three tiers: three confirmations under the pinned keys, one tc', async () => {
      ctxA = await context(a, MAIN);
      assert.equal(ctxA.nextSeq, 1);
      a1 = prepare(ctxA, 1, choose(ctxA, 0));
      assert.match(a1.trackingCode, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){12}$/);
      a1Outcome = await cast(a, a1);
      const receipt = buildReceipt(a1, a1Outcome.lines, c.clock.now());
      assert.deepEqual(verifyReceipt(c.cfg, receipt), { ok: true, problems: [] });
      for (const tierId of PINE_TIERS) {
        assert.deepEqual(await countsAt(tierId, MAIN, 'pine'), {
          ballotCount: 1,
          submissionCount: 1,
        });
      }
      const mine = await myBallot(a, MAIN);
      assert.equal(mine.nextSeq, 2);
      assert.deepEqual(mine.lastBallot, { seq: 1, tc: a1.tc });
      const check = await checkVote(env(), { countyId: 'pine', tc: a1.tc });
      for (const role of TIER_ROLES) assert.equal(check[role].state, 'active', role);
    });

    test('4. the reconciler at every tier records nothing for honest voting', async () => {
      await reconcileEverywhere();
      for (const tierId of ALL_TIERS) {
        const alerts = (await boardEntries(tierId)).filter((e) => e.entryType === 'alert');
        assert.deepEqual(alerts, [], tierId);
      }
    });

    test('5. a replay answers the stored confirmation, byte for byte, at all three', async () => {
      const request = castRequest(a, a1);
      // The assertion differs per signing; the intake looks at (alias, seq, tc) only.
      const first = await sendTo(PINE_TIERS, '/ballots', request);
      const second = await sendTo(PINE_TIERS, '/ballots', request);
      for (const [i, answer] of first.entries()) {
        assert.equal(answer.status, 200, answer.text);
        assert.equal(second[i]?.text, answer.text, `${answer.tierId} replays byte for byte`);
        const role: TierRole = TIER_ROLES[i]!;
        assert.deepEqual(SignedConfirmationSchema.parse(answer.body), a1Outcome.lines[role].signed);
      }
      for (const tierId of PINE_TIERS) {
        assert.deepEqual(await countsAt(tierId, MAIN, 'pine'), {
          ballotCount: 1,
          submissionCount: 1,
        });
      }
    });

    test('6. same seq, another tc: 409 equivocation and an alert on each of the three boards', async () => {
      const other = prepare(ctxA, 1, choose(ctxA, 1));
      refusedIdentically(
        await sendTo(PINE_TIERS, '/ballots', castRequest(a, other)),
        409,
        'equivocation',
      );
      for (const tierId of PINE_TIERS) {
        const alerts = (await boardEntries(tierId))
          .filter((e) => e.entryType === 'alert')
          .map((e) => e.body as { kind: string; observer: string; seq: number });
        assert.deepEqual(
          alerts.map((x) => [x.kind, x.observer, x.seq]),
          [['equivocation', tierId, 1]],
          tierId,
        );
      }
    });

    test('7. seq + 2: 409 out_of_order at all three', async () => {
      const skip = prepare(ctxA, 3, choose(ctxA, 1));
      refusedIdentically(
        await sendTo(PINE_TIERS, '/ballots', castRequest(a, skip)),
        409,
        'out_of_order',
      );
    });

    test('8. re-pointed, forged, bad-proof, wrong-style and revoked-key requests: refused identically', async () => {
      const aliasA = a.alias.get(MAIN)!;
      const aliasB = b.alias.get(MAIN)!;
      const keyA = a.key.get(MAIN)!;
      const keyB = b.key.get(MAIN)!;
      const fresh = prepare(ctxA, 2, choose(ctxA, 2));
      const good = castRequest(a, fresh);

      // Another election (SHORT is OPEN too): the alias is not in its roster.
      const otherElection = {
        ...good,
        electionId: SHORT,
        ballot: { ...good.ballot, electionId: SHORT },
      };
      refusedIdentically(await sendTo(PINE_TIERS, '/ballots', otherElection), 403, 'not_in_roster');

      // Another county: sent to harbor's three tiers, the alias is not in harbor's roster; sent
      // to pine's, each tier refuses it (pine and aurora: not in scope; federal: not in roster).
      const otherCounty = {
        ...good,
        countyId: 'harbor',
        ballot: { ...good.ballot, countyId: 'harbor' },
      };
      refusedIdentically(await sendTo(HARBOR_TIERS, '/ballots', otherCounty), 403, 'not_in_roster');
      const atPine = await sendTo(PINE_TIERS, '/ballots', otherCounty);
      assert.deepEqual(
        atPine.map((x) => [x.tierId, x.status, (x.body as { error: string }).error]),
        [
          ['pine', 404, 'county_not_in_scope'],
          ['aurora', 404, 'county_not_in_scope'],
          ['federal', 403, 'not_in_roster'],
        ],
      );

      // Another alias (B's): with A's key id -> not B's active key; with B's key id and A's
      // signature -> the assertion fails; B's own key signing A's ballot -> the proofs are bound
      // to A's alias.
      refusedIdentically(
        await sendTo(PINE_TIERS, '/ballots', { ...good, alias: aliasB }),
        403,
        'credential_not_active',
      );
      refusedIdentically(
        await sendTo(PINE_TIERS, '/ballots', {
          ...good,
          alias: aliasB,
          seq: 1,
          webauthn: { ...good.webauthn, credentialId: keyB },
        }),
        403,
        'assertion_invalid',
      );
      refusedIdentically(
        await sendTo(
          PINE_TIERS,
          '/ballots',
          forgedRequest(
            b,
            keyB,
            { electionId: MAIN, countyId: 'pine', alias: aliasB, seq: 1 },
            fresh.ballot,
          ),
        ),
        400,
        'proof_invalid',
      );

      // A tc that is not the ballot's hash.
      refusedIdentically(
        await sendTo(PINE_TIERS, '/ballots', { ...good, tc: a1.tc }),
        400,
        'tc_mismatch',
      );
      // A changed signature (one byte of the clientDataJSON's challenge would change the tc
      // binding; the signature itself is simplest).
      const sig = b64uToBytes(good.webauthn.signature);
      sig[sig.length - 1] = (sig[sig.length - 1]! ^ 0x01) & 0xff;
      refusedIdentically(
        await sendTo(PINE_TIERS, '/ballots', {
          ...good,
          webauthn: { ...good.webauthn, signature: bytesToB64u(sig) },
        }),
        403,
        'assertion_invalid',
      );

      // A flipped proof (two selections' 0/1 proofs swapped), tc recomputed and re-signed: only the
      // proof check can catch it.
      const swapped = structuredClone(fresh.ballot);
      const sels = swapped.contests[0]!.selections;
      [sels[0]!.proof01, sels[1]!.proof01] = [sels[1]!.proof01, sels[0]!.proof01];
      refusedIdentically(
        await sendTo(
          PINE_TIERS,
          '/ballots',
          forgedRequest(
            a,
            keyA,
            { electionId: MAIN, countyId: 'pine', alias: aliasA, seq: 2 },
            swapped,
          ),
        ),
        400,
        'proof_invalid',
      );
      // A wrong style (one contest dropped), re-signed.
      const shortBallot = structuredClone(fresh.ballot);
      shortBallot.contests.pop();
      assert.ok(shortBallot.contests.length >= 1);
      refusedIdentically(
        await sendTo(
          PINE_TIERS,
          '/ballots',
          forgedRequest(
            a,
            keyA,
            { electionId: MAIN, countyId: 'pine', alias: aliasA, seq: 2 },
            shortBallot,
          ),
        ),
        400,
        'wrong_style',
      );

      // A revoked key: A replaces the voting key; the old one is revoked at all three tiers.
      oldKeyA = keyA;
      const replaced = await newVotingKey(a, MAIN);
      assert.equal(replaced.ready, true);
      assert.notEqual(replaced.credentialId, oldKeyA);
      for (const tierId of PINE_TIERS) {
        const keys = (await rosterAt(tierId, MAIN, 'pine')).aliases.find(
          (x) => x.alias === aliasA,
        )?.keys;
        assert.deepEqual(
          keys?.map((k) => [k.credentialId, k.status]).sort(),
          [
            [oldKeyA, 'revoked'],
            [replaced.credentialId, 'active'],
          ].sort(),
          tierId,
        );
      }
      refusedIdentically(
        await sendTo(PINE_TIERS, '/ballots', castRequest(a, fresh, oldKeyA)),
        403,
        'credential_not_active',
      );
      // The request signed before the replacement is refused the same way.
      assert.deepEqual(sameRefusal(await sendTo(PINE_TIERS, '/ballots', good)), {
        status: 403,
        error: 'credential_not_active',
      });

      // Nothing above was stored anywhere.
      for (const tierId of PINE_TIERS) {
        assert.deepEqual(await countsAt(tierId, MAIN, 'pine'), {
          ballotCount: 1,
          submissionCount: 1,
        });
      }
      for (const tierId of HARBOR_TIERS) {
        assert.deepEqual(await countsAt(tierId, MAIN, 'harbor'), {
          ballotCount: 0,
          submissionCount: 0,
        });
      }
    });

    test('9. audit: the revealed ballot verifies, is spoiled at all three, and can never be cast', async () => {
      ctxA = await context(a, MAIN);
      const audited = prepare(ctxA, 2, choose(ctxA, 1));
      const audit = auditPrepared(ctxA, audited);
      assert.equal(audit.ok, true, String(audit.reason));
      assert.equal(audit.trackingCode, audited.trackingCode);
      // Nobody else can spoil it: the unsigned form of a spoil is refused at every tier (S38).
      refusedIdentically(
        await sendTo(PINE_TIERS, '/ballots/spoiled', {
          electionId: MAIN,
          countyId: 'pine',
          tc: audited.tc,
        }),
        400,
        'bad_request',
      );
      const spoilReq = spoilRequest(a, audited);
      const spoiled = await postSpoiled(env(), spoilReq, { schedule: FAST_RETRY });
      for (const role of TIER_ROLES) {
        assert.equal(spoiled[role].state, 'spoiled', `${role}: ${JSON.stringify(spoiled[role])}`);
      }
      // Posting it again answers the stored row (no new board entry).
      const again = await sendTo(PINE_TIERS, '/ballots/spoiled', spoilReq);
      for (const [i, x] of again.entries()) {
        assert.equal(x.status, 200, x.text);
        assert.equal(
          SpoiledResponseSchema.parse(x.body).boardSeq,
          spoiled[TIER_ROLES[i]!].boardSeq,
        );
      }
      refusedIdentically(
        await sendTo(PINE_TIERS, '/ballots', castRequest(a, audited)),
        409,
        'spoiled',
      );
      // A cast tc cannot be spoiled.
      refusedIdentically(
        await sendTo(PINE_TIERS, '/ballots/spoiled', spoilRequest(a, a1)),
        409,
        'already_cast',
      );
      const check = await checkVote(env(), { countyId: 'pine', tc: audited.tc });
      for (const role of TIER_ROLES) assert.equal(check[role].state, 'spoiled', role);
    });

    test('10. B votes, A re-votes: superseded and active, identical totals, decrypting to the active ballots', async () => {
      const ctxB = await context(b, MAIN);
      b1 = prepare(ctxB, 1, choose(ctxB, 2));
      await cast(b, b1);

      ctxA = await context(a, MAIN);
      assert.equal(ctxA.nextSeq, 2);
      assert.deepEqual(
        ctxA.votingKeys.map((k) => k.credentialId),
        [a.key.get(MAIN)],
      );
      a2 = prepare(ctxA, 2, choose(ctxA, 1));
      a2Outcome = await cast(a, a2);

      const first = await checkVote(env(), { countyId: 'pine', tc: a1.tc });
      const second = await checkVote(env(), { countyId: 'pine', tc: a2.tc });
      for (const role of TIER_ROLES) {
        assert.equal(first[role].state, 'superseded', role);
        assert.equal(second[role].state, 'active', role);
        assert.equal(second[role].seq, 2, role);
      }
      // Check my vote's answer carries the very confirmation of the cast.
      const raw = await c.request('aurora', 'GET', `/ballots/${a2.tc}`);
      expectOk(raw);
      assert.deepEqual(
        BallotCheckSchema.parse(raw.body).confirmation,
        a2Outcome.lines.state.signed,
      );

      for (const tierId of PINE_TIERS) {
        assert.deepEqual(await countsAt(tierId, MAIN, 'pine'), {
          ballotCount: 2,
          submissionCount: 3,
        });
      }
      await assertTotals(MAIN, 'pine', [a2.choices, b1.choices]);
      await reconcileEverywhere();
    });

    test('11. mismatch reports: a provable one is recorded once; a false one never', async () => {
      const aliasA = a.alias.get(MAIN)!;
      const auroraSigned = a2Outcome.lines.state.signed;
      assert.ok(auroraSigned);
      // aurora's real key, but a confirmation for another tc of A's (alias, seq 2).
      const forged: Confirmation = { ...auroraSigned.confirmation, tc: a1.tc, boardSeq: 999_999 };
      const forgedSigned: SignedConfirmation = signConfirmation(await c.identity('aurora'), forged);
      const claim = { electionId: MAIN, countyId: 'pine', alias: aliasA, seq: 2, tc: a2.tc };
      const report = (reported: SignedConfirmation, claimed = claim) =>
        c.request('pine', 'POST', '/alerts/mismatch', { body: { claim: claimed, reported } });

      const recorded = await report(forgedSigned);
      expectOk(recorded);
      const first = MismatchReportResponseSchema.parse(recorded.body);
      assert.equal(first.tier, 'pine');
      assert.equal(first.recorded, true);
      assert.ok(first.boardSeq !== null);
      const again = MismatchReportResponseSchema.parse((await report(forgedSigned)).body);
      assert.deepEqual([again.recorded, again.boardSeq], [false, null]);
      const alerts = (await boardEntries('pine'))
        .filter((e) => e.entryType === 'alert')
        .map((e) => e.body as { kind: string; peer?: string });
      assert.deepEqual(
        alerts.filter((x) => x.kind === 'confirmation_mismatch').map((x) => x.peer),
        ['aurora'],
      );

      // Signed by a key nobody pinned: evidence_invalid.
      const stranger = ed25519Keygen();
      const unpinned: SignedConfirmation = {
        confirmation: forged,
        signature: bytesToB64u(
          signTagged(SIG_TAGS.confirmation, confirmationPayload(forged), stranger.secretKey),
        ),
      };
      expectError(await report(unpinned), 400, 'evidence_invalid');
      // The voter's own valid confirmation with a wrong claimed tc proves nothing.
      expectError(await report(auroraSigned, { ...claim, tc: a1.tc }), 409, 'not_verifiable');
      // A genuine, public confirmation of ANOTHER ballot (B's, fetched with Check my vote) is no
      // evidence against the honest tier that signed it.
      const bAtAurora = await c.request('aurora', 'GET', `/ballots/${b1.tc}`);
      expectOk(bAtAurora);
      const bSigned = BallotCheckSchema.parse(bAtAurora.body).confirmation;
      assert.ok(bSigned);
      expectError(await report(bSigned), 409, 'not_verifiable');
      // A's own seq 1 confirmation against the seq 2 claim: another ballot number, refused too.
      const a1Aurora = a1Outcome.lines.state.signed;
      assert.ok(a1Aurora);
      expectError(await report(a1Aurora), 409, 'not_verifiable');
    });

    test('12. federal down while a voting key is made: 503 roster_not_stored, then the loop stores it', async () => {
      await myBallot(h, MAIN);
      await c.tier('federal').stop();
      try {
        const created = await newVotingKey(h, MAIN);
        assert.equal(created.ready, false);
        assert.equal(created.boardSeq, null);
        const pending = await myBallot(h, MAIN);
        assert.deepEqual(
          pending.votingKeys.map((k) => [k.credentialId, k.ready]),
          [[created.credentialId, false]],
        );
        // The state has it already.
        assert.equal((await rosterAt('borealis', MAIN, 'harbor')).aliases.length, 1);
      } finally {
        await c.tier('federal').start();
      }
      assert.deepEqual((await rosterAt('federal', MAIN, 'harbor')).aliases, []);
      await c.tier('harbor').runOnce(); // the roster push loop's pass
      const ready = await myBallot(h, MAIN);
      assert.equal(ready.votingKeys[0]?.ready, true);
      assert.equal((await rosterAt('federal', MAIN, 'harbor')).aliases.length, 1);

      const ctxH = await context(h, MAIN);
      const h1 = prepare(ctxH, 1, choose(ctxH, 3));
      await cast(h, h1);
      await assertTotals(MAIN, 'harbor', [h1.choices]);
      await reconcileEverywhere();
    });

    test('13. the expired window: 409 outside_window at all three', async () => {
      // A's key and ballot in SHORT, signed while its window is open.
      await myBallot(a, SHORT);
      assert.equal((await newVotingKey(a, SHORT)).ready, true);
      const ctxShort = await context(a, SHORT);
      expiredRequest = castRequest(a, prepare(ctxShort, 1, choose(ctxShort, 0)));
      // A's next MAIN ballot, signed now and sent after the close (test 14).
      ctxA = await context(a, MAIN);
      closedRequest = castRequest(a, prepare(ctxA, 3, choose(ctxA, 0)));

      c.clock.advance(SHORT_WINDOW_MS + 60_000);
      refusedIdentically(
        await sendTo(PINE_TIERS, '/ballots', expiredRequest),
        409,
        'outside_window',
      );
      // MAIN's window is still open.
      assert.equal((await myBallot(a, MAIN)).nextSeq, 3);
    });

    test('14. close (S24): every alias link deleted in the CLOSED apply, the trigger refused earlier', async () => {
      // Before close, nobody may delete a link: not the app role, not the owner.
      for (const role of ['app', 'owner'] as const) {
        assert.equal(
          await sqlState(() =>
            asRole('pine', role, 'DELETE FROM alias_links WHERE election_id = $1', [MAIN]),
          ),
          'VS004',
          role,
        );
      }
      for (const countyId of ['pine', 'cedar', 'harbor']) {
        const rows = await c.sql<{ n: string }>(
          countyId,
          'SELECT count(*) AS n FROM alias_links WHERE election_id = $1',
          [MAIN],
        );
        linkCounts.set(countyId, Number(rows[0]?.n));
      }
      assert.deepEqual([...linkCounts.values()], [2, 0, 1]);

      adminToken = await login('federal', adminVa);
      for (const electionId of [MAIN, SHORT]) {
        const closed = await admin(`/elections/${electionId}/close`, { confirm: true });
        expectOk(closed);
        assert.equal(ElectionDetailSchema.parse(closed.body).state, 'CLOSED');
      }
      await runFollowers();
      for (const id of ALL_TIERS) {
        for (const electionId of [MAIN, SHORT]) {
          assert.equal(await tierState(id, electionId), 'CLOSED', `${id} ${electionId}`);
        }
      }
      for (const countyId of ['pine', 'cedar', 'harbor']) {
        assert.deepEqual(await c.sql(countyId, 'SELECT 1 FROM alias_links'), [], countyId);
        assert.deepEqual(
          await c.sql(countyId, "SELECT 1 FROM webauthn_challenges WHERE flow = 'voting_key'"),
          [],
          countyId,
        );
        const deleted = (await boardEntries(countyId))
          .filter((e) => e.entryType === 'alias_links_deleted')
          .map((e) => e.body as { electionId: string; countyId: string; deleted: number });
        const main = deleted.find((d) => d.electionId === MAIN);
        assert.deepEqual(
          [main?.countyId, main?.deleted],
          [countyId, linkCounts.get(countyId)],
          countyId,
        );
        assert.equal(deleted.length, 2, `${countyId}: one entry per election`);
      }
      // After close, a stale request and the ballot page are refused.
      refusedIdentically(
        await sendTo(PINE_TIERS, '/ballots', closedRequest),
        409,
        'election_closed',
      );
      a.token = await login('pine', a.loginVa);
      expectError(
        await c.request('pine', 'GET', `/me/ballot?election=${MAIN}`, { token: a.token }),
        409,
        'election_closed',
      );
      // Check my vote keeps working (public data).
      const check = await checkVote(env(), { countyId: 'pine', tc: a2.tc });
      for (const role of TIER_ROLES) assert.equal(check[role].state, 'active', role);
    });

    test('15. S24 scan: no table holds a voter id with an alias or voting key', async () => {
      const voterColumns = ['principal_id', 'statewide_id', 'application_id'];
      const aliases = [a, b, h].flatMap((v) => [...v.alias.values()]);
      const votingKeys = [a, b, h].flatMap((v) =>
        v.voteVa.exportCredentials().map((k) => k.credentialId),
      );
      assert.equal(aliases.length, 4);
      assert.equal(votingKeys.length, 5);
      for (const tierId of ALL_TIERS) {
        const tables = await c.sql<{ table_name: string; cols: string[] }>(
          tierId,
          `SELECT table_name, array_agg(column_name::text ORDER BY column_name) AS cols
             FROM information_schema.columns WHERE table_schema = 'public'
            GROUP BY table_name ORDER BY table_name`,
        );
        const both = tables
          .filter((t) => t.cols.some((x) => voterColumns.includes(x)) && t.cols.includes('alias'))
          .map((t) => t.table_name);
        const isCounty = listTiers(c.cfg).some((t) => t.id === tierId && t.kind === 'county');
        assert.deepEqual(both, isCounty ? ['alias_links'] : [], tierId);
        // The roster holds keys under aliases only.
        const roster = tables.find((t) => t.table_name === 'roster_keys');
        assert.ok(roster, tierId);
        assert.equal(
          roster.cols.some((x) => voterColumns.includes(x)),
          false,
          tierId,
        );
        // Login passkeys (counties and federal) never hold a voting key.
        if (tables.some((t) => t.table_name === 'passkeys')) {
          const rows = await c.sql(tierId, 'SELECT 1 FROM passkeys WHERE credential_id = ANY($1)', [
            votingKeys,
          ]);
          assert.equal(rows.length, 0, tierId);
        }
        // After close, an alias appears only in the public voting records.
        const found = new Set<string>();
        for (const t of tables) {
          const rows = await c.sql<{ hit: string }>(
            tierId,
            `SELECT a AS hit FROM unnest($1::text[]) AS a
              WHERE EXISTS (SELECT 1 FROM "${t.table_name}" t WHERE strpos(t::text, a) > 0)`,
            [aliases],
          );
          if (rows.length > 0) found.add(t.table_name);
        }
        for (const name of found) {
          assert.ok(
            ['ballots', 'board_entries', 'roster_keys', 'alerts'].includes(name),
            `${tierId}: an alias is in ${name}`,
          );
        }
      }
    });

    test('16. no alias, voting key or tracking code in any tier log line', () => {
      const text = logLines.join('');
      assert.ok(logLines.length > 100, `only ${logLines.length} log lines captured`);
      assert.ok(text.includes('"url":"/ballots"'), 'cast requests were logged (redacted)');
      assert.ok(neverLogged.size > 20, String(neverLogged.size));
      for (const value of neverLogged) {
        assert.equal(text.includes(value), false, 'an alias, voting key or tc reached a log');
      }
    });
  },
);
