// New election (Phase 5a spec 7.2; before 5a: Randomize election, Phase 4a spec 7.4) against a
// stub federal built with the real buildManifest / signManifest / buildElectionRecord /
// signDemoYearRecord and a test signer, plus stub followers. It checks the call sequence, the
// time-based id and its -2 suffix, the demo year read and verified before create, the trustee
// keygen through the trustee CLI, the popularity file (the form's percents as the headline
// contest's national shares), the elections index, and the trustees' check before Open: a federal
// that swaps a trustee key, drops a requested optional option, signs another name, other team
// names, another year or a version 1 manifest is refused and the election is never opened, and so
// is one that shows a state or county another manifest (equivocation), or one whose followers never
// confirm the manifest. POST /sim/elections creates from the form's values (refused forms cost
// nothing); POST /sim/randomize is the same job with a random draw and still answers the v4 job
// view. The last step closes the previous OPEN simulator elections in both modes; public mode also
// prunes the trustee folders, popularity files and votes folders beyond the newest five (never the
// index), only for elections federal reports as not OPEN and only inside the trustees folder. A 409
// election_limit from federal fails the job with that code. Names and team names never reach the
// log. The real-cluster runs are the integrator's simulator.e2e.test.ts and year.e2e.test.ts.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { generateTrusteeKey } from '@vs/crypto/ballot';
import {
  buildDemoYearRecord,
  buildElectionRecord,
  buildManifest,
  manifestHash,
  signDemoYearRecord,
  signElectionRecord,
  signerFromSecretKey,
  signManifest,
} from '@vs/crypto/election';
import { bytesToB64u, ed25519Keygen } from '@vs/crypto/ledger';
import {
  calendarYear,
  DEMO_YEAR_STATUS_FORMAT,
  listTiers,
  listTrustees,
  parseJurisdictionsConfig,
  SimCreateResultSchema,
  SimJobViewSchema,
  SimJobViewV5Schema,
  SimRandomizeResultSchema,
  SimStatusSchema,
  SimStatusV3Schema,
  SimStatusV5Schema,
  type ElectionDetail,
  type OptionLabelRef,
  type SignedDemoYearRecord,
  type SimElectionForm,
  type ElectionRecord,
  type JurisdictionsConfig,
  type OptionRef,
  type SimMode,
  type SignedElectionRecord,
  type SignedManifest,
  type TrusteePublicKeyWire,
} from '@vs/shared';
import { TEST_CONFIG_PATH } from '@vs/shared/node';
import { SimElectionFileSchema, SimStateFileSchema, SimStore } from '../src/index.js';
import { followerVerdict, prunableTrusteeDir } from '../src/create.js';
import {
  fixtureConfig,
  publicRequest,
  simRequest,
  startTestSim,
  tempRoot,
  testClock,
  type TestSim,
} from './helpers.js';

const NOW = new Date('2026-12-01T10:20:30.000Z');
const BASE_ID = 'sim-20261201-102030';

interface StubElection {
  detail: ElectionDetail;
  records: SignedElectionRecord[];
  keys: Map<string, TrusteePublicKeyWire>;
}

interface StubOptions {
  substituteTrustee?: string; // federal swaps this trustee's key for one of its own
  dropOptional?: boolean; // federal signs a manifest without the requested optional options
  lagging?: ReadonlySet<string>; // followers that hold the manifest but never reach OPEN
  silent?: ReadonlySet<string>; // followers that never sync anything
  equivocate?: ReadonlySet<string>; // followers that federal gave another manifest
  rpId?: string; // the RP ID in the stub's passkey options (default localhost)
  refuseClose?: ReadonlySet<string>; // elections federal refuses to close (409 wrong_state)
  electionLimit?: number; // federal holds at most this many elections (409 election_limit)
  year?: number; // federal holds a signed record moving the demo to this year
  signYear?: number; // federal signs the manifest for this year instead of its current one
  signTitle?: string; // federal signs this name instead of the requested one
  relabel?: { optionId: string; label: string }; // federal signs this team name instead
  v1Manifest?: boolean; // federal signs a version 1 manifest (no year, template names)
  forgedYearRecord?: boolean; // federal's year record is signed by another key
}

const OTHER_MANIFEST_HASH = bytesToB64u(new Uint8Array(32).fill(7));

