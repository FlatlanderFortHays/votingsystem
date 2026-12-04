// Phase 3 end to end (spec 15.3): the election lifecycle across all six demo tiers in this process,
// with their real service options. A federal admin bootstraps and signs in with a passkey (virtual
// authenticator), creates an election, runs the key ceremony with the trustee CLI functions,
// finalizes the federal-signed manifest, opens and closes; every state and county verifies and
// applies each step through its election follow loop (runOnce). The negative cases cover
// THREAT_MODEL S15 (rogue, duplicate, unknown and identity trustee keys), a dishonest federal
// (forged, tampered, regressed, replayed and equivocated records and manifests, a key substituted
// in a trustee's name) and sessions from the wrong role or tier. Tests run in order and build on
// each other's state. Phase 4a: trustees are config.trustees (the fixture's are its six tier ids),
// the create request names its election id, and a second election includes the fixture's optional
// option (vale): every state and county verifies and stores a manifest containing it.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import {
  decodePoint,
  decodeScalar,
  encodePoint,
  generateTrusteeKey,
  mulBase,
  proveKeyPossession,
  randomScalar,
  type RistrettoPoint,
} from '@vs/crypto/ballot';
import {
  buildElectionRecord,
  buildManifest,
  electionRecordHash,
  manifestExpectations,
  manifestHash,
  signElectionRecord,
  signManifest,
  verifyElectionRecordChain,
  verifyElectionRecordSignature,
  verifySignedManifest,
  type ManifestRejectReason,
  type TaggedSigner,
} from '@vs/crypto/election';
import {
  b64uToBytes,
  GENESIS_CURSOR,
  verifyChainSegment,
  verifyEntrySignature,
} from '@vs/crypto/ledger';
import {
  createBoardStore,
  createPool,
  createTierContext,
  parseServerEnv,
  Reconciler,
} from '@vs/server-core';
import { runElectionSync, type ElectionSyncReport } from '@vs/server-core/lifecycle';
import {
  BoardPageSchema,
  calendarYear,
  DemoYearStatusSchema,
  ElectionDetailSchema,
  ElectionListSchema,
  getTier,
  IDENTITY_FIELDS,
  listTrustees,
  LoginOptionsResponseSchema,
  matchTemplateContests,
  LoginVerifyResponseSchema,
  PasskeyRegisterOptionsResponseSchema,
  PasskeyRegisterVerifyResponseSchema,
  SessionViewSchema,
  TierElectionStatusSchema,
  TrusteePublicKeySchema,
  TrusteeShareFileSchema,
  type BoardEntryWire,
  type ElectionDetail,
  type ElectionList,
  type ElectionManifest,
  type ElectionState,
  type SignedElectionRecord,
  type SignedManifest,
  type TierElectionStatus,
  type TrusteePublicKeyWire,
  type TrusteeShareFile,
} from '@vs/shared';
import { demoDb, superuserUrlFor, underHarness } from '@vs/test-harness/env';
import { runCheckManifest, runKeygen } from '@vs/trustee';
import { VirtualAuthenticator } from '@vs/virtual-authenticator';
import {
  RP_ID,
  startCluster,
  WEB_ORIGIN,
  type E2eCluster,
  type HttpResult,
} from '../src/harness.js';

type CreationOptions = Parameters<VirtualAuthenticator['createCredential']>[0];
type RequestOptions = Parameters<VirtualAuthenticator['getAssertion']>[0];

const ELECTION = 'e2e-phase3';
// A second election, used only for manifests that do not match config (spec 15.3 step 9 extras).
const MISMATCH = 'e2e-mismatch';
// An election whose ballot includes the fixture's optional option (DESIGN 7 step 1).
const WITH_VALE = 'e2e-vale';
const VALE_REF = { contestId: 'president', optionId: 'vale' };
const ALL_TIERS = ['federal', 'aurora', 'borealis', 'pine', 'cedar', 'harbor'] as const;
const FOLLOWERS = ['aurora', 'borealis', 'pine', 'cedar', 'harbor'] as const;
const DAY = 86_400_000;

let c: E2eCluster;
let adminToken = '';
let adminPrincipalId = '';
let pineRegistrarToken = '';
let trusteeDir = '';
let substituteDir = '';
let trusteeIds: string[] = [];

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

/** Enroll with a bootstrap code, then log in (enrollment does not log in). */
async function enrollAndLogin(
  tierId: string,
  code: string,
): Promise<{ role: string; via: string; token: string; session: unknown }> {
  const va = newAuthenticator();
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
  const enrolled = PasskeyRegisterVerifyResponseSchema.parse(verifyRes.body);

  const loginOptionsRes = await c.request(tierId, 'POST', '/login/options', { body: {} });
  expectOk(loginOptionsRes);
  const loginOptions = LoginOptionsResponseSchema.parse(loginOptionsRes.body);
  const loginRes = await c.request(tierId, 'POST', '/login/verify', {
    body: {
      challengeId: loginOptions.challengeId,
      response: va.getAssertion(loginOptions.options as unknown as RequestOptions),
    },
  });
  expectOk(loginRes);
  const login = LoginVerifyResponseSchema.parse(loginRes.body);
  return { role: enrolled.role, via: enrolled.via, token: login.token, session: login.session };
}

function admin(path: string, body: unknown = {}, token = adminToken): Promise<HttpResult> {
  return c.request('federal', 'POST', path, { body, token });
}

async function adminOk(path: string, body: unknown = {}, status = 200): Promise<ElectionDetail> {
  const res = await admin(path, body);
  expectOk(res, status);
  return ElectionDetailSchema.parse(res.body);
}

async function federalDetail(electionId = ELECTION): Promise<ElectionDetail> {
  const res = await c.request('federal', 'GET', `/elections/${electionId}`);
  expectOk(res);
  return ElectionDetailSchema.parse(res.body);
}

async function tierStatus(tierId: string, electionId = ELECTION): Promise<TierElectionStatus> {
  const res = await c.request(tierId, 'GET', `/election-status/${electionId}`);
  expectOk(res);
  const status = TierElectionStatusSchema.parse(res.body);
  assert.equal(status.tier, tierId);
  assert.equal(status.electionId, electionId);
  return status;
}

async function runFollowers(ids: readonly string[] = FOLLOWERS): Promise<void> {
  for (const id of ids) await c.tier(id).runOnce();
}

