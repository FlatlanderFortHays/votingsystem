// Randomize election (Phase 4a spec 7.4) against a stub federal built with the real
// buildManifest / signManifest / buildElectionRecord and a test signer, plus stub followers. It
// checks the call sequence, the time-based id and its -2 suffix, the trustee keygen through the
// trustee CLI, the popularity file, and the trustees' check before Open: a federal that swaps a
// trustee key or drops a requested optional option is refused and the election is never opened,
// and so is one that shows a state or county another manifest (equivocation), or one whose
// followers never confirm the manifest.
// Public mode (hosting spec 4.6) adds a 13th step: the previous OPEN simulator elections are closed
// and the trustee folders and popularity files beyond the newest five are pruned, only for
// elections federal reports as not OPEN and only inside the trustees folder. A 409 election_limit
// from federal fails the job with that code.
// The real-cluster run is the integrator's simulator.e2e.test.ts.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { generateTrusteeKey } from '@vs/crypto/ballot';
import {
  buildElectionRecord,
  buildManifest,
  manifestHash,
  signElectionRecord,
  signerFromSecretKey,
  signManifest,
} from '@vs/crypto/election';
import { bytesToB64u, ed25519Keygen } from '@vs/crypto/ledger';
import {
  listTiers,
  listTrustees,
  parseJurisdictionsConfig,
  SimJobViewSchema,
  SimRandomizeResultSchema,
  type ElectionDetail,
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
import { followerVerdict, prunableTrusteeDir } from '../src/randomize.js';
import {
  fixtureConfig,
  publicRequest,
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
  const at = (): string => NOW.toISOString();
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
      const e: StubElection = {
        detail: {
          electionId,
          title: cfg.ballotTemplate.title,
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
        const manifest = buildManifest(cfg, {
          electionId: e.detail.electionId,
          opensAt: body.opensAt as string,
          closesAt: body.closesAt as string,
          trustees: [...e.keys.values()],
          includeOptional: options.dropOptional === true ? [] : e.detail.includeOptional,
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

  return { cfg, fetch: fetchStub, calls, elections, signer };
}

/** 0 for the optional-option draw (vale runs), then 0.5 for every popularity draw. */
function scripted(first: readonly number[]): () => number {
  let i = 0;
  return () => (i < first.length ? (first[i++] as number) : 0.5);
}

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

describe('Randomize election (stub federal)', () => {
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
      assert.equal(job.total, 12); // local mode: no closing step

      // The admin's calls, in order (setup first: enroll and log in).
      const admin = world.calls.filter((c) => c.startsWith('federal '));
      const trustees = listTrustees(world.cfg).map(
        () => `federal POST /elections/${BASE_ID}/trustees`,
      );
      assert.deepEqual(admin, [
        'federal POST /passkeys/register/options',
        'federal POST /passkeys/register/verify',
        'federal POST /login/options',
        'federal POST /login/verify',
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
      assert.equal(t.sim.status().election, null);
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
      assert.equal(t.sim.status().election, null);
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

describe('Randomize election in public mode (stub federal)', () => {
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
        assert.equal(job.total, 13);
        assert.equal(job.done, 13);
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