function stubWorld(options: StubOptions = {}) {
  const keys = ed25519Keygen();
  const signer = signerFromSecretKey(keys.secretKey);
  const base = structuredClone(fixtureConfig());
  base.federal.publicKey = bytesToB64u(keys.publicKey);
  const cfg: JurisdictionsConfig = parseJurisdictionsConfig(base);
  const elections = new Map<string, StubElection>();
  const calls: string[] = [];
  const bodies = new Map<string, Record<string, unknown>>(); // create bodies by election id
  const at = (): string => NOW.toISOString();
  const yearSigner =
    options.forgedYearRecord === true ? signerFromSecretKey(ed25519Keygen().secretKey) : signer;
  const yearRecords: SignedDemoYearRecord[] =
    options.year === undefined
      ? []
      : [signDemoYearRecord(buildDemoYearRecord({ year: options.year, at: at() }), yearSigner)];
  const currentYear = Math.max(calendarYear(NOW), options.year ?? 0);
  const b64 = (n: number): string => bytesToB64u(new Uint8Array(32).fill(n));

  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const err = (status: number, error: string): Response => json(status, { error });

  const advance = (e: StubElection, manifest: string | null): void => {
    const prev: ElectionRecord | null = e.records.at(-1)?.record ?? null;
    const record = buildElectionRecord({
      electionId: e.detail.electionId,
      prev,
      at: at(),
      manifestHash: manifest,
    });
    e.records.push(signElectionRecord(record, signer));
    e.detail.records = [...e.records];
    e.detail.state = record.to;
  };

  const rpId = options.rpId ?? 'localhost';
  const fetchStub: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const [, tierId, ...rest] = url.pathname.split('/');
    const path = `/${rest.join('/')}`;
    const method = init?.method ?? 'GET';
    const body =
      init?.body !== undefined ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push(`${tierId} ${method} ${path}`);

    if (tierId !== cfg.federal.id) {
      const m = /^\/election-status\/([a-z0-9-]+)$/.exec(path);
      if (method !== 'GET' || m === null) return err(404, 'not_found');
      const id = tierId as string;
      const e = elections.get(m[1] as string);
      // A follower stores the finalized manifest (before Open) and later applies OPEN.
      if (e === undefined || e.detail.manifestHash === null || options.silent?.has(id)) {
        return json(200, {
          tier: id,
          electionId: m[1],
          state: null,
          manifestHash: null,
          lastRecord: null,
          lastRecordBoardSeq: null,
          updatedAt: null,
        });
      }
      const open = e.detail.state === 'OPEN' && !options.lagging?.has(id);
      const record = open
        ? e.records.at(-1)
        : e.records.find((r) => r.record.to === 'KEY_CEREMONY');
      return json(200, {
        tier: id,
        electionId: m[1],
        state: record?.record.to ?? null,
        manifestHash: options.equivocate?.has(id) ? OTHER_MANIFEST_HASH : e.detail.manifestHash,
        lastRecord: record ?? null,
        lastRecordBoardSeq: 1,
        updatedAt: at(),
      });
    }

    if (method === 'GET' && path === '/demo-year') {
      return json(200, {
        format: DEMO_YEAR_STATUS_FORMAT,
        tier: cfg.federal.id,
        enabled: true,
        calendarYear: calendarYear(NOW),
        currentYear,
        records: yearRecords,
      });
    }

    // ---- the federal admin's passkey and session (accepted without checks: a stub) ----
    if (path === '/passkeys/register/options') {
      return json(200, {
        challengeId: randomUUID(),
        role: 'admin',
        via: 'bootstrap_code',
        options: {
          challenge: b64(1).slice(0, 43),
          rp: { name: 'VotingSystem', id: rpId },
          user: { id: 'dXNlcg', name: 'federal-admin-test', displayName: 'Federal' },
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        },
      });
    }
    if (path === '/passkeys/register/verify') {
      const response = body.response as { id: string };
      return json(200, {
        credentialId: response.id,
        role: 'admin',
        via: 'bootstrap_code',
        boardSeq: 1,
      });
    }
    if (path === '/login/options') {
      return json(200, {
        challengeId: randomUUID(),
        options: { challenge: b64(2).slice(0, 43), rpId },
      });
    }
    if (path === '/login/verify') {
      return json(200, {
        token: b64(3),
        session: {
          role: 'admin',
          countyId: 'federal',
          label: 'federal-admin-test',
          createdAt: at(),
          expiresAt: at(),
          idleExpiresAt: at(),
        },
      });
    }

    // ---- elections ----
    if (method === 'POST' && path === '/elections') {
      const electionId = body.electionId as string;
      if (elections.has(electionId)) return err(409, 'election_exists');
      if (options.electionLimit !== undefined && elections.size >= options.electionLimit) {
        return err(409, 'election_limit');
      }
      bodies.set(electionId, body);
      const e: StubElection = {
        detail: {
          electionId,
          title: (body.title as string | undefined) ?? cfg.ballotTemplate.title,
          includeOptional: (body.includeOptional as OptionRef[] | undefined) ?? [],
          state: 'DRAFT',
          createdAt: at(),
          updatedAt: at(),
          trustees: listTrustees(cfg).map((t) => ({
            trusteeId: t.id,
            key: null,
            uploadedAt: null,
          })),
          manifest: null,
          manifestHash: null,
          records: [],
        },
        records: [],
        keys: new Map(),
      };
      advance(e, null);
      elections.set(electionId, e);
      return json(201, e.detail);
    }
    const one = /^\/elections\/([a-z0-9-]+)$/.exec(path);
    if (method === 'GET' && one !== null) {
      const e = elections.get(one[1] as string);
      return e === undefined ? err(404, 'unknown_election') : json(200, e.detail);
    }
    const m = /^\/elections\/([a-z0-9-]+)\/([a-z-]+)$/.exec(path);
    const e = m === null ? undefined : elections.get(m[1] as string);
    if (m === null || e === undefined) return err(404, 'unknown_election');
    switch (m[2]) {
      case 'start-ceremony':
        advance(e, null);
        return json(200, e.detail);
      case 'trustees': {
        let key = body as unknown as TrusteePublicKeyWire;
        if (key.trusteeId === options.substituteTrustee) {
          key = generateTrusteeKey(e.detail.electionId, key.trusteeId).json;
        }
        e.keys.set(key.trusteeId, key);
        e.detail.trustees = e.detail.trustees.map((s) =>
          s.trusteeId === key.trusteeId ? { trusteeId: s.trusteeId, key, uploadedAt: at() } : s,
        );
        return json(201, e.detail);
      }
      case 'finalize': {
        const created = bodies.get(e.detail.electionId) ?? {};
        let optionLabels = (created.optionLabels as OptionLabelRef[] | undefined) ?? [];
        if (options.dropOptional === true) {
          const dropped = new Set(e.detail.includeOptional.map((r) => r.optionId));
          optionLabels = optionLabels.filter((l) => !dropped.has(l.optionId));
        }
        if (options.relabel !== undefined) {
          const { optionId, label } = options.relabel;
          optionLabels = optionLabels.map((l) => (l.optionId === optionId ? { ...l, label } : l));
        }
        const manifest = buildManifest(cfg, {
          electionId: e.detail.electionId,
          opensAt: body.opensAt as string,
          closesAt: body.closesAt as string,
          trustees: [...e.keys.values()],
          includeOptional: options.dropOptional === true ? [] : e.detail.includeOptional,
          ...(options.v1Manifest === true
            ? {}
            : {
                year: options.signYear ?? currentYear,
                title: options.signTitle ?? (created.title as string | undefined),
                optionLabels,
              }),
        });
        const signed: SignedManifest = signManifest(manifest, signer);
        e.detail.manifest = signed;
        e.detail.manifestHash = manifestHash(manifest);
        return json(201, e.detail);
      }
      case 'open':
        advance(e, e.detail.manifestHash);
        return json(200, e.detail);
      case 'close':
        if (body.confirm !== true) return err(400, 'bad_request');
        if (e.detail.state !== 'OPEN' || options.refuseClose?.has(e.detail.electionId)) {
          return err(409, 'wrong_state');
        }
        advance(e, e.detail.manifestHash);
        return json(200, e.detail);
      default:
        return err(404, 'not_found');
    }
  };

  return { cfg, fetch: fetchStub, calls, elections, signer, bodies };
}

