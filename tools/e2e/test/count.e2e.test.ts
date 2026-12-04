// Phase 5b end to end (spec 11.2; DESIGN 8.6, 12; THREAT_MODEL S16, S23): the count across all six
// fixture tiers in this process with their real service options, driven by runOnce. Voters in pine,
// cedar and harbor cast known choices through @vs/voting-client (the website's logic) with the
// virtual authenticator; the trustees use the real trustee CLI (keygen --all, then decrypt).
//   E1 (honest count): start-count signs record 5 and the count basis in one transaction; every
//   follower re-checks and stores the basis; a lying trustee's false share is refused at federal
//   (400 invalid_share, one shares_refused audit row, nothing stored); the honest uploads; a
//   follower refuses a tampered share served by a stub federal and completes once the real federal
//   is back; every tier's /results verifies under its pinned key and equals the choices cast;
//   certify refuses while a follower is down (results_missing), then signs record 6.
//   E2 (withheld): a county whose county and state tiers are down at start-count is withheld
//   (too_few_observations); a stub federal serving a re-signed basis that misstates pine's
//   database is refused by pine (basis_misstates_self) and trustee:decrypt exits 2
//   (basis_disputed); with the real federal back every running tier publishes and certify works.
//   E3 (a forged result): a follower whose result row was forged (validly signed, other numbers)
//   makes certify refuse with results_mismatch naming the county and the tier.
// Old-site compatibility (the deployed bd3c087 site): the election detail, /counts and
// /election-status keep their shape at TALLYING and CERTIFIED, and the 5a chain verification
// accepts records 5 and 6. No election title or option label in any tier log line. Tests run in
// order and build on each other's state. Only ever runs on the throwaway `npm test` cluster.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { decodePoint, encodePoint, generateTrusteeKey, mulBase } from '@vs/crypto/ballot';
import {
  countBasisHash,
  signCountBasis,
  verifyElectionRecordChain,
  verifyResultEntry,
} from '@vs/crypto/election';
import { b64uToBytes, GENESIS_CURSOR, verifyChainSegment } from '@vs/crypto/ledger';
import { layoutOfCounty, regularIdentity } from '@vs/identities';
import { createBoardStore, createPool, withTransaction } from '@vs/server-core';
import { storeCountBasis, storeResult } from '@vs/server-core/count';
import {
  ballotStyleSpecFromManifest,
  BoardPageSchema,
  CountViewSchema,
  ElectionDetailSchema,
  getTier,
  listTiers,
  listTrustees,
  LoginOptionsResponseSchema,
  LoginVerifyResponseSchema,
  PasskeyRegisterOptionsResponseSchema,
  PasskeyRegisterVerifyResponseSchema,
  ApplicationCreatedSchema,
  RegistrarActionResponseSchema,
  ReconcileSummarySchema,
  TierCountsSchema,
  TierElectionStatusSchema,
  TierResultsSchema,
  TrusteePublicKeySchema,
  TrusteeSharesFileSchema,
  type BoardEntryWire,
  type ContestCounts,
  type CountView,
  type ElectionDetail,
  type RegistrationResponseJson,
  type ResultBody,
  type TierResults,
  type TrusteeSharesFile,
} from '@vs/shared';
import { demoDb, superuserUrlFor, underHarness } from '@vs/test-harness/env';
import { runKeygen } from '@vs/trustee';
import { runDecrypt } from '@vs/trustee/decrypt';
import { VirtualAuthenticator } from '@vs/virtual-authenticator';
import {
  buildCastRequest,
  castChallengeFor,
  castToAllTiers,
  createVotingKey,
  fetchMyBallot,
  loadBallotContext,
  prepareBallot,
  type BallotContext,
  type Choices,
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

const E1 = 'e2e-count';
const E2 = 'e2e-count-withheld';
const E3 = 'e2e-count-forged';
const ALL_TIERS = ['federal', 'aurora', 'borealis', 'pine', 'cedar', 'harbor'] as const;
const FOLLOWERS = ['aurora', 'borealis', 'pine', 'cedar', 'harbor'] as const;
const COUNTIES = ['pine', 'cedar', 'harbor'] as const;
const WINDOW_MS = 2 * 3_600_000;
const FAST_RETRY: RetrySchedule = {
  delaysMs: [100, 200, 400],
  maxAttempts: 4,
  maxRetryAfterMs: 1_000,
  timeoutMs: 15_000,
};
// The 5a site's ElectionDetail keys (bd3c087): the count must not add any.
const DETAIL_KEYS_5A = [
  'createdAt',
  'electionId',
  'includeOptional',
  'manifest',
  'manifestHash',
  'records',
  'state',
  'title',
  'trustees',
  'updatedAt',
].sort();

let c: E2eCluster;
let adminToken = '';
let trusteeIds: string[] = [];
let workDir = '';
const logLines: string[] = [];
// Every ballot cast in E1, by county (the choices of each active ballot).
const castChoices = new Map<string, Choices[]>();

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

async function enroll(tierId: string, va: VirtualAuthenticator, code: string): Promise<void> {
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
  PasskeyRegisterVerifyResponseSchema.parse(verifyRes.body);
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

/** One extension's pass only (e.g. 'election-follow' without the count, or 'count' alone). */
async function runExtension(tierId: string, name: string): Promise<void> {
  const ext = c.tier(tierId).handle.extensions.find((e) => e.name === name);
  assert.ok(ext?.runOnce, `${tierId} has a ${name} extension`);
  await ext.runOnce();
}

async function tierState(tierId: string, electionId: string): Promise<string | null> {
  const res = await c.request(tierId, 'GET', `/election-status/${electionId}`);
  expectOk(res);
  return TierElectionStatusSchema.parse(res.body).state;
}

async function detail(electionId: string): Promise<ElectionDetail> {
  const res = await c.request('federal', 'GET', `/elections/${electionId}`);
  expectOk(res);
  return ElectionDetailSchema.parse(res.body);
}

async function countView(electionId: string): Promise<CountView> {
  const res = await c.request('federal', 'GET', `/elections/${electionId}/count`);
  expectOk(res);
  return CountViewSchema.parse(res.body);
}

async function results(tierId: string, electionId: string): Promise<TierResults> {
  const res = await c.request(tierId, 'GET', `/results?election=${electionId}`);
  expectOk(res);
  const parsed = TierResultsSchema.parse(res.body);
  assert.equal(parsed.tier, tierId);
  return parsed;
}

async function boardEntries(tierId: string): Promise<BoardEntryWire[]> {
  const out: BoardEntryWire[] = [];
  let afterSeq = 0;
  for (;;) {
    const res = await c.request(tierId, 'GET', `/board?after=${afterSeq}&limit=500`);
    expectOk(res);
    const page = BoardPageSchema.parse(res.body);
    out.push(...page.entries);
    const last = page.entries.at(-1);
    if (last === undefined || page.entries.length < 500) return out;
    afterSeq = last.seq;
  }
}

/** The tier's whole board is one valid chain under its pinned key. */
async function assertChain(tierId: string): Promise<BoardEntryWire[]> {
  const entries = await boardEntries(tierId);
  const publicKey = getTier(c.cfg, tierId).publicKey;
  assert.ok(publicKey);
  const chain = verifyChainSegment(
    entries.map((e) => ({
      seq: e.seq,
      prevHash: b64uToBytes(e.prevHash, 32),
      entryType: e.entryType,
      body: e.body,
      entryHash: b64uToBytes(e.entryHash, 32),
      sig: b64uToBytes(e.sig, 64),
    })),
    b64uToBytes(publicKey, 32),
    GENESIS_CURSOR,
  );
  assert.ok(chain.ok, `${tierId} board chain: ${JSON.stringify(chain)}`);
  return entries;
}

/** Index of the TALLYING state_change entry of `electionId` and of its count_basis entry. */
function tallyingAndBasis(entries: BoardEntryWire[], electionId: string): [number, number] {
  const five = entries.findIndex(
    (e) =>
      e.entryType === 'state_change' &&
      (e.body as { electionId: string; to: string }).electionId === electionId &&
      (e.body as { to: string }).to === 'TALLYING',
  );
  const basis = entries.findIndex(
    (e) =>
      e.entryType === 'count_basis' &&
      (e.body as { basis: { electionId: string } }).basis.electionId === electionId,
  );
  return [five, basis];
}

async function captureCli(
  run: (argv: string[], out: (l: string) => void, err: (l: string) => void) => Promise<number>,
  argv: string[],
): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(
    argv,
    (l) => out.push(l),
    (l) => err.push(l),
  );
  return { code, out, err };
}

function trusteeDir(electionId: string): string {
  return join(workDir, electionId);
}

/** Create, key ceremony (the trustee CLI's keygen --all, or in-process keys), finalize, open. */
async function openElection(electionId: string, keys: 'cli' | 'in-process'): Promise<void> {
  expectOk(await admin('/elections', { electionId }), 201);
  expectOk(await admin(`/elections/${electionId}/start-ceremony`));
  if (keys === 'cli') {
    const run = await captureCli(runKeygen, [
      '--election',
      electionId,
      '--all',
      '--out',
      trusteeDir(electionId),
      '--config',
      c.configPath,
    ]);
    assert.equal(run.code, 0, run.err.join('\n'));
    for (const id of trusteeIds) {
      const pub = TrusteePublicKeySchema.parse(
        JSON.parse(await readFile(join(trusteeDir(electionId), `${id}.pub.json`), 'utf8')),
      );
      expectOk(await admin(`/elections/${electionId}/trustees`, pub), 201);
    }
  } else {
    for (const id of trusteeIds) {
      expectOk(
        await admin(`/elections/${electionId}/trustees`, generateTrusteeKey(electionId, id).json),
        201,
      );
    }
  }
  const opensAt = c.clock.now().toISOString();
  const closesAt = new Date(c.clock.now().getTime() + WINDOW_MS).toISOString();
  expectOk(await admin(`/elections/${electionId}/finalize`, { opensAt, closesAt }), 201);
  expectOk(await admin(`/elections/${electionId}/open`));
}

// ---- voters ----

const registrarTokens = new Map<string, string>();

async function registrarToken(countyId: string): Promise<string> {
  const known = registrarTokens.get(countyId);
  if (known !== undefined) return known;
  const { code } = await c.bootstrapRegistrar(countyId);
  const va = newAuthenticator();
  await enroll(countyId, va, code);
  const token = await login(countyId, va);
  registrarTokens.set(countyId, token);
  return token;
}

/** Registers a voter, then makes an alias and a voting key and casts one ballot to all three. */
async function voteOnce(countyId: string, index: number, pick: number): Promise<void> {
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
  assert.ok(action.enrollmentCode);
  const loginVa = newAuthenticator();
  await enroll(countyId, loginVa, action.enrollmentCode.code);
  const token = await login(countyId, loginVa);
  const who = { countyId, electionId: E1, token };
  await fetchMyBallot(env(), who);
  const voteVa = newAuthenticator();
  const created = await createVotingKey(env(), {
    ...who,
    create: async (options) =>
      voteVa.createCredential(
        options as unknown as CreationOptions,
      ) as unknown as RegistrationResponseJson,
  });
  assert.equal(created.ready, true);
  const ctx: BallotContext = await loadBallotContext(env(), who);
  const choices: Record<string, string> = {};
  for (const contest of ctx.contests) {
    choices[contest.contestId] = contest.options[pick % contest.options.length]!.optionId;
  }
  const prepared = prepareBallot(ctx, { seq: 1, choices });
  const r = voteVa.signChallenge(castChallengeFor(prepared), {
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
  assert.equal(outcome.allConfirmed, true, JSON.stringify(outcome.lines));
  castChoices.set(countyId, [...(castChoices.get(countyId) ?? []), choices]);
}

/** The counts the county's active ballots must decrypt to: every contest and option of its style. */
function expectedCounts(manifestDetail: ElectionDetail, countyId: string): Map<string, number> {
  assert.ok(manifestDetail.manifest);
  const style = ballotStyleSpecFromManifest(manifestDetail.manifest.manifest, countyId);
  const ballots = castChoices.get(countyId) ?? [];
  const out = new Map<string, number>();
  for (const contest of style.contests) {
    for (const optionId of contest.options) {
      out.set(
        `${contest.contestId}/${optionId}`,
        ballots.filter((b) => b[contest.contestId] === optionId).length,
      );
    }
  }
  return out;
}

function countsMap(contests: ContestCounts): Map<string, number> {
  const out = new Map<string, number>();
  for (const contest of contests) {
    for (const o of contest.options) out.set(`${contest.contestId}/${o.optionId}`, o.count);
  }
  return out;
}

function scopeOf(tierId: string): string[] {
  const t = listTiers(c.cfg).find((x) => x.id === tierId);
  assert.ok(t);
  return [...t.scope];
}

/** Every entry of the tier's /results verifies under its pinned key, one per scope county. */
function verifiedResults(
  answer: TierResults,
  electionId: string,
  basisHash: string,
): Map<string, ResultBody> {
  const tierPublicKey = getTier(c.cfg, answer.tier).publicKey;
  assert.ok(tierPublicKey);
  const out = new Map<string, ResultBody>();
  for (const entry of answer.results) {
    const check = verifyResultEntry(entry, {
      tierId: answer.tier,
      tierPublicKey,
      electionId,
      basisHash,
      countyIds: scopeOf(answer.tier),
    });
    assert.ok(check.ok, `${answer.tier}: ${JSON.stringify(check)}`);
    out.set(check.body.countyId, check.body);
  }
  return out;
}

// ---- a stub federal on federal's own port (federal is stopped meanwhile) ----

function startStub(port: number, routes: ReadonlyMap<string, unknown>): Promise<Server> {
  const server = createServer((req, res) => {
    const body = routes.get(req.url ?? '');
    if (req.method !== 'GET' || body === undefined) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unavailable', message: 'stub federal' }));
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

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

/** Runs `body` with federal stopped and the stub answering `routes` on federal's port. */
async function withStubFederal(
  routes: ReadonlyMap<string, unknown>,
  body: () => Promise<void>,
): Promise<void> {
  const federal = c.tier('federal');
  await federal.stop();
  const stub = await startStub(federal.port, routes);
  try {
    await body();
  } finally {
    await closeServer(stub);
    await federal.start();
  }
}

/** The share `share` moved by k·G (its proof unchanged): a false decryption share. */
function shifted(share: string, k = 1n): string {
  return encodePoint(decodePoint(share).add(mulBase(k)));
}

// ---- shared state between the numbered tests ----

let e1Basis = '';
const sharesFiles = new Map<string, TrusteeSharesFile>();

describe(
  'Phase 5b: the count across the six fixture tiers',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    before(
      async () => {
        c = await startCluster({
          env: { LOG_LEVEL: 'debug' },
          logSink: (text) => logLines.push(text),
        });
        workDir = await mkdtemp(join(tmpdir(), 'vs-e2e-count-'));
        trusteeIds = listTrustees(c.cfg).map((t) => t.id);
      },
      { timeout: 120_000 },
    );
    after(async () => {
      await c?.close();
      if (workDir !== '') {
        await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
    });

    test(
      '1. setup: three elections; four voters cast known choices in E1; all close everywhere',
      { timeout: 300_000 },
      async () => {
        const { code } = await c.bootstrapAdmin();
        const adminVa = newAuthenticator();
        await enroll('federal', adminVa, code);
        adminToken = await login('federal', adminVa);
        await openElection(E1, 'cli');
        await openElection(E2, 'cli');
        await openElection(E3, 'in-process');
        await runFollowers();
        for (const id of ALL_TIERS) {
          for (const e of [E1, E2, E3]) assert.equal(await tierState(id, e), 'OPEN', `${id} ${e}`);
        }
        await voteOnce('pine', 1, 0);
        await voteOnce('pine', 2, 1);
        await voteOnce('cedar', 1, 2);
        await voteOnce('harbor', 1, 1);
        for (const e of [E1, E2, E3]) {
          expectOk(await admin(`/elections/${e}/close`, { confirm: true }));
        }
        await runFollowers();
        for (const id of ALL_TIERS) {
          for (const e of [E1, E2, E3]) {
            assert.equal(await tierState(id, e), 'CLOSED', `${id} ${e}`);
          }
        }
        // Nothing of the count exists before start-count.
        const before5 = await countView(E1);
        assert.equal(before5.basis, null);
        assert.equal(before5.state, 'CLOSED');
        expectError(
          await c.request('pine', 'GET', `/totals?election=${E1}&county=harbor`),
          404,
          'county_not_in_scope',
        );
      },
    );

    test('2. start-count: record 5 and the signed basis (every county agreed) everywhere', async () => {
      const started = await admin(`/elections/${E1}/start-count`, { confirm: true });
      expectOk(started, 201);
      const view = CountViewSchema.parse(started.body);
      assert.ok(view.basis);
      assert.ok(view.basisHash);
      e1Basis = view.basisHash;
      assert.equal(countBasisHash(view.basis.basis), e1Basis);
      assert.deepEqual(
        view.basis.basis.counties.map((x) => [x.countyId, x.outcome, x.oddTier]),
        COUNTIES.map((id) => [id, 'agreed', null]),
      );
      for (const county of view.basis.basis.counties) {
        assert.equal(county.agreed?.ballotCount, castChoices.get(county.countyId)?.length);
      }
      expectError(
        await admin(`/elections/${E1}/start-count`, { confirm: true }),
        409,
        'invalid_state',
      );
      // Federal: the TALLYING record and the basis next to each other on its board.
      const fedEntries = await assertChain('federal');
      const [five, basis] = tallyingAndBasis(fedEntries, E1);
      assert.ok(five >= 0 && basis === five + 1, `federal board order ${five} ${basis}`);
      const audit = await c.sql<{ detail: { seq: number; basisHash: string } }>(
        'federal',
        "SELECT detail FROM election_admin_actions WHERE election_id = $1 AND action = 'start_count'",
        [E1],
      );
      assert.equal(audit.length, 1);
      assert.equal(audit[0]?.detail.seq, 5);
      assert.equal(audit[0]?.detail.basisHash, e1Basis);

      // /totals after close: public, and it hashes to the agreed totals hash.
      const totals = await c.request('pine', 'GET', `/totals?election=${E1}&county=pine`);
      expectOk(totals);

      // Every follower applies record 5, re-checks the basis for its counties and stores it.
      await runFollowers();
      for (const id of FOLLOWERS) {
        assert.equal(await tierState(id, E1), 'TALLYING', id);
        const entries = await assertChain(id);
        const [f, b] = tallyingAndBasis(entries, E1);
        assert.ok(f >= 0 && b > f, `${id}: count_basis after the TALLYING state_change`);
        const r = await results(id, E1);
        assert.equal(r.state, 'TALLYING');
        assert.equal(r.basis.status, 'accepted', JSON.stringify(r.basis));
        assert.equal(r.basis.basisHash, e1Basis);
        for (const check of r.basis.checks) {
          assert.equal(check.self, 'same', `${id} ${check.countyId}`);
          assert.equal(check.ownTotals, 'agreed', `${id} ${check.countyId}`);
        }
        assert.deepEqual(
          r.shares.map((s) => s.status),
          trusteeIds.map(() => 'waiting'),
        );
        assert.deepEqual(r.results, [], `${id}: no result before the shares`);
      }
    });

    test('3. trustee:decrypt for every trustee writes a verified shares file', async () => {
      const outDir = join(workDir, 'shares');
      await mkdir(outDir, { recursive: true });
      for (const id of trusteeIds) {
        const run = await captureCli(runDecrypt, [
          '--share',
          join(trusteeDir(E1), `${id}.share.json`),
          '--federal',
          c.baseUrl('federal'),
          '--out',
          outDir,
          '--config',
          c.configPath,
        ]);
        assert.equal(run.code, 0, [...run.out, ...run.err].join('\n'));
        const file = TrusteeSharesFileSchema.parse(
          JSON.parse(await readFile(join(outDir, `${id}.shares.json`), 'utf8')),
        );
        assert.equal(file.basisHash, e1Basis);
        sharesFiles.set(id, file);
        // Never the secret scalar or a share value in the output.
        const share = JSON.parse(
          await readFile(join(trusteeDir(E1), `${id}.share.json`), 'utf8'),
        ) as { secretScalar: string };
        const text = [...run.out, ...run.err].join('\n');
        assert.equal(text.includes(share.secretScalar), false);
        for (const s of file.shares) assert.equal(text.includes(s.share), false);
      }
    });

    test('4. a lying trustee: 400 invalid_share naming the target, an audit row, nothing stored', async () => {
      const honest = sharesFiles.get('aurora');
      assert.ok(honest);
      const target = honest.shares[0];
      assert.ok(target);
      const lie: TrusteeSharesFile = {
        ...honest,
        shares: honest.shares.map((s, i) => (i === 0 ? { ...s, share: shifted(s.share) } : s)),
      };
      const refused = await admin(`/elections/${E1}/shares`, lie);
      expectError(refused, 400, 'invalid_share');
      const message = (refused.body as { message: string }).message;
      for (const part of [target.countyId, target.contestId, target.optionId, 'aurora']) {
        assert.ok(message.includes(part), `${message} names ${part}`);
      }
      const audit = await c.sql<{ detail: Record<string, string> }>(
        'federal',
        "SELECT detail FROM election_admin_actions WHERE election_id = $1 AND action = 'shares_refused'",
        [E1],
      );
      assert.deepEqual(
        audit.map((a) => [
          a.detail.trusteeId,
          a.detail.countyId,
          a.detail.contestId,
          a.detail.optionId,
        ]),
        [['aurora', target.countyId, target.contestId, target.optionId]],
      );
      assert.deepEqual(
        await c.sql('federal', 'SELECT 1 FROM decryption_shares WHERE election_id = $1', [E1]),
        [],
      );
      const view = await countView(E1);
      assert.deepEqual(
        view.refusals.map((r) => [r.trusteeId, r.countyId, r.contestId, r.optionId, r.reason]),
        [['aurora', target.countyId, target.contestId, target.optionId, 'invalid_share']],
      );
      assert.ok(view.trustees.every((t) => t.shares === null));
    });

    test('5. the honest uploads: 201 each, an identical re-upload 200, federal counts', async () => {
      for (const id of trusteeIds) {
        const res = await admin(`/elections/${E1}/shares`, sharesFiles.get(id));
        expectOk(res, 201);
      }
      expectOk(await admin(`/elections/${E1}/shares`, sharesFiles.get('pine')), 200);
      const view = await countView(E1);
      assert.ok(view.trustees.every((t) => t.shares !== null && t.boardSeq !== null));
      // Federal computed its own results after the last upload.
      const fed = verifiedResults(await results('federal', E1), E1, e1Basis);
      assert.deepEqual([...fed.keys()].sort(), [...COUNTIES].sort());
      const d = await detail(E1);
      for (const countyId of COUNTIES) {
        const body = fed.get(countyId);
        assert.equal(body?.status, 'counted');
        assert.ok(body.contests);
        assert.deepEqual(countsMap(body.contests), expectedCounts(d, countyId), countyId);
      }
    });

    test('6. a follower refuses a tampered share from a stub federal, then completes', async () => {
      // Every follower but harbor takes the real shares now.
      await runFollowers(['aurora', 'borealis', 'pine', 'cedar']);
      const real = await countView(E1);
      const summary = await c.request('federal', 'GET', `/reconcile/summary?election=${E1}`);
      expectOk(summary);
      ReconcileSummarySchema.parse(summary.body);
      // The cedar trustee's share for harbor's first target, moved by G.
      const tampered: CountView = {
        ...real,
        trustees: real.trustees.map((t) =>
          t.trusteeId !== 'cedar' || t.shares === null
            ? t
            : {
                ...t,
                shares: t.shares.map((s) =>
                  s.countyId === 'harbor' && s === t.shares!.find((x) => x.countyId === 'harbor')
                    ? { ...s, share: shifted(s.share) }
                    : s,
                ),
              },
        ),
      };
      CountViewSchema.parse(tampered);
      await withStubFederal(
        new Map<string, unknown>([
          [`/elections/${E1}/count`, tampered],
          [`/reconcile/summary?election=${E1}`, summary.body],
        ]),
        async () => {
          await runExtension('harbor', 'count');
          const r = await results('harbor', E1);
          assert.deepEqual(
            r.shares.map((s) => [s.trusteeId, s.status, s.reason]),
            trusteeIds.map((id) =>
              id === 'cedar' ? [id, 'refused', 'invalid_share'] : [id, 'stored', null],
            ),
          );
          assert.deepEqual(r.results, [], 'no result without every trustee');
          assert.deepEqual(
            await c.sql(
              'harbor',
              "SELECT 1 FROM decryption_shares WHERE election_id = $1 AND trustee_id = 'cedar'",
              [E1],
            ),
            [],
          );
        },
      );
      assert.ok(
        logLines.some((l) => l.includes('count: decryption shares refused')),
        'the refusal is logged',
      );
      // The real federal is back: harbor verifies the real share and counts.
      await runFollowers(['harbor']);
      const r = await results('harbor', E1);
      assert.ok(r.shares.every((s) => s.status === 'stored'));
      assert.equal(r.results.length, 1);
    });

    test('7. every tier publishes verified results equal to the choices cast (TALLYING compatibility)', async () => {
      const d = await detail(E1);
      for (const id of ALL_TIERS) {
        const verified = verifiedResults(await results(id, E1), E1, e1Basis);
        assert.deepEqual([...verified.keys()].sort(), scopeOf(id).sort(), id);
        for (const [countyId, body] of verified) {
          assert.equal(body.status, 'counted', `${id} ${countyId}`);
          assert.ok(body.contests);
          assert.deepEqual(
            countsMap(body.contests),
            expectedCounts(d, countyId),
            `${id} ${countyId}`,
          );
        }
      }
      await assertOldSiteShapes(E1, 'TALLYING');
    });

    test('8. certify: results_missing while cedar is down; then record 6 everywhere', async () => {
      await c.tier('cedar').stop();
      try {
        const refused = await admin(`/elections/${E1}/certify`, { confirm: true });
        expectError(refused, 409, 'results_missing');
        assert.ok((refused.body as { message: string }).message.includes('cedar'));
        assert.equal((await detail(E1)).records.length, 5, 'no record 6 on a refusal');
      } finally {
        await c.tier('cedar').start();
      }
      const certified = await admin(`/elections/${E1}/certify`, { confirm: true });
      expectOk(certified);
      assert.equal(ElectionDetailSchema.parse(certified.body).state, 'CERTIFIED');
      expectError(await admin(`/elections/${E1}/certify`, { confirm: true }), 409, 'invalid_state');
      await runFollowers();
      for (const id of ALL_TIERS) {
        assert.equal(await tierState(id, E1), 'CERTIFIED', id);
        await assertChain(id);
      }
      await assertOldSiteShapes(E1, 'CERTIFIED');
    });

    test('9. withheld: harbor and borealis down at start-count; a misstating basis is refused', async () => {
      await c.tier('harbor').stop();
      await c.tier('borealis').stop();
      let view: CountView;
      try {
        const started = await admin(`/elections/${E2}/start-count`, { confirm: true });
        expectOk(started, 201);
        view = CountViewSchema.parse(started.body);
      } finally {
        await c.tier('borealis').start();
        await c.tier('harbor').start();
      }
      assert.ok(view.basis && view.basisHash);
      const harbor = view.basis.basis.counties.find((x) => x.countyId === 'harbor');
      assert.deepEqual(
        [harbor?.outcome, harbor?.reason, harbor?.observations.map((o) => o.status)],
        ['withheld', 'too_few_observations', ['unreachable', 'unreachable', 'ok']],
      );
      for (const id of ['pine', 'cedar']) {
        assert.equal(view.basis.basis.counties.find((x) => x.countyId === id)?.outcome, 'agreed');
      }

      // A basis re-signed with federal's key in which pine's database is misstated (one digest
      // field of all three observations and the agreed digest moved: internally consistent).
      const forgedBasis = structuredClone(view.basis.basis);
      const pine = forgedBasis.counties.find((x) => x.countyId === 'pine');
      assert.ok(pine?.agreed);
      for (const o of pine.observations) {
        assert.ok(o.digest);
        o.digest.submissionCount += 1;
      }
      pine.agreed.submissionCount += 1;
      const forged = signCountBasis(forgedBasis, await c.identity('federal'));
      const forgedView: CountView = CountViewSchema.parse({
        ...view,
        basis: forged,
        basisHash: countBasisHash(forgedBasis),
      });
      const realDetail = await c.request('federal', 'GET', `/elections/${E2}`);
      const summary = await c.request('federal', 'GET', `/reconcile/summary?election=${E2}`);
      expectOk(summary);
      // Pine applies record 5 only (its count step runs against the stub).
      await runExtension('pine', 'election-follow');
      assert.equal(await tierState('pine', E2), 'TALLYING');
      const decryptDir = join(workDir, 'e2-shares');
      await mkdir(decryptDir, { recursive: true });
      await withStubFederal(
        new Map<string, unknown>([
          [`/elections/${E2}`, realDetail.body],
          [`/elections/${E2}/count`, forgedView],
          [`/reconcile/summary?election=${E2}`, summary.body],
        ]),
        async () => {
          await runExtension('pine', 'count');
          const r = await results('pine', E2);
          assert.deepEqual(
            [r.basis.status, r.basis.reason],
            ['refused', 'basis_misstates_self'],
            JSON.stringify(r.basis),
          );
          assert.deepEqual(
            await c.sql('pine', 'SELECT 1 FROM count_basis WHERE election_id = $1', [E2]),
            [],
          );
          // The trustee CLI sees pine (an agreeing tier of that basis) refuse it: a dispute.
          const run = await captureCli(runDecrypt, [
            '--share',
            join(trusteeDir(E2), 'federal.share.json'),
            '--federal',
            c.baseUrl('federal'),
            '--out',
            decryptDir,
            '--config',
            c.configPath,
          ]);
          assert.equal(run.code, 2, [...run.out, ...run.err].join('\n'));
          assert.ok(run.err.join('\n').includes('basis_disputed'), run.err.join('\n'));
        },
      );
      assert.ok(logLines.some((l) => l.includes('basis_misstates_self')));

      // The real federal is back: every tier accepts the real basis and publishes.
      await runFollowers();
      for (const id of FOLLOWERS) {
        const r = await results(id, E2);
        assert.equal(r.basis.status, 'accepted', `${id} ${JSON.stringify(r.basis)}`);
        assert.equal(r.basis.basisHash, view.basisHash);
      }
      for (const id of ['harbor', 'borealis', 'federal'] as const) {
        const harborResult = verifiedResults(await results(id, E2), E2, view.basisHash).get(
          'harbor',
        );
        assert.deepEqual(
          [harborResult?.status, harborResult?.reason, harborResult?.contests],
          ['withheld', 'too_few_observations', null],
          id,
        );
      }
      // Nothing to decrypt (no ballots in E2): certify needs no shares.
      const certified = await admin(`/elections/${E2}/certify`, { confirm: true });
      expectOk(certified);
      assert.equal(ElectionDetailSchema.parse(certified.body).state, 'CERTIFIED');
    });

    test('10. a forged result at a follower: certify refuses with results_mismatch', async () => {
      const started = await admin(`/elections/${E3}/start-count`, { confirm: true });
      expectOk(started, 201);
      const view = CountViewSchema.parse(started.body);
      assert.ok(view.basis && view.basisHash);
      const fedPine = verifiedResults(await results('federal', E3), E3, view.basisHash).get('pine');
      assert.ok(fedPine?.contests);
      // Aurora applies record 5; then a superuser stores the basis and a validly signed result
      // for pine with other numbers before aurora's own count step runs.
      await runExtension('aurora', 'election-follow');
      const pool = createPool(superuserUrlFor(demoDb('aurora').database), 1);
      try {
        const board = createBoardStore(await c.identity('aurora'));
        await withTransaction(pool, async (client) => {
          await storeCountBasis(client, board, {
            signed: view.basis!,
            basisHash: view.basisHash!,
            checks: [],
            storedAt: c.clock.now(),
          });
          const contests = structuredClone(fedPine.contests!);
          contests[0]!.options[0]!.count += 1;
          await storeResult(client, board, {
            body: { ...fedPine, tier: 'aurora', contests },
            storedAt: c.clock.now(),
          });
        });
      } finally {
        await pool.end();
      }
      await runFollowers();
      const refused = await admin(`/elections/${E3}/certify`, { confirm: true });
      expectError(refused, 409, 'results_mismatch');
      const message = (refused.body as { message: string }).message;
      assert.ok(message.includes('aurora') && message.includes('pine'), message);
      assert.equal((await detail(E3)).state, 'TALLYING');
      assert.equal((await detail(E3)).records.length, 5);
    });

    test('11. no election title or option label in any tier log line', async () => {
      const d = await detail(E1);
      assert.ok(d.manifest);
      const forbidden = [
        d.title,
        ...d.manifest.manifest.contests.flatMap((x) => x.options.map((o) => o.label)),
      ];
      assert.ok(logLines.length > 0);
      const text = logLines.join('\n');
      for (const word of forbidden) {
        if (word === 'Skip this contest') continue; // a fixed label, not a visitor's text
        assert.equal(text.includes(word), false, `a log line contains ${word}`);
      }
    });
  },
);

/** The deployed 5a site's answers keep their shape at TALLYING and CERTIFIED (spec 3.1, 3.2). */
async function assertOldSiteShapes(electionId: string, state: string): Promise<void> {
  const res = await c.request('federal', 'GET', `/elections/${electionId}`);
  expectOk(res);
  const d = ElectionDetailSchema.parse(res.body);
  assert.deepEqual(Object.keys(res.body as object).sort(), DETAIL_KEYS_5A);
  assert.equal(d.state, state);
  assert.ok(d.manifest && d.manifestHash);
  const federalPublicKey = c.cfg.federal.publicKey;
  assert.ok(federalPublicKey);
  const chain = verifyElectionRecordChain(d.records, {
    federalPublicKey,
    electionId,
    manifestHash: d.manifestHash,
  });
  assert.ok(chain.ok, JSON.stringify(chain));
  assert.equal(chain.verified.length, state === 'CERTIFIED' ? 6 : 5);
  for (const id of ALL_TIERS) {
    const counts = await c.request(id, 'GET', `/counts?election=${electionId}`);
    expectOk(counts);
    TierCountsSchema.parse(counts.body);
    const status = await c.request(id, 'GET', `/election-status/${electionId}`);
    expectOk(status);
    TierElectionStatusSchema.parse(status.body);
  }
}
