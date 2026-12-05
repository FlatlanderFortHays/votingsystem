// The simulator against the six real fixture tiers (Phase 4a spec 7.7; site restructure C2):
// first-run setup from bootstrap codes, Simulate registration with perCounty 2 and a top-up to 3
// while the automatic simulated registrar runs (it never touches a simulated voter), a person's own
// application approved by that registrar with no button pressed (its code reaches only the holder
// of the status token, through POST /sim/my-code), a duplicate identity rejected as
// already_registered, a namesake left in pending_review for a human, Become a registrar, and the
// repair of what a stopped run leaves behind (a simulated application whose answer was lost; a
// passkey the county holds but sim-data never saved), all over the tiers' public HTTP APIs with
// their own background sync loops. Phase 5a: each person's application is checked in (POST
// /sim/check-in) as the voting wizard does, so the simulated registrar approves it at once. The
// create flow is in create.test.ts (a stub federal) and the integrator's simulator.e2e.test.ts.
// The enrollment passphrase (DESIGN 5, 6, 20): simulated voters file the public key of their random
// passphrase seed and enroll through the signed challenge; a person's application made by the new
// site (with a passphrase key) gets a 16-character code that /sim/my-code and the recovery
// check-in release only with the page's opt-in, while the deployed old site's bodies keep their
// 2024e92 answers (passphrase spec 6, 10).
// Only ever runs on the throwaway `npm test` cluster.
import assert from 'node:assert/strict';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { b64uToBytes, bytesToB64u, ed25519PublicKey, randomBytes } from '@vs/crypto/ledger';
import { derivePassphraseSeed, passphraseKeyFor } from '@vs/crypto/passphrase';
import { startCluster, type E2eCluster } from '@vs/e2e/harness';
import {
  layoutOfCounty,
  namesakeIdentity,
  regularIdentity,
  simulatedVoterIdentity,
} from '@vs/identities';
import {
  ApplicationCreatedSchema,
  ApplicationStatusViewSchema,
  IDENTITY_FIELDS,
  listCountyIds,
  PASSPHRASE_KDF,
  RegistrarQueueSchema,
  SIM_PATHS,
  SimAccessGrantSchema,
  SimCheckInResponseSchema,
  SimJobViewSchema,
  SimMyCodeResponseSchema,
  SimRecoveryResponseSchema,
  SimStatusSchema,
  SimStatusV3Schema,
  SimStatusV5Schema,
  SimStatusV6Schema,
  type ApplicationCreated,
  type ApplicationStatusView,
  type IdentityInput,
  type PassphraseKey,
  type SimJobView,
  type SimMyCodeResponse,
  type SimRegisterResult,
} from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { VirtualAuthenticator } from '@vs/virtual-authenticator';
import { enrollWithCode, loginWith } from '../src/actors.js';
import { createTierClient, TierError } from '../src/tiers.js';
import { createSimulator, SimVotersFileSchema, type Simulator } from '../src/index.js';
import { tempRoot, WEB_ORIGIN, waitFor, type TempRoot } from './helpers.js';

const plain = (i: IdentityInput): IdentityInput => {
  const out: Record<string, string> = {};
  for (const k of IDENTITY_FIELDS) out[k] = i[k];
  return out as unknown as IdentityInput;
};

let c: E2eCluster;
let sim: Simulator;
let base: string;
let dirs: TempRoot;
const logs: string[] = [];
const bootstrapCodes: string[] = [];
const secretsSeen: string[] = []; // codes and tokens handed to the test, never to be logged
const peopleSeen: IdentityInput[] = []; // the people's own identities, never to be logged
// A code standing alone (no letter, digit or dash next to it): a run of digits inside a job's UUID
// (about 1% of UUIDs hold one) is not a code. 12 characters, or 16 (a letter for a registration
// with a passphrase).
const ENROLLMENT_CODE_RE =
  /(?<![0-9A-Za-z-])[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4})?(?![0-9A-Za-z-])/;
// The deployed (2024e92) site's code schema: 12 characters only.
const OLD_CODE_RE = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;
const LONG_CODE_RE =
  /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;
// The 2024e92 key sets of the /sim answers the old site parses.
const OLD_KEYS = {
  myCode: ['applicationId', 'countyId', 'enrollmentCode', 'format', 'status'],
  recovery: ['applicationId', 'countyId', 'enrollmentCode', 'format', 'outcome'],
  checkIn: ['applicationId', 'checkedIn', 'countyId', 'format', 'status'],
  code: ['code', 'expiresAt'],
} as const;

function expectKeys(value: unknown, expected: readonly string[], what: string): void {
  assert.ok(value !== null && typeof value === 'object', what);
  assert.deepEqual(Object.keys(value).sort(), [...expected], `${what}: ${JSON.stringify(value)}`);
}