/** 0 for the optional-option draw (vale runs), then 0.5 for every popularity draw. */
function scripted(first: readonly number[]): () => number {
  let i = 0;
  return () => (i < first.length ? (first[i++] as number) : 0.5);
}

/** POST /sim/elections with a form; waits for the job; the v5 view of it. */
async function createElection(t: TestSim, form: unknown) {
  const res = await simRequest(t, { method: 'POST', path: '/sim/elections', body: form });
  assert.equal(res.statusCode, 202, res.body);
  const started = SimJobViewV5Schema.parse(res.json());
  assert.equal(started.kind, 'create');
  await t.sim.idle();
  const job = t.sim.statusV5().job;
  assert.ok(job);
  assert.equal(job.jobId, started.jobId);
  return SimJobViewV5Schema.parse(job);
}

/** A form for the fixture's headline contest (President): renamed teams, Team C (vale) runs. */
const FORM: SimElectionForm = {
  title: 'Mock Election Night',
  options: [
    { optionId: 'rivers', label: 'Owls', percent: 60 },
    { optionId: 'summit', label: 'Foxes', percent: 30 },
    { optionId: 'meadow', label: 'Herons', percent: 3 },
    { optionId: 'skip', label: 'Nobody', percent: 2 },
    { optionId: 'vale', label: 'Badgers', percent: 5 },
  ],
};

async function randomize(t: TestSim, mode: SimMode = 'local', client = 1) {
  const res =
    mode === 'public'
      ? await publicRequest(t, { method: 'POST', path: '/sim/randomize', body: {}, client })
      : await t.sim.app.inject({
          method: 'POST',
          url: '/sim/randomize',
          headers: {
            host: `127.0.0.1:${t.port}`,
            origin: 'http://localhost:5173',
            'content-type': 'application/json',
          },
          payload: '{}',
        });
  assert.equal(res.statusCode, 202, res.body);
  await t.sim.idle();
  const job = t.sim.status().job;
  assert.ok(job);
  return SimJobViewSchema.parse(job);
}

async function withWorld(
  options: StubOptions,
  random: () => number,
  fn: (t: TestSim, world: ReturnType<typeof stubWorld>) => Promise<void>,
): Promise<void> {
  const world = stubWorld(options);
  const t = await startTestSim({
    cfg: world.cfg,
    configPath: TEST_CONFIG_PATH,
    fetch: world.fetch,
    tierBaseUrl: (id) => `http://stub.invalid/${id}`,
    bootstrap: { admin: async () => 'AAAA-BBBB-CCCC', registrar: async () => 'AAAA-BBBB-CCCC' },
    now: () => NOW,
    random,
    followTimeoutMs: 300,
  });
  try {
    await fn(t, world);
  } finally {
    await t.close();
  }
}