/** trustee:check --federal for one trustee (the tiers are found at their config dev ports). */
function trusteeCheck(
  trusteeId: string,
  dir?: string,
): Promise<{ code: number; out: string[]; err: string[] }> {
  return captureCli(runCheckManifest, [
    '--share',
    sharePath(trusteeId, dir),
    '--federal',
    `http://127.0.0.1:${c.tier('federal').port}`,
    '--config',
    c.configPath,
  ]);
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

function entryElectionId(e: BoardEntryWire): string | null {
  if (e.entryType === 'state_change') return (e.body as { electionId: string }).electionId;
  if (e.entryType === 'manifest') {
    return (e.body as { manifest: { electionId: string } }).manifest.electionId;
  }
  return null;
}

function objectKeys(value: unknown, out: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) for (const v of value) objectKeys(v, out);
  else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      objectKeys(v, out);
    }
  }
  return out;
}

const PII_KEY_RE = /name|birth|dob|address|city|postal|licen[cs]e|ssn/i;

/**
 * The tier's board is one valid chain signed by its configured key, and its lifecycle entries for
 * the election are exactly federal's steps in federal's order: state_change for each record, with
 * the manifest right before OPEN (spec 9.3, 10 step 8). No identity field in any lifecycle body.
 */
async function assertLifecycleBoard(
  tierId: string,
  detail: ElectionDetail,
  upTo: number,
): Promise<void> {
  const entries = await boardEntries(tierId);
  const publicKey = getTier(c.cfg, tierId).publicKey;
  assert.ok(publicKey);
  const key = b64uToBytes(publicKey, 32);
  const chain = verifyChainSegment(
    entries.map((e) => ({
      seq: e.seq,
      prevHash: b64uToBytes(e.prevHash, 32),
      entryType: e.entryType,
      body: e.body,
      entryHash: b64uToBytes(e.entryHash, 32),
      sig: b64uToBytes(e.sig, 64),
    })),
    key,
    GENESIS_CURSOR,
  );
  assert.ok(chain.ok, `${tierId} board chain: ${JSON.stringify(chain)}`);

  const lifecycle = entries.filter((e) => entryElectionId(e) === detail.electionId);
  const expected: { type: string; to?: ElectionState }[] = [];
  for (const signed of detail.records.slice(0, upTo)) {
    if (signed.record.to === 'OPEN') expected.push({ type: 'manifest' });
    expected.push({ type: 'state_change', to: signed.record.to });
  }
  if (upTo === 2 && detail.manifest !== null) expected.push({ type: 'manifest' });
  assert.deepEqual(
    lifecycle.map((e) =>
      e.entryType === 'manifest'
        ? { type: 'manifest' }
        : { type: e.entryType, to: (e.body as { to: ElectionState }).to },
    ),
    expected,
    `${tierId} lifecycle board order`,
  );

  const federalKey = c.cfg.federal.publicKey;
  assert.ok(federalKey);
  let recordIndex = 0;
  for (const e of lifecycle) {
    assert.ok(
      verifyEntrySignature(b64uToBytes(e.entryHash, 32), b64uToBytes(e.sig, 64), key),
      `${tierId} entry ${e.seq} is signed by ${tierId}'s configured key`,
    );
    for (const k of objectKeys(e.body)) {
      assert.ok(!(IDENTITY_FIELDS as readonly string[]).includes(k), `${tierId} body field ${k}`);
      assert.doesNotMatch(k, PII_KEY_RE, `${tierId} body field ${k}`);
    }
    if (e.entryType === 'manifest') {
      assert.deepEqual(e.body, detail.manifest, `${tierId} manifest body is federal's`);
      continue;
    }
    const body = e.body as {
      electionId: string;
      from: ElectionState | null;
      to: ElectionState;
      at: string;
      federal: SignedElectionRecord;
    };
    assert.deepEqual(Object.keys(body).sort(), ['at', 'electionId', 'federal', 'from', 'to']);
    assert.deepEqual(body.federal, detail.records[recordIndex], `${tierId} record ${recordIndex}`);
    assert.ok(verifyElectionRecordSignature(body.federal, federalKey).ok);
    assert.equal(body.from, body.federal.record.from);
    assert.equal(body.at, body.federal.record.at);
    recordIndex++;
  }
}

function pubPath(trusteeId: string, dir = trusteeDir): string {
  return join(dir, `${trusteeId}.pub.json`);
}

function sharePath(trusteeId: string, dir = trusteeDir): string {
  return join(dir, `${trusteeId}.share.json`);
}

async function readPub(trusteeId: string, dir = trusteeDir): Promise<TrusteePublicKeyWire> {
  return TrusteePublicKeySchema.parse(JSON.parse(await readFile(pubPath(trusteeId, dir), 'utf8')));
}

// Read in-process only, to build a hostile key with a valid proof; never printed.
async function readShare(trusteeId: string, dir = trusteeDir): Promise<TrusteeShareFile> {
  return TrusteeShareFileSchema.parse(
    JSON.parse(await readFile(sharePath(trusteeId, dir), 'utf8')),
  );
}