/** A person's passphrase as the new site handles it: the key it files, and the seed it re-derives. */
interface PersonPassphrase {
  key: PassphraseKey;
  seed: Uint8Array;
}
async function personPassphrase(passphrase: string): Promise<PersonPassphrase> {
  const salt = randomBytes(16);
  const pk = await passphraseKeyFor(passphrase, salt, PASSPHRASE_KDF, { mode: 'sync' });
  const key = { publicKey: bytesToB64u(pk), kdf: { ...PASSPHRASE_KDF, salt: bytesToB64u(salt) } };
  const seed = derivePassphraseSeed(passphrase, salt, PASSPHRASE_KDF);
  return { key, seed };
}

async function post(path: string, body: unknown): Promise<{ status: number; json: unknown }> {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

async function runJob(path: string, body: unknown): Promise<SimJobView> {
  const res = await post(path, body);
  assert.equal(res.status, 202, JSON.stringify(res.json));
  const started = SimJobViewSchema.parse(res.json);
  await waitFor(
    () => sim.status().job?.jobId === started.jobId && sim.status().job?.state !== 'running',
    120_000,
    50,
  );
  const status = SimStatusSchema.parse(await (await fetch(`${base}/sim/status/v4`)).json());
  const job = status.job;
  assert.ok(job);
  assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
  return job;
}

/** A person applies at `countyId` as the website does (the status token is a secret). */
async function apply(
  countyId: string,
  identity: IdentityInput,
  key: PassphraseKey | null = null,
  checkIn = true,
): Promise<ApplicationCreated> {
  const res = await c.request(countyId, 'POST', '/applications', {
    body: { countyId, identity: plain(identity), ...(key !== null ? { passphraseKey: key } : {}) },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const created = ApplicationCreatedSchema.parse(res.body);
  secretsSeen.push(created.statusToken);
  peopleSeen.push(plain(identity));
  if (key !== null) secretsSeen.push(key.kdf.salt, key.publicKey);
  if (!checkIn) return created;
  // The wizard's "DMV check-in (simulated)" (Phase 5a): approved at once, not after 20 s. The old
  // site's body and answer (the check-in takes no opt-in).
  const answer = await post('/sim/check-in', {
    countyId,
    applicationId: created.applicationId,
    statusToken: created.statusToken,
  });
  assert.equal(answer.status, 200, JSON.stringify(answer.json));
  expectKeys(answer.json, OLD_KEYS.checkIn, 'check-in');
  assert.equal(SimCheckInResponseSchema.parse(answer.json).checkedIn, true);
  return created;
}

/** The applicant's own status check (the website polls this every few seconds). */
async function statusOf(a: ApplicationCreated): Promise<ApplicationStatusView> {
  const res = await c.request(a.countyId, 'GET', `/applications/${a.applicationId}/status`, {
    token: a.statusToken,
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return ApplicationStatusViewSchema.parse(res.body);
}

/** Polls the status every 250 ms until it is no longer submitted/approved/pending_federal. */
async function settled(a: ApplicationCreated, timeoutMs = 10_000): Promise<ApplicationStatusView> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const view = await statusOf(a);
    if (!['submitted', 'approved', 'pending_federal'].includes(view.status)) return view;
    if (Date.now() > deadline) assert.fail(`still ${view.status} after ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function myCode(body: {
  countyId: string;
  applicationId: string;
  statusToken: string;
  acceptLongCodes?: true;
}): Promise<SimMyCodeResponse> {
  const res = await post('/sim/my-code', body);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  // The 2024e92 key set, and without the opt-in never a code the old site can't parse.
  expectKeys(res.json, OLD_KEYS.myCode, 'my-code');
  const parsed = SimMyCodeResponseSchema.parse(res.json);
  if (parsed.enrollmentCode !== null) {
    expectKeys(parsed.enrollmentCode, OLD_KEYS.code, 'my-code.enrollmentCode');
    if (body.acceptLongCodes !== true) assert.match(parsed.enrollmentCode.code, OLD_CODE_RE);
  }
  return parsed;
}

/** Polls my-code (the website asks every few seconds) until a code is released or 10 s pass. */
async function myCodeEventually(
  body: Parameters<typeof myCode>[0],
  timeoutMs = 10_000,
): Promise<SimMyCodeResponse> {
  let answer = await myCode(body);
  const deadline = Date.now() + timeoutMs;
  while (answer.enrollmentCode === null && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    answer = await myCode(body);
  }
  return answer;
}

function tierClient(): ReturnType<typeof createTierClient> {
  return createTierClient({ baseUrl: c.baseUrl, timeoutMs: 10_000, origin: WEB_ORIGIN });
}

/** Resolves once the simulated registrar finished `n` more passes. */
async function passes(n: number): Promise<void> {
  const target = sim.status().autoApprove.totals.passes + n;
  await waitFor(() => sim.status().autoApprove.totals.passes >= target, 30_000, 20);
}

async function countyCount(countyId: string, sql: string): Promise<number> {
  const rows = await c.sql<{ n: string }>(countyId, sql);
  return Number(rows[0]?.n ?? -1);
}

describe(
  'simulator against the real tiers',
  { skip: underHarness() ? false : 'npm test only' },
  () => {
    before(
      async () => {
        c = await startCluster({ backgroundSync: true, syncIntervalMs: 200 });
        dirs = await tempRoot();
        sim = await createSimulator({
          cfg: c.cfg,
          configPath: c.configPath,
          dataDir: dirs.dataDir,
          trusteesDir: dirs.trusteesDir,
          instanceId: 'cluster-test',
          bootstrap: {
            admin: async () => {
              const { code } = await c.bootstrapAdmin();
              bootstrapCodes.push(code);
              return code;
            },
            registrar: async (countyId) => {
              const { code } = await c.bootstrapRegistrar(countyId);
              bootstrapCodes.push(code);
              return code;
            },
          },
          // Visitors' grants: a new principal per call, exactly like admin:bootstrap.
          access: {
            admin: async () => ({
              ...(await c.bootstrapAdmin()),
              expiresAt: new Date(Date.now() + 900_000),
            }),
            registrar: async (countyId) => ({
              ...(await c.bootstrapRegistrar(countyId)),
              expiresAt: new Date(Date.now() + 900_000),
            }),
          },
          tierBaseUrl: (id) => c.baseUrl(id),
          log: (level, message, data) =>
            logs.push(`${level} ${message} ${JSON.stringify(data ?? {})}`),
          pollIntervalMs: 100,
          registeredTimeoutMs: 30_000,
          followTimeoutMs: 30_000,
          requestTimeoutMs: 10_000,
          // The automatic simulated registrar, with short intervals.
          autoApprove: { activeIntervalMs: 200, idleIntervalMs: 300, nudgeMinGapMs: 50 },
        });
        base = await sim.listen(0);
      },
      { timeout: 180_000 },
    );
    after(async () => {
      await sim?.close();
      await c?.close();
      await dirs?.remove();
    });

    it('setup enrolls and logs in the admin and every registrar from bootstrap codes', async () => {
      const view = SimJobViewSchema.parse(await sim.setup());
      assert.equal(view.state, 'succeeded', JSON.stringify(view.error));
      assert.deepEqual(view.result, { kind: 'setup', admin: true, registrars: 3 });
      const status = SimStatusSchema.parse(await (await fetch(`${base}/sim/status/v4`)).json());
      assert.equal(status.ready, true);
      assert.equal(status.setup.admin, true);
      assert.deepEqual(
        status.setup.registrars.map((r) => [r.countyId, r.ready]),
        listCountyIds(c.cfg).map((id) => [id, true]),
      );
      assert.equal(bootstrapCodes.length, 4);
      // The registrars and the admin exist as principals with one active passkey each.
      for (const countyId of listCountyIds(c.cfg)) {
        assert.equal(
          await countyCount(
            countyId,
            "SELECT count(*) AS n FROM passkeys p JOIN principals pr ON pr.id = p.principal_id WHERE pr.role = 'registrar' AND p.status = 'active'",
          ),
          1,
        );
      }
      // Setup again is a no-op: no new bootstrap code is asked for.
      await sim.setup();
      assert.equal(bootstrapCodes.length, 4);
    });

    it('Simulate registration {perCounty: 2} registers and enrolls 2 voters per county', async () => {
      const job = await runJob('/sim/register', { perCounty: 2 });
      const result = job.result as SimRegisterResult;
      assert.equal(result.kind, 'register');
      assert.deepEqual(
        result.counties.map((x) => [x.countyId, x.target, x.enrolled, x.waiting, x.failed]),
        listCountyIds(c.cfg).map((id) => [id, 2, 2, 0, 0]),
      );
      assert.equal(job.done, job.total);
      assert.equal(job.total, 6);
      for (const countyId of listCountyIds(c.cfg)) {
        assert.equal(
          await countyCount(
            countyId,
            "SELECT count(*) AS n FROM applications WHERE status = 'registered'",
          ),
          2,
        );
        assert.equal(
          await countyCount(
            countyId,
            "SELECT count(*) AS n FROM passkeys p JOIN principals pr ON pr.id = p.principal_id WHERE pr.role = 'voter' AND p.status = 'active'",
          ),
          2,
        );
      }
      const status = SimStatusSchema.parse(await (await fetch(`${base}/sim/status/v4`)).json());
      assert.deepEqual(
        status.voters.map((v) => [v.countyId, v.defaultTarget, v.simulated, v.enrolled]),
        listCountyIds(c.cfg).map((id) => [id, 3, 2, 2]),
      );

      // The simulation shortcut (DESIGN 20): every simulated voter filed the public key of its
      // saved seed, got a code bound to it, and enrolled through a verified proof.
      for (const countyId of listCountyIds(c.cfg)) {
        const file = SimVotersFileSchema.parse(
          JSON.parse(await readFile(join(dirs.dataDir, 'voters', `${countyId}.json`), 'utf8')),
        );
        for (const v of file.voters) {
          assert.ok(v.passphraseSeed, 'a simulated voter keeps its passphrase seed');
          const applicationId = v.registrations.at(-1)?.applicationId;
          const rows = await c.sql<{ public_key: Buffer }>(
            countyId,
            `SELECT k.public_key FROM applications a JOIN passphrase_keys k ON k.id = a.passphrase_key_id
              WHERE a.id = $1`,
            [applicationId],
          );
          assert.equal(rows.length, 1, 'the application holds a passphrase key');
          assert.equal(
            bytesToB64u(rows[0]!.public_key),
            bytesToB64u(ed25519PublicKey(b64uToBytes(v.passphraseSeed, 32))),
          );
        }
        assert.equal(
          await countyCount(
            countyId,
            `SELECT count(*) AS n FROM enrollment_codes e JOIN principals p ON p.id = e.principal_id
              WHERE p.role = 'voter' AND e.used_at IS NOT NULL AND e.passphrase_key_id IS NOT NULL`,
          ),
          2,
          'both enrollments used a code bound to a passphrase key',
        );
        assert.ok(
          (await countyCount(
            countyId,
            'SELECT count(*) AS n FROM enrollment_proof_challenges WHERE used_at IS NOT NULL',
          )) >= 2,
          'each enrollment spent a proof challenge',
        );
      }
    });

    it('a simulated voter logs in with its passkey restored from sim-data', async () => {
      const file = SimVotersFileSchema.parse(
        JSON.parse(await readFile(join(dirs.dataDir, 'voters', 'pine.json'), 'utf8')),
      );
      const voter = file.voters.find((v) => v.k === 1);
      assert.ok(voter?.credential);
      const va = new VirtualAuthenticator({
        origin: WEB_ORIGIN,
        rpId: 'localhost',
        credentials: [voter.credential],
      });
      const client = createTierClient({
        baseUrl: c.baseUrl,
        timeoutMs: 10_000,
        origin: WEB_ORIGIN,
      });
      const login = await loginWith(client, 'pine', va, new AbortController().signal);
      assert.equal(login.session.role, 'voter');
      assert.equal(login.session.countyId, 'pine');
    });

    it('pressing again tops up to the new target and resumes (no duplicate applications)', async () => {
      const job = await runJob('/sim/register', { perCounty: 3 });
      const result = job.result as SimRegisterResult;
      assert.deepEqual(
        result.counties.map((x) => [x.countyId, x.enrolled, x.waiting, x.failed]),
        listCountyIds(c.cfg).map((id) => [id, 3, 0, 0]),
      );
      for (const countyId of listCountyIds(c.cfg)) {
        assert.equal(await countyCount(countyId, 'SELECT count(*) AS n FROM applications'), 3);
      }
      // The simulated registrar ran all along and never approved a simulated voter.
      const auto = sim.status().autoApprove;
      assert.equal(auto.state, 'on');
      assert.ok(auto.totals.passes > 0);
      assert.equal(auto.totals.approved, 0);
      assert.equal(auto.totals.codesIssued, 0);
    });

    let manual: ApplicationCreated | null = null;
    let mineVa: VirtualAuthenticator | null = null;

    it('a person’s own application is registered within 10 s with no button pressed; only its token gets the code', async () => {
      const layout = layoutOfCounty(c.cfg, 'pine');
      const approvedBefore = sim.status().autoApprove.totals.approved;
      const mine = await apply('pine', regularIdentity(layout, 'pine', 5));
      manual = mine;
      const view = await settled(mine);
      assert.equal(view.status, 'registered');
      assert.equal(sim.status().autoApprove.totals.approved, approvedBefore + 1);

      // Another well-formed token, or the right token for another county: nothing.
      const wrongToken = mine.statusToken.startsWith('A')
        ? `B${mine.statusToken.slice(1)}`
        : `A${mine.statusToken.slice(1)}`;
      for (const body of [
        { countyId: 'pine', applicationId: mine.applicationId, statusToken: wrongToken },
        { countyId: 'cedar', applicationId: mine.applicationId, statusToken: mine.statusToken },
      ]) {
        const refused = await post('/sim/my-code', body);
        assert.equal(refused.status, 404, JSON.stringify(refused.json));
        assert.equal((refused.json as { error?: string }).error, 'not_found');
      }
      // The applicant's own status token: the code (held from the approval, or issued on the
      // request the first ask records).
      const body = {
        countyId: 'pine',
        applicationId: mine.applicationId,
        statusToken: mine.statusToken,
      };
      let answer = await myCode(body);
      const deadline = Date.now() + 10_000;
      while (answer.enrollmentCode === null && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 250));
        answer = await myCode(body);
      }
      assert.equal(answer.status, 'registered');
      assert.equal(answer.applicationId, mine.applicationId);
      const entry = answer.enrollmentCode;
      assert.ok(entry);
      secretsSeen.push(entry.code);

      // The status holds only the count, never the code.
      const statusText = await (await fetch(`${base}/sim/status/v4`)).text();
      const status = SimStatusSchema.parse(JSON.parse(statusText));
      assert.equal(status.codesWaiting, 1);
      assert.equal(ENROLLMENT_CODE_RE.test(statusText), false);
      assert.equal(statusText.includes('manualCodes'), false);
      assert.equal(statusText.includes(mine.applicationId), false);

      // The person enrolls a passkey of their own with that code (the old site's way: the code
      // alone; an application without a passphrase key needs nothing else).
      const va = new VirtualAuthenticator({ origin: WEB_ORIGIN, rpId: 'localhost' });
      const enrolled = await enrollWithCode(
        tierClient(),
        'pine',
        va,
        entry.code,
        new AbortController().signal,
      );
      assert.equal(enrolled.role, 'voter');
      mineVa = va;

      // No further code is ever issued for it.
      const issued = sim.status().autoApprove.totals.codesIssued;
      await passes(3);
      assert.equal(sim.status().autoApprove.totals.codesIssued, issued);
      assert.equal(sim.status().codesWaiting, 0);
      // The registered count now includes the manual voter: 3 simulated + 1.
      assert.equal(
        await countyCount(
          'pine',
          "SELECT count(*) AS n FROM applications WHERE status = 'registered'",
        ),
        4,
      );
    });

    it('the same identity applying again ends rejected / already_registered, with no code', async () => {
      const layout = layoutOfCounty(c.cfg, 'pine');
      const again = await apply('pine', regularIdentity(layout, 'pine', 5));
      const view = await settled(again);
      assert.deepEqual([view.status, view.reason], ['rejected', 'already_registered']);
      const answer = await myCode({
        countyId: 'pine',
        applicationId: again.applicationId,
        statusToken: again.statusToken,
      });
      assert.equal(answer.status, 'rejected');
      assert.equal(answer.enrollmentCode, null);
    });

    it('a namesake is left in pending_review for a human registrar: no code, ever', async () => {
      const layout = layoutOfCounty(c.cfg, 'pine');
      const twin = await apply('pine', regularIdentity(layout, 'pine', 0));
      assert.equal((await settled(twin)).status, 'registered');
      const namesake = await apply('pine', namesakeIdentity(layout, 'pine', 0));
      const view = await settled(namesake);
      assert.deepEqual([view.status, view.reason], ['pending_review', 'same_name_and_dob']);
      await passes(3);
      assert.equal((await statusOf(namesake)).status, 'pending_review');
      assert.equal(
        await countyCount(
          'pine',
          `SELECT count(*) AS n FROM enrollment_codes e JOIN applications a ON a.principal_id = e.principal_id WHERE a.id = '${namesake.applicationId}'`,
        ),
        0,
      );
      const answer = await myCode({
        countyId: 'pine',
        applicationId: namesake.applicationId,
        statusToken: namesake.statusToken,
      });
      assert.equal(answer.status, 'pending_review');
      assert.equal(answer.enrollmentCode, null);
    });

    let keyed: { seed: Uint8Array; va: VirtualAuthenticator } | null = null;

    it("a new site's application with a passphrase key: its 16-character code goes only to the opt-in, and enrolls only with the passphrase", async () => {
      const layout = layoutOfCounty(c.cfg, 'pine');
      const pp = await personPassphrase('juniper copper falcon tide');
      secretsSeen.push(bytesToB64u(pp.seed));
      const mine = await apply('pine', regularIdentity(layout, 'pine', 6), pp.key);
      assert.equal((await settled(mine)).status, 'registered');
      await passes(1);
      const body = {
        countyId: 'pine',
        applicationId: mine.applicationId,
        statusToken: mine.statusToken,
      };
      // The deployed old site (no opt-in): the old shape with no code, however often it asks.
      for (let i = 0; i < 3; i++) {
        const old = await myCode(body);
        assert.equal(old.status, 'registered');
        assert.equal(old.enrollmentCode, null);
      }
      assert.ok(logs.some((l) => l.includes('enrollment code withheld: page out of date')));
      // The new site: the held letter, 16 characters.
      const answer = await myCodeEventually({ ...body, acceptLongCodes: true });
      const entry = answer.enrollmentCode;
      assert.ok(entry);
      secretsSeen.push(entry.code);
      assert.match(entry.code, LONG_CODE_RE);

      const signal = new AbortController().signal;
      const va = new VirtualAuthenticator({ origin: WEB_ORIGIN, rpId: 'localhost' });
      // The code alone (a thief with the letter), then a wrong passphrase: refused.
      await assert.rejects(
        enrollWithCode(tierClient(), 'pine', va, entry.code, signal, { seed: null }),
        (e: unknown) => e instanceof TierError && e.errorCode === 'passphrase_required',
      );
      await assert.rejects(
        enrollWithCode(tierClient(), 'pine', va, entry.code, signal, { seed: randomBytes(32) }),
        (e: unknown) => e instanceof TierError && e.errorCode === 'passphrase_mismatch',
      );
      const enrolled = await enrollWithCode(tierClient(), 'pine', va, entry.code, signal, {
        seed: pp.seed,
      });
      assert.equal(enrolled.role, 'voter');
      assert.equal(enrolled.via, 'enrollment_code');
      keyed = { seed: pp.seed, va };
    });

    it('"Lost your passkey?" through the recovery check-in: old bodies keep 12-character codes; the new site\'s code needs the NEW passphrase', async () => {
      assert.ok(mineVa && keyed);
      const layout = layoutOfCounty(c.cfg, 'pine');
      const signal = new AbortController().signal;
      const recoveryCheckIn = async (
        app: ApplicationCreated,
        optIn: boolean,
      ): Promise<{ status: number; json: unknown }> =>
        post(SIM_PATHS.recoveryCheckIn, {
          countyId: 'pine',
          applicationId: app.applicationId,
          statusToken: app.statusToken,
          ...(optIn ? { acceptLongCodes: true } : {}),
        });

      // The old site, a legacy registration: the 2024e92 answer with a 12-character code.
      const legacyVehicle = await apply('pine', regularIdentity(layout, 'pine', 5), null, false);
      const legacy = await recoveryCheckIn(legacyVehicle, false);
      assert.equal(legacy.status, 200, JSON.stringify(legacy.json));
      expectKeys(legacy.json, OLD_KEYS.recovery, 'recovery check-in');
      const legacyAnswer = SimRecoveryResponseSchema.parse(legacy.json);
      assert.equal(legacyAnswer.outcome, 'recovered');
      assert.ok(legacyAnswer.enrollmentCode);
      expectKeys(legacyAnswer.enrollmentCode, OLD_KEYS.code, 'recovery check-in code');
      secretsSeen.push(legacyAnswer.enrollmentCode.code);
      assert.match(legacyAnswer.enrollmentCode.code, OLD_CODE_RE);
      const legacyVa = new VirtualAuthenticator({ origin: WEB_ORIGIN, rpId: 'localhost' });
      await enrollWithCode(
        tierClient(),
        'pine',
        legacyVa,
        legacyAnswer.enrollmentCode.code,
        signal,
        {
          seed: null,
        },
      );
      await assert.rejects(loginWith(tierClient(), 'pine', mineVa, signal));
      await loginWith(tierClient(), 'pine', legacyVa, signal);

      // A new-site recovery application with a NEW passphrase key, sent without the opt-in (a
      // page out of date): 409 with the reload hint, nothing revoked, the vehicle rejected.
      const stale = await personPassphrase('ripple saddle hazel comet');
      const staleVehicle = await apply(
        'pine',
        regularIdentity(layout, 'pine', 6),
        stale.key,
        false,
      );
      const refused = await recoveryCheckIn(staleVehicle, false);
      assert.equal(refused.status, 409, JSON.stringify(refused.json));
      assert.equal((refused.json as { error?: string }).error, 'long_code_not_accepted');
      await loginWith(tierClient(), 'pine', keyed.va, signal);
      const staleRow = await c.sql<{ status: string; reason: string | null }>(
        'pine',
        'SELECT status, reason FROM applications WHERE id = $1',
        [staleVehicle.applicationId],
      );
      assert.deepEqual(staleRow, [{ status: 'rejected', reason: 'other' }]);

      // The new site with the opt-in: a 16-character recovery code bound to the new passphrase.
      const renewed = await personPassphrase('ripple saddle hazel comets');
      secretsSeen.push(bytesToB64u(renewed.seed));
      const vehicle = await apply('pine', regularIdentity(layout, 'pine', 6), renewed.key, false);
      const ok = await recoveryCheckIn(vehicle, true);
      assert.equal(ok.status, 200, JSON.stringify(ok.json));
      const answer = SimRecoveryResponseSchema.parse(ok.json);
      assert.equal(answer.outcome, 'recovered');
      assert.ok(answer.enrollmentCode);
      secretsSeen.push(answer.enrollmentCode.code);
      assert.match(answer.enrollmentCode.code, LONG_CODE_RE);
      const va = new VirtualAuthenticator({ origin: WEB_ORIGIN, rpId: 'localhost' });
      await assert.rejects(
        enrollWithCode(tierClient(), 'pine', va, answer.enrollmentCode.code, signal, {
          seed: keyed.seed, // the forgotten (old) passphrase
        }),
        (e: unknown) => e instanceof TierError && e.errorCode === 'passphrase_mismatch',
      );
      const enrolled = await enrollWithCode(
        tierClient(),
        'pine',
        va,
        answer.enrollmentCode.code,
        signal,
        { seed: renewed.seed },
      );
      assert.equal(enrolled.via, 'recovery_code');
      await assert.rejects(loginWith(tierClient(), 'pine', keyed.va, signal));
      await loginWith(tierClient(), 'pine', va, signal);
    });

    it('Become a registrar: a new registrar of pine with a one-time code, never in the status', async () => {
      const res = await post('/sim/become-registrar', { countyId: 'pine' });
      assert.equal(res.status, 201, JSON.stringify(res.json));
      const grant = SimAccessGrantSchema.parse(res.json);
      secretsSeen.push(grant.code);
      assert.equal(grant.role, 'registrar');
      assert.equal(grant.tierId, 'pine');
      const unknown = await post('/sim/become-registrar', { countyId: 'nowhere' });
      assert.equal(unknown.status, 400);
      assert.equal((unknown.json as { error?: string }).error, 'unknown_county');

      // The visitor enrolls a passkey of their own and works as pine's registrar.
      const va = new VirtualAuthenticator({ origin: WEB_ORIGIN, rpId: 'localhost' });
      const client = createTierClient({
        baseUrl: c.baseUrl,
        timeoutMs: 10_000,
        origin: WEB_ORIGIN,
      });
      const signal = new AbortController().signal;
      const enrolled = await enrollWithCode(client, 'pine', va, grant.code, signal);
      assert.equal(enrolled.role, 'registrar');
      const login = await loginWith(client, 'pine', va, signal);
      assert.equal(login.session.role, 'registrar');
      secretsSeen.push(login.token);
      const queue = await client.call(
        'pine',
        {
          method: 'GET',
          path: '/registrar/queue',
          token: login.token,
          schema: RegistrarQueueSchema,
        },
        signal,
      );
      assert.equal(queue.countyId, 'pine');
      // The new principal is the one the grant named; the status shows only the counts.
      const rows = await c.sql<{ role: string }>(
        'pine',
        `SELECT role FROM principals WHERE id = '${grant.principalId}'`,
      );
      assert.deepEqual(rows, [{ role: 'registrar' }]);
      const statusText = await (await fetch(`${base}/sim/status/v4`)).text();
      assert.equal(statusText.includes(grant.code), false);
      const status = SimStatusSchema.parse(JSON.parse(statusText));
      assert.deepEqual(status.access, {
        available: true,
        registrarGrants: 1,
        adminGrants: 0,
        remaining: 499,
      });
      assert.ok(logs.some((l) => l.includes('access granted') && l.includes(grant.principalId)));
    });

    it('a stopped run is repaired: a lost application and an unsaved passkey', async () => {
      // A lost answer: the first county's simulated voter 3 applied, sim-data never heard of it.
      const [first, second] = listCountyIds(c.cfg);
      assert.ok(first !== undefined && second !== undefined);
      const layout = layoutOfCounty(c.cfg, first);
      const res = await c.request(first, 'POST', '/applications', {
        body: { countyId: first, identity: plain(simulatedVoterIdentity(layout, first, 3)) },
      });
      assert.equal(res.status, 201);
      const orphan = ApplicationCreatedSchema.parse(res.body);
      secretsSeen.push(orphan.statusToken);

      // The simulated registrar leaves it alone: it is not a person's own application.
      const approvedBefore = sim.status().autoApprove.totals.approved;
      for (let i = 0; i < 2; i++) {
        const pass = await sim.runApprovalPass();
        assert.equal(pass.approved, 0);
      }
      const orphanRow = await c.sql<{ status: string }>(
        first,
        `SELECT status FROM applications WHERE id = '${orphan.applicationId}'`,
      );
      assert.deepEqual(orphanRow, [{ status: 'submitted' }]);

      // An unsaved passkey: the second county's voter 0 holds one at the county, but sim-data
      // still says 'registered' (the run stopped between the county's answer and the save).
      const path = join(dirs.dataDir, 'voters', `${second}.json`);
      const file = SimVotersFileSchema.parse(JSON.parse(await readFile(path, 'utf8')));
      const voter0 = file.voters.find((v) => v.k === 0);
      assert.ok(voter0?.credential);
      assert.equal(voter0.registrations.at(-1)?.status, 'registered');
      voter0.credential = null;
      await writeFile(path, JSON.stringify(file));

      // A top-up while the simulated registrar runs: it approves none of these.
      const job = await runJob('/sim/register', { perCounty: 4 });
      const result = job.result as SimRegisterResult;
      assert.deepEqual(
        result.counties.map((x) => [x.countyId, x.enrolled, x.waiting, x.failed]),
        listCountyIds(c.cfg).map((id) => [id, 4, 0, 0]),
      );
      await passes(1);
      assert.equal(sim.status().autoApprove.totals.approved, approvedBefore);
      // The lost application was rejected as a duplicate; voter 3 applied anew and registered.
      const rows = await c.sql<{ status: string; reason: string | null }>(
        first,
        `SELECT status, reason FROM applications WHERE id = '${orphan.applicationId}'`,
      );
      assert.deepEqual(rows, [{ status: 'rejected', reason: 'duplicate_application' }]);
      // Voter 0's unknown passkey was revoked and a new one enrolled.
      const keys = await c.sql<{ status: string; n: string }>(
        second,
        `SELECT p.status, count(*) AS n FROM passkeys p JOIN applications a ON a.principal_id = p.principal_id WHERE a.id = '${voter0.registrations.at(-1)?.applicationId}' GROUP BY p.status ORDER BY p.status`,
      );
      assert.deepEqual(
        keys.map((k) => [k.status, Number(k.n)]),
        [
          ['active', 1],
          ['revoked', 1],
        ],
      );
    });

    it('no code, token, key or identity value ever reached the log', async () => {
      const forbidden: string[] = [...bootstrapCodes, ...secretsSeen];
      const state = JSON.parse(await readFile(join(dirs.dataDir, 'state.json'), 'utf8')) as {
        admin: { credentials: { secretKey: string }[] };
        registrars: Record<string, { credentials: { secretKey: string }[] }>;
      };
      for (const actor of [state.admin, ...Object.values(state.registrars)]) {
        for (const cred of actor.credentials) forbidden.push(cred.secretKey);
      }
      for (const countyId of listCountyIds(c.cfg)) {
        const file = SimVotersFileSchema.parse(
          JSON.parse(await readFile(join(dirs.dataDir, 'voters', `${countyId}.json`), 'utf8')),
        );
        const layout = layoutOfCounty(c.cfg, countyId);
        for (const v of file.voters) {
          for (const r of v.registrations) forbidden.push(r.statusToken);
          if (v.credential !== null) forbidden.push(v.credential.secretKey);
          if (v.passphraseSeed !== undefined) forbidden.push(v.passphraseSeed);
          const id = simulatedVoterIdentity(layout, countyId, v.k);
          // The long identity values (short digit strings could occur inside a UUID by chance).
          forbidden.push(
            id.licenceNumber,
            id.addressLine1,
            id.dateOfBirth,
            `${id.givenName} ${id.familyName}`,
          );
        }
      }
      for (const person of peopleSeen) {
        forbidden.push(
          person.licenceNumber,
          person.addressLine1,
          person.dateOfBirth,
          `${person.givenName} ${person.familyName}`,
        );
      }
      if (manual !== null) forbidden.push(manual.applicationId);
      assert.ok(forbidden.length > 40);
      const text = logs.join('\n');
      assert.ok(logs.length > 5);
      for (const value of forbidden) {
        assert.equal(text.includes(value), false, 'a secret or identity value is in the log');
      }
      // Nor in any status document the panel reads (each parses with its strict schema: the
      // format is unchanged, no v7).
      for (const [path, schema] of [
        [SIM_PATHS.status, SimStatusV3Schema],
        [SIM_PATHS.statusV4, SimStatusSchema],
        [SIM_PATHS.statusV5, SimStatusV5Schema],
        [SIM_PATHS.statusV6, SimStatusV6Schema],
      ] as const) {
        const status = await (await fetch(`${base}${path}`)).text();
        schema.parse(JSON.parse(status));
        assert.equal(ENROLLMENT_CODE_RE.test(status), false, path);
        for (const value of forbidden) assert.equal(status.includes(value), false, path);
      }
    });

    it(
      'sim-data is 0700 and every file in it 0600 (off win32)',
      { skip: process.platform === 'win32' },
      async () => {
        const walk = async (dir: string): Promise<void> => {
          assert.equal((await stat(dir)).mode & 0o777, 0o700, dir);
          for (const entry of await readdir(dir, { withFileTypes: true })) {
            const p = join(dir, entry.name);
            if (entry.isDirectory()) await walk(p);
            else assert.equal((await stat(p)).mode & 0o777, 0o600, p);
          }
        };
        await walk(dirs.dataDir);
      },
    );
  },
);