describe('Randomize election = New election with a random draw (stub federal)', () => {
  it('runs create, ceremony, keygen, uploads, finalize, check and open, then waits for followers', async () => {
    await withWorld({}, scripted([0]), async (t, world) => {
      const job = await randomize(t);
      assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
      const result = SimRandomizeResultSchema.parse(job.result);
      assert.equal(result.electionId, BASE_ID);
      assert.deepEqual(result.includeOptional, [{ contestId: 'president', optionId: 'vale' }]);
      const e = world.elections.get(BASE_ID);
      assert.ok(e);
      assert.equal(e.detail.state, 'OPEN');
      assert.equal(result.manifestHash, e.detail.manifestHash);
      assert.ok(
        e.detail.manifest?.manifest.contests[0]?.options.some((o) => o.optionId === 'vale'),
      );
      const followers = listTiers(world.cfg).filter((x) => x.kind !== 'federal').length;
      assert.deepEqual(result.followers, { open: followers, total: followers });
      assert.equal(job.done, job.total);
      assert.equal(job.total, 12); // both modes: the last step closes the previous elections

      // The admin's calls, in order (setup first: enroll and log in).
      const admin = world.calls.filter((c) => c.startsWith('federal '));
      const trustees = listTrustees(world.cfg).map(
        () => `federal POST /elections/${BASE_ID}/trustees`,
      );
      assert.deepEqual(admin, [
        'federal GET /demo-year', // at startup
        'federal POST /passkeys/register/options',
        'federal POST /passkeys/register/verify',
        'federal POST /login/options',
        'federal POST /login/verify',
        'federal GET /demo-year', // step 2: the year, verified
        'federal POST /elections',
        `federal POST /elections/${BASE_ID}/start-ceremony`,
        ...trustees,
        `federal POST /elections/${BASE_ID}/finalize`,
        `federal POST /elections/${BASE_ID}/open`,
      ]);
      // Keys uploaded in config order and generated by the trustee CLI.
      assert.deepEqual(
        [...e.keys.keys()],
        listTrustees(world.cfg).map((x) => x.id),
      );
      const files = (await readdir(join(t.dirs.trusteesDir, BASE_ID))).sort();
      assert.deepEqual(
        files,
        listTrustees(world.cfg)
          .flatMap((x) => [`${x.id}.pub.json`, `${x.id}.share.json`])
          .sort(),
      );

      // The popularity is in sim-data only, and the status shows the election.
      const file = await new SimStore(t.dirs.dataDir).readElection(BASE_ID);
      assert.ok(file);
      SimElectionFileSchema.parse(file);
      assert.deepEqual(file.includeOptional, result.includeOptional);
      assert.ok(file.contests.length > 0);
      assert.deepEqual(t.sim.status().election, {
        electionId: BASE_ID,
        includeOptional: result.includeOptional,
        createdAt: NOW.toISOString(),
      });
      // Randomize = New election with a random draw: the default name for the year and the
      // template's team names, asked for at create and signed in the version 2 manifest.
      const body = world.bodies.get(BASE_ID);
      assert.equal(body?.title, '2026 Presidential Election');
      const president = world.cfg.ballotTemplate.contests[0]!;
      assert.deepEqual(
        body?.optionLabels,
        president.options.map((o) => ({
          contestId: 'president',
          optionId: o.optionId,
          label: o.label,
        })),
      );
      const manifest = e.detail.manifest?.manifest;
      assert.equal(manifest?.version, 2);
      assert.equal(manifest?.version === 2 ? manifest.year : null, 2026);
      assert.equal(file.title, '2026 Presidential Election');
      assert.equal(file.year, 2026);
      // The national shares of the headline contest are the drawn whole percents.
      const national = file.contests.find((c) => c.contestId === 'president')?.national ?? {};
      const shares = Object.values(national);
      assert.equal(shares.length, 5); // rivers, summit, meadow, skip and vale
      for (const v of shares) assert.ok(Math.abs(v - Math.round(v)) < 1e-9 && v >= 1);
      assert.ok(Math.abs(shares.reduce((a, b) => a + b, 0) - 100) < 1e-9);
    });
  });

  it('without the optional option when the draw says so; a clash on the id adds -2', async () => {
    await withWorld({}, scripted([0.9]), async (t, world) => {
      const first = await randomize(t);
      assert.equal(first.state, 'succeeded', JSON.stringify(first.error));
      assert.deepEqual(SimRandomizeResultSchema.parse(first.result).includeOptional, []);
      const manifest = world.elections.get(BASE_ID)?.detail.manifest?.manifest;
      assert.ok(manifest);
      assert.equal(
        manifest.contests[0]?.options.some((o) => o.optionId === 'vale'),
        false,
      );
      // Same second again: the id gets -2.
      const second = await randomize(t);
      assert.equal(second.state, 'succeeded', JSON.stringify(second.error));
      assert.equal(SimRandomizeResultSchema.parse(second.result).electionId, `${BASE_ID}-2`);
    });
  });

  it('refuses a manifest with a substituted trustee key and never opens it', async () => {
    await withWorld({ substituteTrustee: 'cedar' }, scripted([0]), async (t, world) => {
      const job = await randomize(t);
      assert.equal(job.state, 'failed');
      assert.equal(job.error?.code, 'manifest_refused');
      assert.match(job.error?.message ?? '', /cedar/);
      assert.equal(world.elections.get(BASE_ID)?.detail.state, 'KEY_CEREMONY');
      assert.equal(
        world.calls.some((c) => c.endsWith('/open')),
        false,
      );
      // It exists at federal (never opened), so the simulator's list shows it.
      assert.equal(t.sim.status().election?.electionId, BASE_ID);
    });
  });

  it('refuses a manifest without the requested optional option and never opens it', async () => {
    await withWorld({ dropOptional: true }, scripted([0]), async (t, world) => {
      const job = await randomize(t);
      assert.equal(job.state, 'failed');
      assert.equal(job.error?.code, 'manifest_refused');
      assert.equal(
        world.calls.some((c) => c.endsWith('/open')),
        false,
      );
    });
  });

  it('refuses to open when a state or county holds another manifest (equivocation)', async () => {
    await withWorld({ equivocate: new Set(['harbor']) }, scripted([0]), async (t, world) => {
      const job = await randomize(t);
      assert.equal(job.state, 'failed');
      assert.equal(job.error?.code, 'manifest_refused');
      assert.match(job.error?.message ?? '', /manifest_equivocation: harbor/);
      assert.equal(
        world.calls.some((c) => c.endsWith('/open')),
        false,
      );
    });
  });

  it('refuses to open when a follower never confirms the manifest', async () => {
    await withWorld({ silent: new Set(['harbor']) }, scripted([0]), async (t, world) => {
      const job = await randomize(t);
      assert.equal(job.state, 'failed');
      assert.equal(job.error?.code, 'manifest_refused');
      assert.match(job.error?.message ?? '', /missing: harbor/);
      assert.equal(
        world.calls.some((c) => c.endsWith('/open')),
        false,
      );
    });
  });

  it('a federal-signed record that binds another manifest is a conflict', () => {
    const world = stubWorld();
    const electionId = BASE_ID;
    const first = buildElectionRecord({
      electionId,
      prev: null,
      at: NOW.toISOString(),
      manifestHash: null,
    });
    const ceremony = buildElectionRecord({
      electionId,
      prev: first,
      at: NOW.toISOString(),
      manifestHash: null,
    });
    const opened = buildElectionRecord({
      electionId,
      prev: ceremony,
      at: NOW.toISOString(),
      manifestHash: OTHER_MANIFEST_HASH,
    });
    const federalPublicKey = world.cfg.federal.publicKey ?? '';
    const mine = bytesToB64u(new Uint8Array(32).fill(9));
    const status = {
      tier: 'harbor',
      electionId,
      state: 'OPEN' as const,
      manifestHash: mine,
      lastRecord: signElectionRecord(opened, world.signer),
      lastRecordBoardSeq: 1,
      updatedAt: NOW.toISOString(),
    };
    const input = { electionId, manifestHash: mine, federalPublicKey };
    assert.deepEqual(followerVerdict('harbor', status, input), {
      conflict: 'harbor holds a federal record for another manifest',
    });
    // The same record for this manifest is fine; one for another election is not this one's.
    assert.equal(
      followerVerdict('harbor', { ...status, lastRecord: null }, { ...input, manifestHash: mine }),
      'same',
    );
    assert.equal(
      followerVerdict('harbor', { ...status, manifestHash: null, lastRecord: null }, input),
      'unconfirmed',
    );
    assert.equal(followerVerdict('pine', status, input), 'unconfirmed');
  });

  it('succeeds when a follower lags, reporting how many are open', async () => {
    await withWorld({ lagging: new Set(['harbor']) }, scripted([0]), async (t, world) => {
      const job = await randomize(t);
      assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
      const total = listTiers(world.cfg).filter((x) => x.kind !== 'federal').length;
      assert.deepEqual(SimRandomizeResultSchema.parse(job.result).followers, {
        open: total - 1,
        total,
      });
    });
  });

  it('a trustee keygen that cannot write fails trustee_keygen_failed before any upload', async () => {
    const dirs = await tempRoot();
    try {
      // An existing public key file for this id: the trustee CLI never overwrites.
      await mkdir(join(dirs.trusteesDir, BASE_ID), { recursive: true });
      await writeFile(join(dirs.trusteesDir, BASE_ID, 'federal.pub.json'), '{}');
      const world = stubWorld();
      const t = await startTestSim(
        {
          cfg: world.cfg,
          fetch: world.fetch,
          tierBaseUrl: (id) => `http://stub.invalid/${id}`,
          bootstrap: {
            admin: async () => 'AAAA-BBBB-CCCC',
            registrar: async () => 'AAAA-BBBB-CCCC',
          },
          now: () => NOW,
          random: scripted([0]),
        },
        dirs,
      );
      try {
        const job = await randomize(t);
        assert.equal(job.error?.code, 'trustee_keygen_failed');
        assert.equal(
          world.calls.some((c) => c.endsWith('/trustees')),
          false,
        );
      } finally {
        await t.close();
      }
    } finally {
      await dirs.remove();
    }
  });
});