/** K' = target - Σ others: the S15 rogue key that would make the joint key `target`. */
function rogueKey(target: RistrettoPoint, others: readonly string[]): RistrettoPoint {
  let sum: RistrettoPoint | null = null;
  for (const k of others) {
    const p = decodePoint(k);
    sum = sum === null ? p : sum.add(p);
  }
  assert.ok(sum);
  return target.subtract(sum);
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

// ---- the forged federal (scenario 9) ----

interface StubState {
  list: ElectionList;
  details: Map<string, unknown>;
  requests: number;
}

function startStub(port: number, state: StubState): Promise<Server> {
  const server = createServer((req, res) => {
    state.requests++;
    const path = (req.url ?? '').split('?')[0] ?? '';
    let body: unknown = null;
    if (req.method === 'GET' && path === '/elections') body = state.list;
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
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

describe(
  'Phase 3 election lifecycle end to end',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    before(
      async () => {
        c = await startCluster();
        trusteeIds = listTrustees(c.cfg).map((t) => t.id);
        trusteeDir = await mkdtemp(join(tmpdir(), 'vs-e2e-trustees-'));
        substituteDir = await mkdtemp(join(tmpdir(), 'vs-e2e-substitute-'));
      },
      { timeout: 120_000 },
    );
    after(async () => {
      await c?.close();
      for (const dir of [trusteeDir, substituteDir]) {
        if (dir !== '') await rm(dir, { recursive: true, force: true });
      }
    });

    test('0. every tier runs the Phase 3 routes; no election exists yet', async () => {
      assert.deepEqual(trusteeIds, ['federal', 'aurora', 'pine', 'cedar', 'borealis', 'harbor']);
      const list = await c.request('federal', 'GET', '/elections');
      expectOk(list);
      assert.deepEqual(ElectionListSchema.parse(list.body), { tier: 'federal', elections: [] });
      expectError(
        await c.request('federal', 'GET', `/elections/${ELECTION}`),
        404,
        'unknown_election',
      );
      expectError(await c.request('federal', 'GET', '/elections/Bad_Id'), 400, 'bad_request');
      for (const id of ALL_TIERS) {
        const status = await tierStatus(id);
        assert.deepEqual(status, {
          tier: id,
          electionId: ELECTION,
          state: null,
          manifestHash: null,
          lastRecord: null,
          lastRecordBoardSeq: null,
          updatedAt: null,
        });
      }
      // The website calls federal's admin routes (Bearer token) and every tier's status route.
      const preflight = await fetch(`http://127.0.0.1:${c.tier('federal').port}/elections`, {
        method: 'OPTIONS',
        headers: {
          origin: WEB_ORIGIN,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'authorization, content-type',
        },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-origin'), WEB_ORIGIN);
      await preflight.body?.cancel();
      const fromBrowser = await c.request('aurora', 'GET', `/election-status/${ELECTION}`, {
        headers: { origin: WEB_ORIGIN },
      });
      expectOk(fromBrowser);
      assert.equal(fromBrowser.headers.get('access-control-allow-origin'), WEB_ORIGIN);
      // The follow loop has nothing to do and federal follows no one.
      await runFollowers();
      assert.equal(
        c.tier('federal').handle.extensions.some((e) => e.name === 'election-follow'),
        false,
      );
      for (const id of FOLLOWERS) {
        assert.ok(
          c.tier(id).handle.extensions.some((e) => e.name === 'election-follow'),
          id,
        );
      }
    });

    test('1. admin bootstrap at federal, passkey enrollment and login', async () => {
      const { principalId, code } = await c.bootstrapAdmin();
      const admin1 = await enrollAndLogin('federal', code);
      assert.equal(admin1.role, 'admin');
      assert.equal(admin1.via, 'bootstrap_code');
      const session = SessionViewSchema.parse(admin1.session);
      assert.equal(session.role, 'admin');
      assert.equal(session.countyId, 'federal');
      adminToken = admin1.token;
      adminPrincipalId = principalId;

      const sessionRes = await c.request('federal', 'GET', '/session', { token: adminToken });
      expectOk(sessionRes);
      const view = SessionViewSchema.parse(sessionRes.body);
      assert.equal(view.role, 'admin');
      assert.equal(view.countyId, 'federal');

      // The code works once.
      const again = await c.request('federal', 'POST', '/passkeys/register/options', {
        body: { enrollmentCode: code },
      });
      assert.equal(again.status >= 400, true, JSON.stringify(again.body));

      const enrolls = (await boardEntries('federal'))
        .filter((e) => e.entryType === 'credential_enroll')
        .map((e) => e.body);
      assert.deepEqual(enrolls, [{ countyId: 'federal', role: 'admin', via: 'bootstrap_code' }]);
    });

    test('2. admin routes refuse missing, garbage, voter-tier and cross-tier sessions', async () => {
      // A pine registrar, for the cross-tier checks.
      const reg = await c.bootstrapRegistrar('pine');
      const registrar = await enrollAndLogin('pine', reg.code);
      assert.equal(registrar.role, 'registrar');
      pineRegistrarToken = registrar.token;

      const create = { electionId: ELECTION };
      const noToken = await c.request('federal', 'POST', '/elections', { body: create });
      assert.equal(noToken.status, 401, JSON.stringify(noToken.body));
      const garbage = await admin('/elections', create, 'not-a-real-session-token');
      assert.equal(garbage.status, 401, JSON.stringify(garbage.body));
      // A pine session means nothing at federal (sessions are per tier).
      const fromPine = await admin('/elections', create, pineRegistrarToken);
      assert.equal(fromPine.status, 401, JSON.stringify(fromPine.body));
      // And a federal admin session means nothing at a county.
      const atPine = await c.request('pine', 'GET', '/registrar/queue', { token: adminToken });
      assert.equal(atPine.status, 401, JSON.stringify(atPine.body));
      // Every lifecycle action refuses without a session, before anything else is looked at.
      for (const action of ['start-ceremony', 'trustees', 'finalize', 'open', 'close']) {
        const res = await c.request('federal', 'POST', `/elections/${ELECTION}/${action}`, {
          body: {},
        });
        assert.equal(res.status, 401, `${action}: ${JSON.stringify(res.body)}`);
      }
      // Nothing was created.
      const list = await c.request('federal', 'GET', '/elections');
      assert.deepEqual(ElectionListSchema.parse(list.body).elections, []);
      const rows = await c.sql('federal', 'SELECT 1 FROM election_state');
      assert.equal(rows.length, 0);
    });

    test('3. create the election and start the key ceremony', async () => {
      // The id is required (no default election id since 4a); a bad optional ref is refused.
      expectError(await admin('/elections', {}), 400, 'bad_request');
      expectError(
        await admin('/elections', {
          electionId: ELECTION,
          includeOptional: [{ contestId: 'president', optionId: 'rivers' }],
        }),
        400,
        'unknown_optional_option',
      );
      const created = await adminOk('/elections', { electionId: ELECTION }, 201);
      assert.equal(created.electionId, ELECTION);
      assert.equal(created.state, 'DRAFT');
      assert.equal(created.title, c.cfg.ballotTemplate.title);
      assert.deepEqual(created.includeOptional, []);
      assert.equal(created.manifest, null);
      assert.equal(created.records.length, 1);
      assert.deepEqual(
        created.trustees.map((t) => [t.trusteeId, t.key, t.uploadedAt]),
        trusteeIds.map((id) => [id, null, null]),
      );
      expectError(await admin('/elections', { electionId: ELECTION }), 409, 'election_exists');

      const ceremony = await adminOk(`/elections/${ELECTION}/start-ceremony`);
      assert.equal(ceremony.state, 'KEY_CEREMONY');
      assert.equal(ceremony.records.length, 2);
      expectError(await admin(`/elections/${ELECTION}/start-ceremony`), 409, 'invalid_state');
      expectError(
        await admin('/elections/no-such-election/start-ceremony'),
        404,
        'unknown_election',
      );

      // The records are one chain signed by the federal key pinned in config.
      const federalKey = c.cfg.federal.publicKey;
      assert.ok(federalKey);
      const chain = verifyElectionRecordChain(ceremony.records, {
        federalPublicKey: federalKey,
        electionId: ELECTION,
        manifestHash: null,
      });
      assert.ok(chain.ok, JSON.stringify(chain));
      const list = ElectionListSchema.parse((await c.request('federal', 'GET', '/elections')).body);
      assert.deepEqual(
        list.elections.map((e) => [e.electionId, e.state, e.manifestHash]),
        [[ELECTION, 'KEY_CEREMONY', null]],
      );
    });

    test('4. keygen for all six trustees through the trustee CLI (R-11 demo custody)', async () => {
      const run = await captureCli(runKeygen, [
        '--election',
        ELECTION,
        '--all',
        '--out',
        trusteeDir,
        '--config',
        c.configPath,
      ]);
      assert.equal(run.code, 0, run.err.join('\n'));
      assert.deepEqual(run.err, []);
      const output = run.out.join('\n');
      for (const id of trusteeIds) {
        const share = await readShare(id);
        const pub = await readPub(id);
        assert.equal(share.electionId, ELECTION);
        assert.equal(share.trusteeId, id);
        assert.equal(pub.trusteeId, id);
        assert.equal(share.publicKey, pub.publicKey);
        assert.ok(output.includes(sharePath(id)), `the output names ${id}'s share file`);
        assert.equal(output.includes(share.secretScalar), false, 'no secret in the output');
      }
      // A second run refuses to overwrite and changes nothing.
      const before = await readFile(sharePath('pine'), 'utf8');
      const again = await captureCli(runKeygen, [
        '--election',
        ELECTION,
        '--trustee',
        'pine',
        '--out',
        trusteeDir,
        '--config',
        c.configPath,
      ]);
      assert.equal(again.code, 1);
      assert.equal(await readFile(sharePath('pine'), 'utf8'), before);
    });

    test('5. S15: federal refuses bad trustee keys; open needs a manifest', async () => {
      const pine = await readPub('pine');
      const aurora = await readPub('aurora');
      const upload = (body: unknown): Promise<HttpResult> =>
        admin(`/elections/${ELECTION}/trustees`, body);

      // No proof of knowledge at all.
      expectError(
        await upload({ trusteeId: 'pine', publicKey: pine.publicKey }),
        400,
        'bad_request',
      );
      // A proof whose response was changed.
      expectError(
        await upload({ ...pine, pok: { a: pine.pok.a, z: aurora.pok.z } }),
        400,
        'invalid_trustee_key',
      );
      // The identity point (it would leave the joint key unchanged).
      expectError(
        await upload({ trusteeId: 'pine', publicKey: 'A'.repeat(43), pok: pine.pok }),
        400,
        'invalid_trustee_key',
      );
      // A key proven for another election.
      expectError(
        await upload(generateTrusteeKey('e2e-other', 'pine').json),
        400,
        'invalid_trustee_key',
      );
      // A key proven for another trustee id.
      expectError(await upload({ ...pine, trusteeId: 'cedar' }), 400, 'invalid_trustee_key');
      // A trustee that is not a configured office.
      expectError(await upload({ ...pine, trusteeId: 'atlantis' }), 400, 'unknown_trustee');
      // Open before the manifest is finalized.
      expectError(await admin(`/elections/${ELECTION}/open`), 409, 'manifest_missing');
      // Nothing was stored.
      const rows = await c.sql('federal', 'SELECT 1 FROM election_trustee_keys');
      assert.equal(rows.length, 0);
      const detail = await federalDetail();
      assert.ok(detail.trustees.every((t) => t.key === null));
    });

    test('6. upload, finalize the manifest, and every trustee checks it', async () => {
      const keys = new Map<string, TrusteePublicKeyWire>();
      for (const id of trusteeIds) keys.set(id, await readPub(id));
      const last = trusteeIds.at(-1);
      assert.equal(last, 'harbor');
      const firstFive = trusteeIds.slice(0, -1);
      for (const id of firstFive) {
        const detail = await adminOk(`/elections/${ELECTION}/trustees`, keys.get(id), 201);
        assert.deepEqual(detail.trustees.find((t) => t.trusteeId === id)?.key, keys.get(id));
      }

      const opensAt = c.clock.now().toISOString();
      const closesAt = new Date(c.clock.now().getTime() + DAY).toISOString();
      const finalize = (body: unknown): Promise<HttpResult> =>
        admin(`/elections/${ELECTION}/finalize`, body);
      const missing = await finalize({ opensAt, closesAt });
      expectError(missing, 409, 'trustees_missing');
      const message = (missing.body as { message: string }).message;
      assert.ok(message.includes('harbor'), message);
      for (const id of firstFive) assert.equal(message.includes(id), false, message);

      expectError(
        await admin(`/elections/${ELECTION}/trustees`, keys.get('pine')),
        409,
        'trustee_exists',
      );
      // S15 rogue key for the last slot: K' = K_target - Σ uploaded, with harbor's real proof
      // copied over (no one can prove knowledge of K''s secret).
      const harbor = keys.get('harbor');
      assert.ok(harbor);
      const rogue = rogueKey(
        mulBase(randomScalar()),
        firstFive.map((id) => keys.get(id)?.publicKey ?? ''),
      );
      expectError(
        await admin(`/elections/${ELECTION}/trustees`, {
          trusteeId: 'harbor',
          publicKey: encodePoint(rogue),
          pok: harbor.pok,
        }),
        400,
        'invalid_trustee_key',
      );
      // Pine's key re-proven under harbor's id: a valid proof, but the same key twice.
      const pineShare = await readShare('pine');
      expectError(
        await admin(`/elections/${ELECTION}/trustees`, {
          trusteeId: 'harbor',
          publicKey: pineShare.publicKey,
          pok: proveKeyPossession(ELECTION, 'harbor', decodeScalar(pineShare.secretScalar)),
        }),
        409,
        'duplicate_key',
      );
      await adminOk(`/elections/${ELECTION}/trustees`, harbor, 201);

      expectError(await finalize({ opensAt: closesAt, closesAt: opensAt }), 400, 'bad_request');
      expectError(
        await finalize({
          opensAt: new Date(c.clock.now().getTime() - 2 * DAY).toISOString(),
          closesAt: new Date(c.clock.now().getTime() - DAY).toISOString(),
        }),
        400,
        'bad_window',
      );
      const finalized = ElectionDetailSchema.parse((await finalize({ opensAt, closesAt })).body);
      assert.equal(finalized.state, 'KEY_CEREMONY');
      assert.ok(finalized.manifest);
      assert.equal(finalized.records.length, 2);
      const check = verifySignedManifest(finalized.manifest, manifestExpectations(c.cfg, ELECTION));
      assert.ok(check.ok, JSON.stringify(check));
      assert.equal(check.manifestHash, finalized.manifestHash);
      assert.equal(check.manifest.opensAt, opensAt);
      assert.equal(check.manifest.closesAt, closesAt);
      assert.deepEqual(
        check.manifest.trustees,
        trusteeIds.map((id) => keys.get(id)),
      );
      expectError(await finalize({ opensAt, closesAt }), 409, 'manifest_exists');
      expectError(
        await admin(`/elections/${ELECTION}/trustees`, keys.get('harbor')),
        409,
        'manifest_finalized',
      );

      // Each trustee checks the published manifest against config and its own share. The
      // manifest is fine, but no follower has synced it yet, so nobody can confirm federal showed
      // the tiers the same manifest (an equivocating federal, A4): exit 1, "run it again".
      for (const id of trusteeIds) {
        const run = await trusteeCheck(id);
        assert.equal(run.code, 1, `${id}: ${run.err.join('\n')}`);
        assert.deepEqual(run.out, []);
        assert.match(
          run.err.join('\n'),
          /the manifest checks passed, but 5 of 5 tiers could not confirm/,
        );
        assert.equal(
          run.err.join('\n').includes((await readShare(id)).secretScalar),
          false,
          'no secret in the output',
        );
      }

      // A trustee whose key was replaced in their name (the admin uploaded a key it generated,
      // with a valid proof) finds out: their own share does not match the manifest.
      const generated = await captureCli(runKeygen, [
        '--election',
        ELECTION,
        '--trustee',
        'pine',
        '--out',
        substituteDir,
        '--config',
        c.configPath,
      ]);
      assert.equal(generated.code, 0, generated.err.join('\n'));
      const substituted = await trusteeCheck('pine', substituteDir);
      assert.equal(substituted.code, 2);
      assert.match(
        [...substituted.out, ...substituted.err].join('\n'),
        /FAILED \(key_substituted\)/,
      );
    });

    test('7. open with harbor down: every running tier verifies and applies it', async () => {
      // Before open, the followers that ran store the manifest at KEY_CEREMONY.
      await c.tier('harbor').stop();
      const running = FOLLOWERS.filter((id) => id !== 'harbor');
      await runFollowers(running);
      const before = await federalDetail();
      for (const id of running) {
        const status = await tierStatus(id);
        assert.equal(status.state, 'KEY_CEREMONY', id);
        assert.equal(status.manifestHash, before.manifestHash, id);
        await assertLifecycleBoard(id, before, 2);
      }
      // Four of five tiers confirm the trustee's manifest; harbor is down, so still exit 1.
      const partial = await trusteeCheck('pine');
      assert.equal(partial.code, 1, partial.err.join('\n'));
      assert.match(partial.err.join('\n'), /1 of 5 tiers could not confirm/);
      assert.match(partial.err.join('\n'), /tier harbor is unreachable/);

      const opened = await adminOk(`/elections/${ELECTION}/open`);
      assert.equal(opened.state, 'OPEN');
      assert.equal(opened.records.length, 3);
      assert.equal(opened.records[2]?.record.manifestHash, opened.manifestHash);
      expectError(await admin(`/elections/${ELECTION}/open`), 409, 'invalid_state');
      expectError(await admin(`/elections/${ELECTION}/start-ceremony`), 409, 'invalid_state');

      await runFollowers(running);
      for (const id of ['federal', ...running]) {
        const status = await tierStatus(id);
        assert.equal(status.state, 'OPEN', id);
        assert.equal(status.manifestHash, opened.manifestHash, id);
        assert.deepEqual(status.lastRecord, opened.records[2], id);
        assert.ok(status.lastRecordBoardSeq !== null);
        await assertLifecycleBoard(id, opened, 3);
      }
    });

    test('8. harbor comes back and catches up in one pass', async () => {
      await c.tier('harbor').start();
      const opened = await federalDetail();
      assert.equal((await tierStatus('harbor')).state, null, 'harbor has applied nothing yet');
      await c.tier('harbor').runOnce();
      const status = await tierStatus('harbor');
      assert.equal(status.state, 'OPEN');
      assert.equal(status.manifestHash, opened.manifestHash);
      assert.deepEqual(status.lastRecord, opened.records[2]);
      await assertLifecycleBoard('harbor', opened, 3);
      // A second pass has nothing to do.
      const count = (await boardEntries('harbor')).length;
      await c.tier('harbor').runOnce();
      assert.equal((await boardEntries('harbor')).length, count);

      // Every state and county now holds the manifest each trustee checked: all six confirm.
      for (const [i, id] of trusteeIds.entries()) {
        const run = await trusteeCheck(id);
        assert.equal(run.code, 0, `${id}: ${run.err.join('\n')}`);
        assert.ok(run.out[0]?.startsWith(`OK: the manifest for ${ELECTION} is signed`));
        assert.ok(run.out.some((l) => l.includes(String(opened.manifestHash))));
        assert.ok(run.out.some((l) => l.includes(`(${id}) is trustee ${i + 1} of 6`)));
        assert.equal(
          run.out.at(-1),
          '  all 5 state and county tiers hold this same manifest (no equivocation by federal).',
        );
        assert.equal(
          run.out.join('\n').includes((await readShare(id)).secretScalar),
          false,
          'no secret in the output',
        );
      }
    });

    test(
      '9. a forged federal: every follower refuses forged, regressed, replayed and mismatched steps',
      { timeout: 120_000 },
      async () => {
        // A second election at the real federal (DRAFT, KEY_CEREMONY), applied by every follower:
        // the forged federal then serves manifests for it that do not match config.
        await adminOk('/elections', { electionId: MISMATCH }, 201);
        const mismatchDetail = await adminOk(`/elections/${MISMATCH}/start-ceremony`);
        await runFollowers();
        for (const id of FOLLOWERS) {
          const status = await tierStatus(id, MISMATCH);
          assert.equal(status.state, 'KEY_CEREMONY', id);
          assert.equal(status.manifestHash, null, id);
        }

        const real = await federalDetail();
        assert.ok(real.manifest && real.manifestHash);
        const [r1, r2, r3] = real.records;
        assert.ok(r1 && r2 && r3);
        const [m1, m2] = mismatchDetail.records;
        assert.ok(m1 && m2);
        const federal: TaggedSigner = await c.identity('federal');
        const aurora: TaggedSigner = await c.identity('aurora');
        const later = new Date(c.clock.now().getTime() + 60_000).toISOString();
        const record4 = buildElectionRecord({
          electionId: ELECTION,
          prev: r3.record,
          at: later,
          manifestHash: real.manifestHash,
        });

        const boardCounts = new Map<string, number>();
        for (const id of FOLLOWERS) boardCounts.set(id, (await boardEntries(id)).length);

        const summary = (
          electionId: string,
          state: ElectionState,
          hash: string | null,
          d: ElectionDetail,
        ): ElectionList['elections'][number] => ({
          electionId,
          state,
          manifestHash: hash,
          createdAt: d.createdAt,
          updatedAt: d.updatedAt,
        });
        // The real view of the election the variant does not touch: followers skip it.
        const quietMismatch = summary(MISMATCH, 'KEY_CEREMONY', null, mismatchDetail);
        const quietElection = summary(ELECTION, 'OPEN', real.manifestHash, real);

        const stub: StubState = {
          list: { tier: 'federal', elections: [] },
          details: new Map(),
          requests: 0,
        };
        const assertNothingChanged = async (what: string): Promise<void> => {
          for (const id of FOLLOWERS) {
            const status = await tierStatus(id);
            assert.equal(status.state, 'OPEN', `${what}: ${id}`);
            assert.equal(status.manifestHash, real.manifestHash, `${what}: ${id}`);
            assert.deepEqual(status.lastRecord, r3, `${what}: ${id}`);
            const other = await tierStatus(id, MISMATCH);
            assert.equal(other.state, 'KEY_CEREMONY', `${what}: ${id}`);
            assert.equal(other.manifestHash, null, `${what}: ${id}`);
            assert.deepEqual(other.lastRecord, m2, `${what}: ${id}`);
            assert.equal(
              (await boardEntries(id)).length,
              boardCounts.get(id),
              `${what}: ${id} wrote no board entry`,
            );
          }
        };

        // A probe: one follow pass at pine through runElectionSync itself (on pine's demo database),
        // so each refusal's reason is visible; the running tiers log nothing (LOG_LEVEL silent).
        const probeUrl = superuserUrlFor(demoDb('pine').database);
        const probePool = createPool(probeUrl, 1);
        const pineIdentity = await c.identity('pine');
        const probe = createTierContext({
          tier: getTier(c.cfg, 'pine'),
          jurisdictions: c.cfg,
          identity: pineIdentity,
          pool: probePool,
          board: createBoardStore(pineIdentity),
          env: parseServerEnv({ TIER_ID: 'pine', DATABASE_URL: probeUrl, VS_KEYS_DIR: c.keysDir }),
          peerBaseUrl: (id) => `http://127.0.0.1:${c.tier(id).port}`,
          now: c.clock.now,
        });
        const probeSync = (): Promise<ElectionSyncReport> =>
          runElectionSync({ ctx: probe, peers: probe.peers });

        const federalTier = c.tier('federal');
        try {
          await federalTier.stop();
          const server = await startStub(federalTier.port, stub);
          try {
            // ---- lifecycle records of the open election (summary CLOSED: followers fetch) ----
            const electionVariants: [
              string,
              { records: unknown[]; manifest?: SignedManifest; refused: string[] },
            ][] = [
              // (a) the right next record, signed with aurora's key.
              [
                'record 4 signed by aurora',
                {
                  records: [r1, r2, r3, signElectionRecord(record4, aurora)],
                  refused: ['record:bad_signature'],
                },
              ],
              // (b) the right next record signed with federal's key, then a field changed.
              [
                'record 4 tampered after signing',
                {
                  records: [
                    r1,
                    r2,
                    r3,
                    (() => {
                      const signed = signElectionRecord(record4, federal);
                      return { ...signed, record: { ...signed.record, at: r3.record.at } };
                    })(),
                  ],
                  refused: ['record:bad_signature'],
                },
              ],
              // (c) a validly signed regression OPEN -> DRAFT.
              [
                'regression record 4',
                {
                  records: [
                    r1,
                    r2,
                    r3,
                    signElectionRecord(
                      {
                        version: 1,
                        electionId: ELECTION,
                        seq: 4,
                        from: 'OPEN',
                        to: 'DRAFT',
                        at: later,
                        manifestHash: null,
                        prevRecordHash: electionRecordHash(r3.record),
                      },
                      federal,
                    ),
                  ],
                  refused: ['record:bad_transition'],
                },
              ],
              // (d) record 2 served again after record 3: an exact replay of an applied record.
              ['record 2 replayed', { records: [r1, r2, r3, r2], refused: [] }],
              // (e) the stored manifest with a field changed after signing.
              [
                'tampered manifest',
                {
                  records: [r1, r2, r3],
                  manifest: {
                    ...real.manifest,
                    manifest: { ...real.manifest.manifest, closesAt: later },
                  },
                  // Its signature no longer verifies: a forgery, not federal equivocation.
                  refused: ['manifest:bad_signature'],
                },
              ],
              // (f) equivocation: another validly signed manifest for the same election.
              [
                'a second manifest signed by federal',
                {
                  records: [r1, r2, r3],
                  manifest: signManifest(
                    buildManifest(c.cfg, {
                      electionId: ELECTION,
                      opensAt: real.manifest.manifest.opensAt,
                      closesAt: real.manifest.manifest.closesAt,
                      trustees: trusteeIds.map((id) => generateTrusteeKey(ELECTION, id).json),
                    }),
                    federal,
                  ),
                  refused: ['conflict:manifest_conflict'],
                },
              ],
              // (g) equivocation: another validly signed record 3.
              [
                'a different record 3 signed by federal',
                {
                  records: [
                    r1,
                    r2,
                    signElectionRecord(
                      buildElectionRecord({
                        electionId: ELECTION,
                        prev: r2.record,
                        at: later,
                        manifestHash: real.manifestHash,
                      }),
                      federal,
                    ),
                  ],
                  refused: ['conflict:record_conflict'],
                },
              ],
            ];
            for (const [what, variant] of electionVariants) {
              const manifest = variant.manifest ?? real.manifest;
              stub.list = {
                tier: 'federal',
                elections: [
                  summary(ELECTION, 'CLOSED', manifestHash(manifest.manifest), real),
                  quietMismatch,
                ],
              };
              stub.details = new Map([
                [
                  ELECTION,
                  {
                    ...real,
                    state: 'CLOSED',
                    manifest,
                    manifestHash: manifestHash(manifest.manifest),
                    records: variant.records,
                  },
                ],
              ]);
              const requests = stub.requests;
              await runFollowers();
              assert.ok(stub.requests >= requests + 2 * FOLLOWERS.length, `${what}: fetched`);
              // The same pass through the probe shows why it was refused.
              const report = await probeSync();
              assert.equal(report.reachable, true, what);
              assert.deepEqual(report.applied, [], what);
              assert.deepEqual(
                report.refused.map((r) => `${r.what}:${r.reason}`),
                variant.refused,
                `${what}: ${JSON.stringify(report.refused)}`,
              );
              assert.ok(
                report.refused.every((r) => r.electionId === ELECTION),
                JSON.stringify(report.refused),
              );
              await assertNothingChanged(what);
            }

            // ---- manifests that do not match config, for the election at KEY_CEREMONY ----
            const expectations = manifestExpectations(c.cfg, MISMATCH);
            const goodKeys = trusteeIds.map((id) => generateTrusteeKey(MISMATCH, id).json);
            const good = buildManifest(c.cfg, {
              electionId: MISMATCH,
              opensAt: real.manifest.manifest.opensAt,
              closesAt: real.manifest.manifest.closesAt,
              trustees: goodKeys,
            });
            assert.ok(verifySignedManifest(signManifest(good, federal), expectations).ok);
            const target = mulBase(randomScalar());
            const rogue = rogueKey(
              target,
              good.trustees.slice(0, -1).map((t) => t.publicKey),
            );
            const manifestVariants: [ManifestRejectReason, SignedManifest][] = [
              ['bad_signature', signManifest(good, aurora)],
              [
                'title_mismatch',
                signManifest({ ...good, title: `${good.title} (forged)` }, federal),
              ],
              [
                'contests_mismatch',
                signManifest(
                  {
                    ...good,
                    contests: good.contests.map((x, i) =>
                      i === 0 ? { ...x, title: `${x.title} (forged)` } : x,
                    ),
                  },
                  federal,
                ),
              ],
              [
                'tier_keys_mismatch',
                signManifest(
                  {
                    ...good,
                    tierPublicKeys: good.tierPublicKeys.map((t) =>
                      t.tierId === 'pine'
                        ? { ...t, publicKey: getTier(c.cfg, 'aurora').publicKey ?? '' }
                        : t,
                    ),
                  },
                  federal,
                ),
              ],
              [
                'trustees_mismatch',
                signManifest({ ...good, trustees: good.trustees.slice(0, -1) }, federal),
              ],
              // S15 in a federal-signed manifest: the last key is rogue (its proof is harbor's real
              // one, for another key) and the joint key is what the rogue key forces.
              [
                'invalid_trustee_key',
                signManifest(
                  {
                    ...good,
                    trustees: good.trustees.map((t, i) =>
                      i === good.trustees.length - 1 ? { ...t, publicKey: encodePoint(rogue) } : t,
                    ),
                    jointKey: encodePoint(target),
                  },
                  federal,
                ),
              ],
              [
                'joint_key_mismatch',
                signManifest({ ...good, jointKey: encodePoint(mulBase(randomScalar())) }, federal),
              ],
            ];
            for (const [reason, signed] of manifestVariants) {
              const check = verifySignedManifest(signed, expectations);
              assert.equal(check.ok ? 'ok' : check.reason, reason, 'the variant is what it claims');
              const hash = manifestHash(signed.manifest as ElectionManifest);
              // An OPEN record under that manifest, validly signed by federal.
              const open = signElectionRecord(
                buildElectionRecord({
                  electionId: MISMATCH,
                  prev: m2.record,
                  at: later,
                  manifestHash: hash,
                }),
                federal,
              );
              stub.list = {
                tier: 'federal',
                elections: [summary(MISMATCH, 'OPEN', hash, mismatchDetail), quietElection],
              };
              stub.details = new Map([
                [
                  MISMATCH,
                  {
                    ...mismatchDetail,
                    state: 'OPEN',
                    manifest: signed,
                    manifestHash: hash,
                    records: [m1, m2, open],
                  },
                ],
              ]);
              await runFollowers();
              const report = await probeSync();
              assert.deepEqual(report.applied, [], reason);
              assert.deepEqual(
                report.refused.map((r) => [r.electionId, r.what, r.reason, r.seq]),
                [
                  [MISMATCH, 'manifest', reason, null],
                  [MISMATCH, 'record', 'manifest_mismatch', 3],
                ],
                `${reason}: ${JSON.stringify(report.refused)}`,
              );
              await assertNothingChanged(reason);
            }
          } finally {
            await stopStub(server);
            await federalTier.start();
          }

          // The real federal again: nothing new, nothing refused, nothing changed.
          await runFollowers();
          const report = await probeSync();
          assert.deepEqual([report.reachable, report.applied, report.refused], [true, [], []]);
          await assertNothingChanged('after the real federal is back');
        } finally {
          await probePool.end();
        }
      },
    );

    test('10. G7: the new elections raise no reconciler alert', async () => {
      const pool = createPool(superuserUrlFor(demoDb('pine').database), 1);
      try {
        const reconciler = new Reconciler({
          tierId: 'pine',
          jurisdictions: c.cfg,
          pool,
          board: createBoardStore(await c.identity('pine')),
          peerBaseUrl: (id) => `http://127.0.0.1:${c.tier(id).port}`,
          graceMs: 0,
          unreachableMs: 0,
        });
        const report = await reconciler.runOnce();
        assert.deepEqual(report.alertsCreated, []);
        assert.deepEqual(report.errors, []);
      } finally {
        await pool.end();
      }
      const alerts = (await boardEntries('pine')).filter((e) => e.entryType === 'alert');
      assert.deepEqual(alerts, []);
    });

    test('11. close: every tier ends CLOSED under the same manifest', async () => {
      expectError(await admin(`/elections/${ELECTION}/close`, {}), 400, 'bad_request');
      expectError(
        await admin(`/elections/${ELECTION}/close`, { confirm: false }),
        400,
        'bad_request',
      );
      const closed = await adminOk(`/elections/${ELECTION}/close`, { confirm: true });
      assert.equal(closed.state, 'CLOSED');
      assert.equal(closed.records.length, 4);
      assert.equal(closed.records[3]?.record.manifestHash, closed.manifestHash);

      await runFollowers();
      for (const id of ALL_TIERS) {
        const status = await tierStatus(id);
        assert.equal(status.state, 'CLOSED', id);
        assert.equal(status.manifestHash, closed.manifestHash, id);
        assert.deepEqual(status.lastRecord, closed.records[3], id);
        await assertLifecycleBoard(id, closed, 4);
      }
      expectError(
        await admin(`/elections/${ELECTION}/close`, { confirm: true }),
        409,
        'invalid_state',
      );
      expectError(await admin(`/elections/${ELECTION}/open`), 409, 'invalid_state');

      // R-1 style attribution: every admin action names the admin who did it.
      const actions = await c.sql<{ action: string; principal_id: string }>(
        'federal',
        'SELECT action, principal_id FROM election_admin_actions WHERE election_id = $1 ORDER BY id',
        [ELECTION],
      );
      assert.deepEqual(
        actions.map((a) => a.action),
        [
          'create',
          'start_ceremony',
          ...trusteeIds.map(() => 'trustee_key'),
          'finalize',
          'open',
          'close',
        ],
      );
      assert.ok(actions.every((a) => a.principal_id === adminPrincipalId));
      // The pine registrar session still works at pine (nothing above touched county auth).
      expectOk(await c.request('pine', 'GET', '/session', { token: pineRegistrarToken }));
      // The first election's ballot has no optional option.
      const president = closed.manifest?.manifest.contests.find((x) => x.contestId === 'president');
      assert.deepEqual(
        president?.options.map((o) => o.optionId),
        ['rivers', 'summit', 'meadow', 'skip'],
      );
    });

    test('12. an election that includes an optional option: every state and county stores its manifest', async () => {
      const created = await adminOk(
        '/elections',
        { electionId: WITH_VALE, includeOptional: [VALE_REF] },
        201,
      );
      assert.deepEqual(created.includeOptional, [VALE_REF]);
      await adminOk(`/elections/${WITH_VALE}/start-ceremony`);
      const dir = await mkdtemp(join(tmpdir(), 'vs-e2e-vale-trustees-'));
      try {
        const keygen = await captureCli(runKeygen, [
          '--election',
          WITH_VALE,
          '--all',
          '--out',
          dir,
          '--config',
          c.configPath,
        ]);
        assert.equal(keygen.code, 0, keygen.err.join('\n'));
        for (const id of trusteeIds) {
          await adminOk(`/elections/${WITH_VALE}/trustees`, await readPub(id, dir), 201);
        }
        const finalized = await adminOk(
          `/elections/${WITH_VALE}/finalize`,
          {
            opensAt: c.clock.now().toISOString(),
            closesAt: new Date(c.clock.now().getTime() + DAY).toISOString(),
          },
          201,
        );
        assert.ok(finalized.manifest && finalized.manifestHash);
        assert.deepEqual(finalized.includeOptional, [VALE_REF]);
        const check = verifySignedManifest(
          finalized.manifest,
          manifestExpectations(c.cfg, WITH_VALE),
        );
        assert.ok(check.ok, JSON.stringify(check));
        assert.deepEqual(
          matchTemplateContests(c.cfg.ballotTemplate.contests, check.manifest.contests),
          {
            ok: true,
            includeOptional: [VALE_REF],
          },
        );
        assert.deepEqual(
          check.manifest.trustees.map((t) => t.trusteeId),
          trusteeIds,
        );

        await runFollowers();
        for (const id of FOLLOWERS) {
          const status = await tierStatus(id, WITH_VALE);
          assert.equal(status.state, 'KEY_CEREMONY', id);
          assert.equal(status.manifestHash, finalized.manifestHash, id);
          const stored = (await boardEntries(id)).filter(
            (e) => e.entryType === 'manifest' && entryElectionId(e) === WITH_VALE,
          );
          assert.equal(stored.length, 1, id);
          assert.deepEqual(stored[0]?.body, finalized.manifest, id);
          const president = (stored[0]?.body as SignedManifest).manifest.contests.find(
            (x) => x.contestId === 'president',
          );
          assert.ok(
            president?.options.some((o) => o.optionId === 'vale' && o.label === 'Robin Vale'),
            `${id} stores a manifest containing vale`,
          );
        }

        // Every tier holds it: a trustee's check passes, cross-checked at all five followers.
        const run = await captureCli(runCheckManifest, [
          '--share',
          sharePath('harbor', dir),
          '--federal',
          `http://127.0.0.1:${c.tier('federal').port}`,
          '--config',
          c.configPath,
        ]);
        assert.equal(run.code, 0, run.err.join('\n'));

        const opened = await adminOk(`/elections/${WITH_VALE}/open`);
        await runFollowers();
        for (const id of ALL_TIERS) {
          const status = await tierStatus(id, WITH_VALE);
          assert.equal(status.state, 'OPEN', id);
          assert.equal(status.manifestHash, opened.manifestHash, id);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test('13. Phase 5a: with DEMO_YEAR_ENABLED off, Start next year is refused and no tier moves', async () => {
      const year = calendarYear(c.clock.now());
      for (const id of ALL_TIERS) {
        const res = await c.request(id, 'GET', '/demo-year');
        expectOk(res);
        const view = DemoYearStatusSchema.parse(res.body);
        assert.equal(view.tier, id);
        assert.equal(view.enabled, false, id);
        assert.equal(view.calendarYear, year, id);
        assert.equal(view.currentYear, year, id);
        assert.deepEqual(view.records, [], id);
      }
      expectError(
        await admin('/demo-year', { year: year + 1, confirm: true }),
        409,
        'demo_year_disabled',
      );
      const rows = await c.sql('federal', 'SELECT 1 FROM demo_year_records');
      assert.equal(rows.length, 0);
      // The elections made here carry the year in their signed manifest (version 2).
      const detail = await federalDetail(WITH_VALE);
      assert.equal(detail.manifest?.manifest.version, 2);
      assert.equal(
        detail.manifest?.manifest.version === 2 ? detail.manifest.manifest.year : null,
        year,
      );
    });
  },
);