describe("New election with the form's values (Phase 5a)", () => {
  it('creates with the name, team names, Team C and percentages of the form', async () => {
    await withWorld(
      {},
      () => 0.5,
      async (t, world) => {
        const job = await createElection(t, FORM);
        assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
        assert.equal(job.electionId, BASE_ID);
        assert.equal(job.total, 12);
        const result = SimCreateResultSchema.parse(job.result);
        const teams = FORM.options.map((o) => ({ optionId: o.optionId, label: o.label }));
        assert.deepEqual(result, {
          kind: 'create',
          electionId: BASE_ID,
          title: FORM.title,
          year: 2026,
          includeOptional: [{ contestId: 'president', optionId: 'vale' }],
          teams,
          manifestHash: world.elections.get(BASE_ID)?.detail.manifestHash,
          followers: result.followers,
          closedPrevious: 0,
        });
        // The create request carried the name, the team names and the optional option.
        assert.deepEqual(world.bodies.get(BASE_ID), {
          electionId: BASE_ID,
          includeOptional: [{ contestId: 'president', optionId: 'vale' }],
          title: FORM.title,
          optionLabels: teams.map((x) => ({ contestId: 'president', ...x })),
        });
        // The signed manifest carries them (version 2, this year).
        const manifest = world.elections.get(BASE_ID)?.detail.manifest?.manifest;
        assert.ok(manifest?.version === 2);
        assert.equal(manifest.title, FORM.title);
        assert.equal(manifest.year, 2026);
        assert.deepEqual(manifest.contests[0]?.options, teams);
        // sim-data: the percents are the headline contest's national shares; counties lean.
        const file = await new SimStore(t.dirs.dataDir).readElection(BASE_ID);
        assert.ok(file);
        assert.equal(file.title, FORM.title);
        assert.equal(file.year, 2026);
        assert.deepEqual(file.teams, teams);
        const president = file.contests.find((c) => c.contestId === 'president');
        assert.ok(president);
        for (const o of FORM.options) {
          assert.ok(
            Math.abs((president.national[o.optionId] ?? -1) - o.percent) < 1e-9,
            o.optionId,
          );
        }
        // random() = 0.5: a zero lean, so each county's shares equal the national ones.
        assert.ok(Object.keys(president.counties).length > 0);
        // The v5 status lists the election; v4 shows the job as the old 'randomize' kind.
        const v5 = SimStatusV5Schema.parse(
          (await simRequest(t, { path: '/sim/status/v5' })).json(),
        );
        assert.deepEqual(v5.elections, [
          {
            electionId: BASE_ID,
            title: FORM.title,
            year: 2026,
            createdAt: NOW.toISOString(),
            teams,
            voting: null,
          },
        ]);
        assert.equal(v5.job?.kind, 'create');
        const v4 = SimStatusSchema.parse((await simRequest(t, { path: '/sim/status/v4' })).json());
        assert.equal(v4.job?.kind, 'randomize');
        assert.equal(SimRandomizeResultSchema.parse(v4.job?.result).electionId, BASE_ID);
        SimStatusV3Schema.parse((await simRequest(t, { path: '/sim/status' })).json());
        // Visitors' free text never reaches the log; the index holds no popularity.
        const text = t.logs.join('\n');
        for (const word of [FORM.title, 'Owls', 'Foxes', 'Herons', 'Nobody', 'Badgers']) {
          assert.equal(text.includes(word), false, word);
        }
      },
    );
  });

  it('refuses a form that does not fit (400 bad_request): no job, no tier call', async () => {
    await withWorld(
      {},
      () => 0.5,
      async (t, world) => {
        const opts = FORM.options;
        const bad: [string, unknown][] = [
          [
            'total 99',
            { ...FORM, options: opts.map((o, i) => (i === 0 ? { ...o, percent: 59 } : o)) },
          ],
          [
            'a duplicate name (case-insensitive)',
            { ...FORM, options: opts.map((o, i) => (i === 1 ? { ...o, label: 'OWLS' } : o)) },
          ],
          [
            'a team that is not on the ballot',
            { ...FORM, options: [...opts, { optionId: 'zz', label: 'Z', percent: 1 }] },
          ],
          [
            'a required team missing',
            { ...FORM, options: opts.filter((o) => o.optionId !== 'meadow') },
          ],
          ['out of ballot order', { ...FORM, options: [opts[1], opts[0], ...opts.slice(2)] }],
          [
            'a bidi override in a name',
            { ...FORM, options: opts.map((o, i) => (i === 0 ? { ...o, label: 'Ow\u202Els' } : o)) },
          ],
          [
            'a 41-character name',
            {
              ...FORM,
              options: opts.map((o, i) => (i === 0 ? { ...o, label: 'x'.repeat(41) } : o)),
            },
          ],
          ['an 81-character title', { ...FORM, title: 'y'.repeat(81) }],
          [
            'a percent of 0',
            { ...FORM, options: opts.map((o, i) => (i === 4 ? { ...o, percent: 0 } : o)) },
          ],
          ['an extra field', { ...FORM, popularity: 1 }],
          ['no body', {}],
        ];
        for (const [label, body] of bad) {
          const res = await simRequest(t, { method: 'POST', path: '/sim/elections', body });
          assert.equal(res.statusCode, 400, label);
          assert.equal(res.json().error, 'bad_request', label);
          // The answer never repeats what the visitor typed.
          assert.equal(res.body.includes('Owls'), false, label);
        }
        assert.equal(t.sim.status().job, null);
        assert.equal(
          world.calls.some((c) => c.includes('POST /elections')),
          false,
        );
      },
    );
  });

  it('the trustees refuse another name, other team names, another year or a version 1 manifest', async () => {
    const cases: [string, StubOptions, RegExp][] = [
      ['another name', { signTitle: 'Something Else' }, /election name/],
      ['other team names', { relabel: { optionId: 'summit', label: 'Wolves' } }, /team names/],
      ['another year', { signYear: 2027 }, /2027, not 2026/],
      ['a version 1 manifest', { v1Manifest: true }, /version 1/],
    ];
    for (const [label, options, why] of cases) {
      await withWorld(
        options,
        () => 0.5,
        async (t, world) => {
          const job = await createElection(t, FORM);
          assert.equal(job.state, 'failed', label);
          assert.equal(job.error?.code, 'manifest_refused', label);
          assert.match(job.error?.message ?? '', why, label);
          assert.equal(
            world.calls.some((c) => c.endsWith('/open')),
            false,
            label,
          );
          for (const word of [FORM.title, 'Owls', 'Foxes', 'Wolves', 'Something Else']) {
            assert.equal((job.error?.message ?? '').includes(word), false, `${label}: ${word}`);
            assert.equal(t.logs.join('\n').includes(word), false, `${label}: ${word}`);
          }
        },
      );
    }
  });

  it("the year is federal's, verified against the pinned key", async () => {
    // Federal moved the demo to 2027 with a signed record: Randomize names and signs a 2027 election.
    await withWorld({ year: 2027 }, scripted([0.9]), async (t, world) => {
      const job = await randomize(t);
      assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
      assert.equal(world.bodies.get(BASE_ID)?.title, '2027 Presidential Election');
      const v5 = t.sim.statusV5();
      assert.equal(v5.elections[0]?.year, 2027);
      assert.deepEqual(
        { ...v5.year, checkedAt: v5.year.checkedAt !== null },
        { calendar: 2026, current: 2027, enabled: true, checkedAt: true },
      );
      const result = t.sim.statusV5().job?.result;
      assert.equal(result?.kind === 'create' ? result.year : null, 2027);
    });
    // A year record signed by another key is never trusted: the simulator stays in 2026, so a
    // manifest federal signs for 2027 is refused.
    await withWorld(
      { year: 2027, forgedYearRecord: true },
      () => 0.5,
      async (t, world) => {
        const job = await createElection(t, FORM);
        assert.equal(job.error?.code, 'manifest_refused');
        assert.match(job.error?.message ?? '', /2027, not 2026/);
        assert.equal(t.sim.statusV5().year.current, 2026);
        assert.ok(t.logs.some((l) => l.includes("federal's demo year records do not all verify")));
        assert.equal(
          world.calls.some((c) => c.endsWith('/open')),
          false,
        );
      },
    );
  });

  it('closes the previous OPEN simulator elections in local mode too (nothing pruned)', async () => {
    await withWorld(
      {},
      () => 0.5,
      async (t, world) => {
        const first = await createElection(t, FORM);
        assert.equal(first.state, 'succeeded', JSON.stringify(first.error));
        const second = await createElection(t, { ...FORM, title: 'Rematch' });
        assert.equal(second.state, 'succeeded', JSON.stringify(second.error));
        const result = SimCreateResultSchema.parse(second.result);
        assert.equal(result.electionId, `${BASE_ID}-2`);
        assert.equal(result.closedPrevious, 1);
        assert.equal(world.elections.get(BASE_ID)?.detail.state, 'CLOSED');
        assert.equal(world.elections.get(`${BASE_ID}-2`)?.detail.state, 'OPEN');
        assert.equal((await new SimStore(t.dirs.dataDir).listElections()).length, 2);
        assert.deepEqual(
          t.sim.statusV5().elections.map((e) => [e.electionId, e.title]),
          [
            [`${BASE_ID}-2`, 'Rematch'],
            [BASE_ID, FORM.title],
          ],
        );
      },
    );
  });
});

describe('New election in public mode (stub federal)', () => {
  it('closes the previous OPEN simulator elections and prunes beyond the newest five', async () => {
    const cfg = fixtureConfig();
    const clock = testClock(NOW);
    const ids = Array.from({ length: 7 }, (_, i) => `sim-20261201-1020${String(30 + i)}`);
    // Federal refuses to close the second election: it stays OPEN and must never be pruned.
    const world = stubWorld({
      rpId: cfg.web.production.rpId,
      refuseClose: new Set([ids[1] as string]),
    });
    const t = await startTestSim({
      mode: 'public',
      cfg: world.cfg,
      fetch: world.fetch,
      tierBaseUrl: (id) => `http://stub.invalid/${id}`,
      bootstrap: { admin: async () => 'AAAA-BBBB-CCCC', registrar: async () => 'AAAA-BBBB-CCCC' },
      now: clock.now,
      random: scripted([0.9]),
      followTimeoutMs: 300,
    });
    try {
      for (const [i, id] of ids.entries()) {
        // One visitor may randomize 4 times an hour: seven different visitors.
        const job = await randomize(t, 'public', i + 1);
        assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
        assert.equal(SimRandomizeResultSchema.parse(job.result).electionId, id);
        assert.equal(job.total, 12);
        assert.equal(job.done, 12);
        if (i > 0) {
          // The step that closed the previous one ran as the admin, with confirm.
          assert.ok(world.calls.includes(`federal POST /elections/${ids[i - 1] as string}/close`));
        }
        clock.advance(1000);
      }
      const state = (id: string): string | undefined => world.elections.get(id)?.detail.state;
      assert.deepEqual(ids.map(state), [
        'CLOSED',
        'OPEN',
        'CLOSED',
        'CLOSED',
        'CLOSED',
        'CLOSED',
        'OPEN',
      ]);
      // Kept: the newest five, and the one still OPEN; pruned: the first (CLOSED, beyond five).
      const files = (await new SimStore(t.dirs.dataDir).listElections()).map((f) => f.electionId);
      assert.deepEqual(files.sort(), ids.slice(1).sort());
      // The index keeps every election (never pruned); the v5 status lists all seven.
      const index = (await new SimStore(t.dirs.dataDir).loadIndex()).map((e) => e.electionId);
      assert.deepEqual(index, [...ids].reverse());
      assert.deepEqual(
        t.sim.statusV5().elections.map((e) => e.electionId),
        [...ids].reverse(),
      );
      const folders = (await readdir(t.dirs.trusteesDir)).sort();
      assert.deepEqual(folders, ids.slice(1).sort());
      assert.ok(
        t.logs.some((l) => l.includes('election files pruned') && l.includes(ids[0] as string)),
      );
      assert.ok(
        t.logs.some(
          (l) =>
            l.includes('previous election not closed') &&
            l.includes(ids[1] as string) &&
            l.includes('wrong_state'),
        ),
      );
      // The simulator's admin passkey is bound to the production RP ID.
      const stateFile = SimStateFileSchema.parse(
        JSON.parse(await readFile(join(t.dirs.dataDir, 'state.json'), 'utf8')),
      );
      assert.deepEqual(
        stateFile.admin?.credentials.map((c) => c.rpId),
        [cfg.web.production.rpId],
      );
      const status = t.sim.status();
      assert.equal(status.mode, 'public');
      assert.equal(status.election?.electionId, ids[6]);
    } finally {
      await t.close();
    }
  });

  it('Phase 5b: never prunes a TALLYING election; still prunes a CERTIFIED one with its cheats and count', async () => {
    const cfg = fixtureConfig();
    const clock = testClock(NOW);
    const ids = Array.from({ length: 7 }, (_, i) => `sim-20261201-1020${String(30 + i)}`);
    const world = stubWorld({ rpId: cfg.web.production.rpId });
    const t = await startTestSim({
      mode: 'public',
      cfg: world.cfg,
      fetch: world.fetch,
      tierBaseUrl: (id) => `http://stub.invalid/${id}`,
      bootstrap: { admin: async () => 'AAAA-BBBB-CCCC', registrar: async () => 'AAAA-BBBB-CCCC' },
      now: clock.now,
      random: scripted([0.9]),
      followTimeoutMs: 300,
    });
    const store = new SimStore(t.dirs.dataDir);
    try {
      for (const [i, id] of ids.entries()) {
        if (i === 5) {
          // Before the first create that prunes: the oldest is being counted, the next certified.
          const counting = world.elections.get(ids[0] as string);
          const certified = world.elections.get(ids[1] as string);
          assert.ok(counting && certified);
          counting.detail.state = 'TALLYING';
          certified.detail.state = 'CERTIFIED';
          await store.appendCheat(ids[1] as string, {
            id: '00000000-0000-4000-8000-000000000001',
            method: 'toss',
            tierId: 'pine',
            countyId: 'pine',
            optionId: null,
            requested: 2,
            affected: 2,
            at: NOW.toISOString(),
            clientTag: 'local',
          });
          await store.writeCount(ids[1] as string, {
            finishedAt: NOW.toISOString(),
            basisHash: `${'B'.repeat(42)}A`,
            certified: true,
            refusals: [],
            simulated: [],
          });
        }
        const job = await randomize(t, 'public', i + 1);
        assert.equal(job.state, 'succeeded', JSON.stringify(job.error));
        assert.equal(SimRandomizeResultSchema.parse(job.result).electionId, id);
        clock.advance(1000);
      }
      // Kept: the newest five and the TALLYING one; pruned: the CERTIFIED one beyond five.
      const files = (await store.listElections()).map((f) => f.electionId);
      assert.deepEqual(files.sort(), [ids[0], ...ids.slice(2)].sort());
      assert.deepEqual(
        (await readdir(t.dirs.trusteesDir)).sort(),
        [ids[0], ...ids.slice(2)].sort(),
      );
      // F5: its small cheats and count files are kept (the cap and the page's record stay).
      assert.equal((await store.readCheats(ids[1] as string)).length, 1);
      assert.equal((await store.readCount(ids[1] as string))?.certified, true);
      assert.ok(
        t.logs.some((l) => l.includes('election files pruned') && l.includes(ids[1] as string)),
      );
      assert.equal(
        t.logs.some((l) => l.includes('election files pruned') && l.includes(ids[0] as string)),
        false,
      );
    } finally {
      await t.close();
    }
  });

  it('a trustee folder is deleted only for a simulator id strictly inside the trustees folder', async () => {
    const dirs = await tempRoot();
    try {
      const root = dirs.trusteesDir;
      assert.equal(
        prunableTrusteeDir(root, 'sim-20261201-102030'),
        resolve(root, 'sim-20261201-102030'),
      );
      for (const id of [
        'general-2026',
        'sim',
        '..',
        'sim-../x',
        'sim-a/b',
        'sim-a\\b',
        '',
        'Sim-1',
      ]) {
        assert.equal(prunableTrusteeDir(root, id), null, id);
      }
      // Something outside the folder survives a public-mode prune of an odd id.
      const outside = join(dirs.root, 'keep-me');
      await mkdir(outside, { recursive: true });
      assert.equal(prunableTrusteeDir(root, '../keep-me'), null);
      await access(outside);
    } finally {
      await dirs.remove();
    }
  });

  it('a refused form costs nothing; Randomize and New election share the limits', async () => {
    const cfg = fixtureConfig();
    const world = stubWorld({ rpId: cfg.web.production.rpId });
    const clock = testClock(NOW);
    const t = await startTestSim({
      mode: 'public',
      cfg: world.cfg,
      fetch: world.fetch,
      tierBaseUrl: (id) => `http://stub.invalid/${id}`,
      bootstrap: { admin: async () => 'AAAA-BBBB-CCCC', registrar: async () => 'AAAA-BBBB-CCCC' },
      now: clock.now,
      random: () => 0.5,
      followTimeoutMs: 300,
    });
    try {
      for (let i = 0; i < 6; i++) {
        const res = await publicRequest(t, {
          method: 'POST',
          path: '/sim/elections',
          body: { ...FORM, title: '' },
        });
        assert.equal(res.statusCode, 400);
      }
      // randomizePerClient is 4 an hour: two of each kind, then a 429 for either.
      for (const path of ['/sim/elections', '/sim/randomize', '/sim/elections', '/sim/randomize']) {
        const res = await publicRequest(t, {
          method: 'POST',
          path,
          body: path === '/sim/elections' ? FORM : {},
        });
        assert.equal(res.statusCode, 202, `${path}: ${res.body}`);
        // The deployed site parses Randomize's answer as the v4 job view.
        if (path === '/sim/randomize')
          assert.equal(SimJobViewSchema.parse(res.json()).kind, 'randomize');
        await t.sim.idle();
        clock.advance(1000);
      }
      for (const path of ['/sim/elections', '/sim/randomize']) {
        const res = await publicRequest(t, {
          method: 'POST',
          path,
          body: path === '/sim/elections' ? FORM : {},
        });
        assert.equal(res.statusCode, 429, path);
        assert.equal(res.json().error, 'rate_limited');
      }
    } finally {
      await t.close();
    }
  });

  it('federal at its election limit fails the job with election_limit (both modes)', async () => {
    for (const mode of ['local', 'public'] as const) {
      const cfg = fixtureConfig();
      const world = stubWorld({
        electionLimit: 0,
        rpId: mode === 'public' ? cfg.web.production.rpId : 'localhost',
      });
      const t = await startTestSim({
        mode,
        cfg: world.cfg,
        fetch: world.fetch,
        tierBaseUrl: (id) => `http://stub.invalid/${id}`,
        bootstrap: { admin: async () => 'AAAA-BBBB-CCCC', registrar: async () => 'AAAA-BBBB-CCCC' },
        now: () => NOW,
        random: scripted([0.9]),
      });
      try {
        const job = await randomize(t, mode);
        assert.equal(job.state, 'failed', mode);
        assert.equal(job.error?.code, 'election_limit', mode);
        assert.match(job.error?.message ?? '', /most elections this demo allows/);
        assert.equal(world.elections.size, 0);
      } finally {
        await t.close();
      }
    }
  });
});
