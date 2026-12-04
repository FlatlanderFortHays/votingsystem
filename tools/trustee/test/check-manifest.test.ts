// trustee:check (check-manifest; Phase 3 spec 13.3, 16.3; DESIGN 8.2): a trustee verifies the
// manifest federal finalized against the federal key pinned in config, from a file or from
// federal's public API. Refused: another signer (bad_signature), a federal admin who uploaded a key
// in this trustee's name (key_substituted, THREAT_MODEL A4), a wrong joint key, a rogue PoK (S15),
// a share for another election or trustee, a share whose secret does not match its key, and a
// manifest not finalized yet. A broken share file is never echoed; federal down is exit 1.
// The tier cross-check: a dishonest federal that shows this CLI one manifest and the tiers another
// it also signed (manifest_equivocation, exit 2); a tier that is down or not synced yet (exit 1).
// Phase 4a: the contests must be the ballot template with some subset of the optional options
// removed (vale included or omitted: both OK; an extra, relabelled, reordered or missing required
// option: contests_mismatch), and the trustees are config.trustees, not the tiers.
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  encodePoint,
  encodeScalar,
  generateTrusteeKey,
  mulBase,
  randomScalar,
} from '@vs/crypto/ballot';
import {
  buildElectionRecord,
  buildManifest,
  manifestHash,
  signElectionRecord,
  signerFromSecretKey,
  signManifest,
  type TaggedSigner,
} from '@vs/crypto/election';
import { bytesToB64u, ed25519Keygen } from '@vs/crypto/ledger';
import {
  listTiers,
  listTrustees,
  TrusteePublicKeySchema,
  TrusteeShareFileSchema,
  type ElectionDetail,
  type SignedElectionRecord,
  type TierElectionStatus,
  type ElectionManifest,
  type JurisdictionsConfig,
  type SignedManifest,
  type TrusteePublicKeyWire,
  type TrusteeShareFile,
} from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import { runCheckManifest, runKeygen, type TrusteeCliOptions } from '../src/cli.js';

const ELECTION = 'e2e-phase3';
const OPENS = '2026-12-01T00:00:00.000Z';
const CLOSES = '2026-12-08T00:00:00.000Z';
const AT = '2026-12-01T00:00:00.000Z';

interface Run {
  code: number;
  out: string[];
  err: string[];
}

interface RawEndpoint {
  id: string;
  publicKey: string | null;
}

/** A copy of the repo config with a fresh Ed25519 key for every tier; secrets stay in memory. */
async function writeTestConfig(
  path: string,
): Promise<{ cfg: JurisdictionsConfig; signers: Map<string, TaggedSigner> }> {
  const raw = JSON.parse(await readFile(TEST_CONFIG_PATH, 'utf8')) as {
    federal: RawEndpoint;
    states: (RawEndpoint & { counties: RawEndpoint[] })[];
  };
  const signers = new Map<string, TaggedSigner>();
  for (const e of [raw.federal, ...raw.states.flatMap((s) => [s, ...s.counties])]) {
    const kp = ed25519Keygen();
    signers.set(e.id, signerFromSecretKey(kp.secretKey));
    e.publicKey = bytesToB64u(kp.publicKey);
  }
  await writeFile(path, JSON.stringify(raw, null, 2) + '\n');
  return { cfg: loadJurisdictionsConfig(path), signers };
}

describe('trustee:check', () => {
  let tmp: string;
  let configPath: string;
  let cfg: JurisdictionsConfig;
  let federal: TaggedSigner;
  let aurora: TaggedSigner;
  let shareDir: string;
  let trusteeIds: string[];
  let followerIds: string[];
  let keys: TrusteePublicKeyWire[];
  let manifest: ElectionManifest;
  let signed: SignedManifest;
  let manifestPath: string;
  const secrets: string[] = [];
  const runs: Run[] = [];

  const sharePath = (id: string, dir = shareDir): string => join(dir, `${id}.share.json`);

  async function check(argv: string[], options: TrusteeCliOptions = {}): Promise<Run> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCheckManifest(
      [...argv, '--config', configPath],
      (l) => out.push(l),
      (l) => err.push(l),
      options,
    );
    const run = { code, out, err };
    runs.push(run);
    return run;
  }

  async function writeJson(name: string, value: unknown): Promise<string> {
    const path = join(tmp, name);
    await writeFile(path, JSON.stringify(value, null, 2) + '\n');
    return path;
  }

  function expectFailed(r: Run, reason: string): void {
    assert.equal(r.code, 2, `expected exit 2 (${reason}): ${[...r.out, ...r.err].join('\n')}`);
    assert.deepEqual(r.out, []);
    assert.equal(r.err.length, 1, r.err.join('\n'));
    assert.ok(
      (r.err[0] ?? '').startsWith(`trustee:check: FAILED (${reason}): `),
      r.err[0] ?? '(no error line)',
    );
  }

  /** A copy of the manifest changed by `mutate`, re-signed by `signer` (default: federal). */
  function resigned(mutate: (m: ElectionManifest) => void, signer = federal): SignedManifest {
    const m = structuredClone(manifest);
    mutate(m);
    return signManifest(m, signer);
  }

  /** Federal's records 1-2 (DRAFT, KEY_CEREMONY), plus 3 (OPEN) bound to `open` if given. */
  function recordsFor(open: SignedManifest | null = null): SignedElectionRecord[] {
    const r1 = buildElectionRecord({
      electionId: ELECTION,
      prev: null,
      at: AT,
      manifestHash: null,
    });
    const r2 = buildElectionRecord({ electionId: ELECTION, prev: r1, at: AT, manifestHash: null });
    const out = [signElectionRecord(r1, federal), signElectionRecord(r2, federal)];
    if (open !== null) {
      const r3 = buildElectionRecord({
        electionId: ELECTION,
        prev: r2,
        at: AT,
        manifestHash: manifestHash(open.manifest),
      });
      out.push(signElectionRecord(r3, federal));
    }
    return out;
  }

  /** A tier's GET /election-status answer: it stored `held` (null: nothing yet). */
  function statusOf(
    tierId: string,
    held: SignedManifest | null,
    lastRecord: SignedElectionRecord | null = recordsFor()[1] ?? null,
  ): TierElectionStatus {
    return {
      tier: tierId,
      electionId: ELECTION,
      state: lastRecord?.record.to ?? null,
      manifestHash: held === null ? null : manifestHash(held.manifest),
      lastRecord,
      lastRecordBoardSeq: lastRecord === null ? null : 7,
      updatedAt: lastRecord === null ? null : AT,
    };
  }

  /** --tier-url for every state and county, at `<base>/<tierId>`. */
  const tierArgs = (base: string): string[] =>
    followerIds.flatMap((id) => ['--tier-url', `${id}=${base}/${id}`]);

  /** Federal's public ElectionDetail for the election, with `manifest` (null: not finalized). */
  function detailWith(m: SignedManifest | null): ElectionDetail {
    const r1 = buildElectionRecord({
      electionId: ELECTION,
      prev: null,
      at: AT,
      manifestHash: null,
    });
    const r2 = buildElectionRecord({ electionId: ELECTION, prev: r1, at: AT, manifestHash: null });
    return {
      electionId: ELECTION,
      title: cfg.ballotTemplate.title,
      includeOptional: [],
      state: 'KEY_CEREMONY',
      createdAt: AT,
      updatedAt: AT,
      trustees: keys.map((k) => ({ trusteeId: k.trusteeId, key: k, uploadedAt: AT })),
      manifest: m,
      manifestHash: m === null ? null : manifestHash(m.manifest),
      records: [signElectionRecord(r1, federal), signElectionRecord(r2, federal)],
    };
  }

  /**
   * A node:http stand-in for federal serving `GET /elections/<id>` with `body` (or a status), and
   * for every state and county at `/<tierId>/election-status/<id>` (default: each holds `signed`).
   */
  async function stubFederal(
    answer: () => { status: number; body: unknown },
    tierAnswer: (tierId: string) => { status: number; body: unknown } = (id) => ({
      status: 200,
      body: statusOf(id, signed),
    }),
  ): Promise<{ url: string; paths: string[]; close: () => Promise<void> }> {
    const paths: string[] = [];
    const server: Server = createServer((req, res) => {
      paths.push(req.url ?? '');
      const tier = /^\/([a-z0-9-]+)\/election-status\/([a-z0-9-]+)$/.exec(req.url ?? '');
      const a =
        req.method === 'GET' && req.url === `/elections/${ELECTION}`
          ? answer()
          : req.method === 'GET' && tier !== null && tier[2] === ELECTION
            ? tierAnswer(tier[1] ?? '')
            : { status: 404, body: { error: 'not_found' } };
      res.writeHead(a.status, { 'content-type': 'application/json' });
      res.end(typeof a.body === 'string' ? a.body : JSON.stringify(a.body));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    return {
      url: `http://127.0.0.1:${port}`,
      paths,
      close: () => new Promise<void>((r) => server.close(() => r())),
    };
  }

  before(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'vs-trustee-check-'));
    configPath = join(tmp, 'jurisdictions.json');
    const written = await writeTestConfig(configPath);
    cfg = written.cfg;
    federal = written.signers.get('federal') as TaggedSigner;
    aurora = written.signers.get('aurora') as TaggedSigner;
    trusteeIds = listTrustees(cfg).map((t) => t.id);
    followerIds = listTiers(cfg)
      .filter((t) => t.kind !== 'federal')
      .map((t) => t.id);

    // The ceremony: all six keys with the real CLI.
    shareDir = join(tmp, 'shares');
    const errs: string[] = [];
    const code = await runKeygen(
      ['--election', ELECTION, '--all', '--out', shareDir, '--config', configPath],
      () => undefined,
      (l) => errs.push(l),
    );
    assert.equal(code, 0, errs.join('\n'));
    keys = [];
    for (const id of trusteeIds) {
      keys.push(
        TrusteePublicKeySchema.parse(
          JSON.parse(await readFile(join(shareDir, `${id}.pub.json`), 'utf8')),
        ),
      );
      const share = TrusteeShareFileSchema.parse(JSON.parse(await readFile(sharePath(id), 'utf8')));
      secrets.push(share.secretScalar);
    }
    manifest = buildManifest(cfg, {
      electionId: ELECTION,
      opensAt: OPENS,
      closesAt: CLOSES,
      trustees: [...keys].reverse(), // any order in, config order out
    });
    signed = signManifest(manifest, federal);
    manifestPath = await writeJson('manifest.json', signed);
  });
  after(async () => {
    // No run, success or failure, ever printed a secret scalar.
    assert.ok(runs.length > 10);
    const text = runs.flatMap((r) => [...r.out, ...r.err]).join('\n');
    for (const s of secrets) assert.ok(!text.includes(s), 'a secret scalar was printed');
    await rm(tmp, { recursive: true, force: true });
  });

  it('OK via --manifest, for every trustee', async () => {
    for (const [i, id] of trusteeIds.entries()) {
      const r = await check(['--share', sharePath(id), '--manifest', manifestPath]);
      assert.equal(r.code, 0, r.err.join('\n'));
      assert.deepEqual(r.err, []);
      assert.deepEqual(r.out, [
        `OK: the manifest for ${ELECTION} is signed by the federal key pinned in config.`,
        `  manifest hash: ${manifestHash(manifest)}`,
        `  your key (${id}) is trustee ${i + 1} of 6 and matches your secret share.`,
        '  the joint key is the sum of all 6 trustee keys, each with a valid proof of knowledge.',
      ]);
    }
  });

  it('OK via --federal against a node:http stand-in, cross-checked at every tier', async () => {
    const stub = await stubFederal(() => ({ status: 200, body: detailWith(signed) }));
    try {
      const r = await check([
        '--share',
        sharePath('pine'),
        '--federal',
        `${stub.url}/`,
        ...tierArgs(stub.url),
      ]);
      assert.equal(r.code, 0, r.err.join('\n'));
      assert.equal(r.out[1], `  manifest hash: ${manifestHash(manifest)}`);
      assert.equal(
        r.out[4],
        '  all 5 state and county tiers hold this same manifest (no equivocation by federal).',
      );
      assert.deepEqual(
        [...stub.paths].sort(),
        [
          `/elections/${ELECTION}`,
          ...followerIds.map((id) => `/${id}/election-status/${ELECTION}`),
        ].sort(),
      );
    } finally {
      await stub.close();
    }
  });

  it('OK via an injected fetch (redirects refused, a timeout set; tiers at their dev ports)', async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const ports = new Map(listTiers(cfg).map((t) => [String(t.devPort), t.id]));
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      seen.push({ url: url.href, init });
      const body = url.pathname.startsWith('/elections/')
        ? detailWith(signed)
        : statusOf(ports.get(url.port) ?? '?', signed);
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const r = await check(
      ['--share', sharePath('harbor'), '--federal', 'http://federal.test:8600'],
      { fetch: fakeFetch },
    );
    assert.equal(r.code, 0, r.err.join('\n'));
    assert.equal(seen.length, 1 + followerIds.length);
    assert.equal(seen[0]?.url, `http://federal.test:8600/elections/${ELECTION}`);
    // No --tier-url and no publicUrl in config: each tier at its local dev port.
    assert.deepEqual(
      seen
        .slice(1)
        .map((x) => x.url)
        .sort(),
      listTiers(cfg)
        .filter((t) => t.kind !== 'federal')
        .map((t) => `http://127.0.0.1:${t.devPort}/election-status/${ELECTION}`)
        .sort(),
    );
    for (const x of seen) {
      assert.equal(x.init?.redirect, 'error');
      assert.ok(x.init?.signal instanceof AbortSignal);
    }
  });

  // ---- the tier cross-check: is this the manifest everyone else holds? ----

  /** A complete, valid manifest with six keys the federal insider generated (A4). */
  function insiderManifest(): SignedManifest {
    return signManifest(
      buildManifest(cfg, {
        electionId: ELECTION,
        opensAt: OPENS,
        closesAt: CLOSES,
        trustees: trusteeIds.map((id) => generateTrusteeKey(ELECTION, id).json),
      }),
      federal,
    );
  }

  it('manifest_equivocation: federal shows this trustee M1 but the tiers hold M2 it also signed (A4)', async () => {
    const m2 = insiderManifest();
    const stub = await stubFederal(
      () => ({ status: 200, body: detailWith(signed) }),
      (id) => ({ status: 200, body: statusOf(id, m2) }),
    );
    try {
      for (const id of ['pine', 'harbor']) {
        const r = await check([
          '--share',
          sharePath(id),
          '--federal',
          stub.url,
          ...tierArgs(stub.url),
        ]);
        expectFailed(r, 'manifest_equivocation');
        assert.ok(r.err[0]?.includes(manifestHash(m2.manifest)), r.err[0]);
        assert.ok(r.err[0]?.includes('do not open the election'), r.err[0]);
      }
    } finally {
      await stub.close();
    }
  });

  it('manifest_equivocation: one tier is enough, even when the others are down', async () => {
    const m2 = insiderManifest();
    const stub = await stubFederal(
      () => ({ status: 200, body: detailWith(signed) }),
      (id) =>
        id === 'aurora'
          ? { status: 200, body: statusOf(id, m2) }
          : { status: 503, body: { error: 'unavailable' } },
    );
    try {
      const r = await check([
        '--share',
        sharePath('pine'),
        '--federal',
        stub.url,
        ...tierArgs(stub.url),
      ]);
      expectFailed(r, 'manifest_equivocation');
      assert.match(r.err[0] ?? '', /tier aurora verified and stored manifest/);
    } finally {
      await stub.close();
    }
  });

  it("manifest_equivocation: a tier's federal-signed OPEN record binds another manifest", async () => {
    const m2 = insiderManifest();
    const stub = await stubFederal(
      () => ({ status: 200, body: detailWith(signed) }),
      // The tier reports the checked hash (it lies or is stale), but federal's signature on its
      // OPEN record binds M2: federal's own evidence.
      (id) => ({ status: 200, body: statusOf(id, signed, recordsFor(m2)[2] ?? null) }),
    );
    try {
      const r = await check([
        '--share',
        sharePath('pine'),
        '--federal',
        stub.url,
        ...tierArgs(stub.url),
      ]);
      expectFailed(r, 'manifest_equivocation');
      assert.match(r.err[0] ?? '', /federal signed record 3 \(OPEN\) held by tier/);
    } finally {
      await stub.close();
    }
  });

  it("manifest_equivocation: federal's own OPEN record binds another manifest than it shows", async () => {
    const m2 = insiderManifest();
    const stub = await stubFederal(() => ({
      status: 200,
      body: { ...detailWith(signed), state: 'OPEN', records: recordsFor(m2) },
    }));
    try {
      const r = await check([
        '--share',
        sharePath('pine'),
        '--federal',
        stub.url,
        ...tierArgs(stub.url),
      ]);
      expectFailed(r, 'manifest_equivocation');
      assert.match(r.err[0] ?? '', /federal's own record 3 \(OPEN\) binds manifest/);
    } finally {
      await stub.close();
    }
  });

  it('not confirmed (exit 1): a tier down, not synced yet, or answering with a forged record', async () => {
    const forged = structuredClone(recordsFor()[1]!);
    forged.record.at = '2030-01-01T00:00:00.000Z';
    const answers: Record<string, (id: string) => { status: number; body: unknown }> = {
      down: () => ({ status: 503, body: { error: 'unavailable' } }),
      'not synced': (id) => ({ status: 200, body: statusOf(id, null) }),
      'not known': (id) => ({ status: 200, body: statusOf(id, null, null) }),
      junk: () => ({ status: 200, body: { hello: 'world' } }),
      'another tier': () => ({ status: 200, body: statusOf('cedar', signed) }),
      'forged record': (id) => ({ status: 200, body: statusOf(id, signed, forged) }),
    };
    for (const [what, answer] of Object.entries(answers)) {
      const stub = await stubFederal(
        () => ({ status: 200, body: detailWith(signed) }),
        (id) => (id === 'harbor' ? answer(id) : { status: 200, body: statusOf(id, signed) }),
      );
      try {
        const r = await check([
          '--share',
          sharePath('pine'),
          '--federal',
          stub.url,
          ...tierArgs(stub.url),
        ]);
        assert.equal(r.code, 1, `${what}: ${r.err.join('\n')}`);
        assert.deepEqual(r.out, [], what);
        assert.equal(r.err.length, 1, what);
        assert.match(
          r.err[0] ?? '',
          /^trustee:check: the manifest checks passed, but 1 of 5 tiers could not confirm/,
          what,
        );
        assert.match(r.err[0] ?? '', /run the check again once every tier has synced$/, what);
      } finally {
        await stub.close();
      }
    }
  });

  it('--manifest --tiers cross-checks too; --tier-url needs it, and must name a known tier', async () => {
    const m2 = insiderManifest();
    const stub = await stubFederal(
      () => ({ status: 404, body: {} }),
      (id) => ({ status: 200, body: statusOf(id, id === 'cedar' ? m2 : signed) }),
    );
    try {
      const plain = await check(['--share', sharePath('pine'), '--manifest', manifestPath]);
      assert.equal(plain.code, 0, plain.err.join('\n'));
      assert.equal(plain.out.length, 4, 'no cross-check without --tiers');
      const crossed = await check([
        '--share',
        sharePath('pine'),
        '--manifest',
        manifestPath,
        '--tiers',
        ...tierArgs(stub.url),
      ]);
      expectFailed(crossed, 'manifest_equivocation');
      assert.match(crossed.err[0] ?? '', /tier cedar verified and stored manifest/);
    } finally {
      await stub.close();
    }
    for (const [argv, message] of [
      [['--tier-url', 'pine=http://x.test'], /--tier-url needs --federal or --tiers/],
      [
        ['--tiers', '--tier-url', 'federal=http://x.test'],
        /"federal" is not a state or county tier/,
      ],
      [['--tiers', '--tier-url', 'pine'], /expects <tierId>=<baseUrl>/],
      [
        ['--tiers', '--tier-url', 'pine=http://x.test', '--tier-url', 'pine=http://y.test'],
        /pine is given twice/,
      ],
    ] as const) {
      const r = await check(['--share', sharePath('pine'), '--manifest', manifestPath, ...argv]);
      assert.equal(r.code, 1, argv.join(' '));
      assert.deepEqual(r.out, []);
      assert.match(r.err.join('\n'), message);
    }
  });

  it('bad_signature: a manifest signed by another key than the pinned federal key', async () => {
    const forged = signManifest(manifest, aurora);
    const path = await writeJson('forged.json', forged);
    expectFailed(await check(['--share', sharePath('pine'), '--manifest', path]), 'bad_signature');
    // The same forgery served by "federal": the key in config decides, not the answer.
    const r = await check(['--share', sharePath('pine'), '--federal', 'http://federal.test'], {
      fetch: (async () => new Response(JSON.stringify(detailWith(forged)))) as typeof fetch,
    });
    expectFailed(r, 'bad_signature');
  });

  it('bad_signature: one field changed after signing', async () => {
    const tampered = structuredClone(signed);
    tampered.manifest.closesAt = '2026-12-09T00:00:00.000Z';
    const path = await writeJson('tampered.json', tampered);
    expectFailed(await check(['--share', sharePath('pine'), '--manifest', path]), 'bad_signature');
  });

  it('key_substituted: federal published another key for this trustee (A4)', async () => {
    // A federal admin generated a key in pine's name: it has a valid PoK, the joint key is
    // consistent and federal signed it. Only pine's own share reveals the substitution.
    const rogue = generateTrusteeKey(ELECTION, 'pine').json;
    const substituted = signManifest(
      buildManifest(cfg, {
        electionId: ELECTION,
        opensAt: OPENS,
        closesAt: CLOSES,
        trustees: keys.map((k) => (k.trusteeId === 'pine' ? rogue : k)),
      }),
      federal,
    );
    const path = await writeJson('substituted.json', substituted);
    const r = await check(['--share', sharePath('pine'), '--manifest', path]);
    expectFailed(r, 'key_substituted');
    assert.equal(
      r.err[0],
      'trustee:check: FAILED (key_substituted): the manifest holds a different key for pine: someone replaced your key',
    );
    // Every other trustee's key is genuine: their own check passes.
    const cedar = await check(['--share', sharePath('cedar'), '--manifest', path]);
    assert.equal(cedar.code, 0, cedar.err.join('\n'));
  });

  it('joint_key_mismatch: a joint key that is not the sum of the trustee keys', async () => {
    const wrong = resigned((m) => {
      m.jointKey = encodePoint(mulBase(randomScalar()));
    });
    const path = await writeJson('joint.json', wrong);
    expectFailed(
      await check(['--share', sharePath('pine'), '--manifest', path]),
      'joint_key_mismatch',
    );
  });

  it('invalid_trustee_key: a trustee key whose PoK does not verify (S15)', async () => {
    const rogue = resigned((m) => {
      const t = m.trustees[1];
      const other = m.trustees[2];
      if (t === undefined || other === undefined) throw new Error('fixture');
      t.pok = { ...t.pok, z: other.pok.z };
    });
    const path = await writeJson('rogue.json', rogue);
    expectFailed(
      await check(['--share', sharePath('pine'), '--manifest', path]),
      'invalid_trustee_key',
    );
  });

  it('wrong_election: a share made for another election', async () => {
    const otherDir = join(tmp, 'other-election');
    const errs: string[] = [];
    const code = await runKeygen(
      ['--election', 'other-2026', '--trustee', 'pine', '--out', otherDir, '--config', configPath],
      () => undefined,
      (l) => errs.push(l),
    );
    assert.equal(code, 0, errs.join('\n'));
    secrets.push(
      TrusteeShareFileSchema.parse(JSON.parse(await readFile(sharePath('pine', otherDir), 'utf8')))
        .secretScalar,
    );
    expectFailed(
      await check(['--share', sharePath('pine', otherDir), '--manifest', manifestPath]),
      'wrong_election',
    );
  });

  it('key_missing: the share belongs to no trustee of the manifest', async () => {
    const kp = generateTrusteeKey(ELECTION, 'atlantis');
    const share: TrusteeShareFile = {
      format: 'vs-trustee-share/v1',
      electionId: ELECTION,
      trusteeId: 'atlantis',
      secretScalar: encodeScalar(kp.secret),
      publicKey: kp.json.publicKey,
      createdAt: AT,
    };
    secrets.push(share.secretScalar);
    const path = await writeJson('atlantis.share.json', share);
    expectFailed(await check(['--share', path, '--manifest', manifestPath]), 'key_missing');
  });

  it("share_mismatch: the share's secret is not the secret of its public key", async () => {
    const real = TrusteeShareFileSchema.parse(
      JSON.parse(await readFile(sharePath('cedar'), 'utf8')),
    );
    const otherSecret = encodeScalar(randomScalar());
    secrets.push(otherSecret);
    const path = await writeJson('cedar-mismatch.share.json', {
      ...real,
      secretScalar: otherSecret,
    });
    expectFailed(await check(['--share', path, '--manifest', manifestPath]), 'share_mismatch');
  });

  it('not_finalized: federal has no manifest yet (exit 2)', async () => {
    const stub = await stubFederal(() => ({ status: 200, body: detailWith(null) }));
    try {
      const r = await check(['--share', sharePath('pine'), '--federal', stub.url]);
      expectFailed(r, 'not_finalized');
    } finally {
      await stub.close();
    }
  });

  it('an unreadable or invalid share file is exit 1 and never echoed', async () => {
    const MARK = 'Zm9yZ2V0LW1lLW5vdC1zZWNyZXQtc2NhbGFyLW1hcms';
    const notJson = join(tmp, 'broken.share.json');
    await writeFile(notJson, `{"secretScalar": "${MARK}", oops`);
    const wrongShape = await writeJson('wrong-shape.share.json', {
      format: 'vs-trustee-share/v1',
      electionId: ELECTION,
      trusteeId: 'pine',
      secretScalar: `${MARK}!!`,
      publicKey: keys[2]?.publicKey,
      createdAt: AT,
      note: MARK,
    });
    for (const [path, expected] of [
      [notJson, `trustee:check: trustee share file ${notJson} is not valid JSON`],
      [
        wrongShape,
        `trustee:check: trustee share file ${wrongShape} is invalid (fields: secretScalar, (root))`,
      ],
    ] as const) {
      const r = await check(['--share', path, '--manifest', manifestPath]);
      assert.equal(r.code, 1);
      assert.deepEqual(r.out, []);
      assert.deepEqual(r.err, [expected]);
      assert.ok(!r.err.join('\n').includes(MARK), 'share contents echoed');
    }
    const missing = join(tmp, 'no-such.share.json');
    const r = await check(['--share', missing, '--manifest', manifestPath]);
    assert.equal(r.code, 1);
    assert.deepEqual(r.err, [`trustee:check: cannot read trustee share file ${missing} (ENOENT)`]);
  });

  it('federal unreachable, an HTTP error or a non-detail answer is exit 1', async () => {
    // A port that was free a moment ago: nothing listens there now.
    const gone = await stubFederal(() => ({ status: 200, body: {} }));
    await gone.close();
    const down = await check(['--share', sharePath('pine'), '--federal', gone.url]);
    assert.equal(down.code, 1);
    assert.match(
      down.err[0] ?? '',
      /^trustee:check: federal is unreachable at http:\/\/127\.0\.0\.1:\d+: /,
    );

    const failing = await stubFederal(() => ({ status: 503, body: { error: 'unavailable' } }));
    try {
      const r = await check(['--share', sharePath('pine'), '--federal', failing.url]);
      assert.equal(r.code, 1);
      assert.deepEqual(r.err, [
        `trustee:check: federal answered HTTP 503 for /elections/${ELECTION}`,
      ]);
    } finally {
      await failing.close();
    }

    const junk = await stubFederal(() => ({ status: 200, body: { manifest: signed } }));
    try {
      const r = await check(['--share', sharePath('pine'), '--federal', junk.url]);
      assert.equal(r.code, 1);
      assert.deepEqual(r.err, ["trustee:check: federal's answer is not an election detail"]);
    } finally {
      await junk.close();
    }

    const throwing = await check(
      ['--share', sharePath('pine'), '--federal', 'http://federal.test'],
      {
        fetch: (async () => {
          throw new TypeError('fetch failed');
        }) as typeof fetch,
      },
    );
    assert.equal(throwing.code, 1);
    assert.match(throwing.err[0] ?? '', /federal is unreachable/);

    const huge = await check(['--share', sharePath('pine'), '--federal', 'http://federal.test'], {
      fetch: (async () => new Response('x'.repeat(1024 * 1024 + 1))) as typeof fetch,
    });
    assert.equal(huge.code, 1);
    assert.match(huge.err[0] ?? '', /larger than 1048576 bytes/);
  });

  it('usage errors are exit 1', async () => {
    for (const argv of [
      ['--manifest', manifestPath],
      ['--share', sharePath('pine')],
      ['--share', sharePath('pine'), '--manifest', manifestPath, '--federal', 'http://x.test'],
      ['--share', sharePath('pine'), '--manifest', manifestPath, '--bogus'],
    ]) {
      const r = await check(argv);
      assert.equal(r.code, 1, argv.join(' '));
      assert.deepEqual(r.out, []);
      assert.match(r.err.join('\n'), /usage: npm run trustee:check/);
    }
    const badConfig = await runCheckManifest(
      [
        '--share',
        sharePath('pine'),
        '--manifest',
        manifestPath,
        '--config',
        join(tmp, 'nope.json'),
      ],
      () => undefined,
      () => undefined,
    );
    assert.equal(badConfig, 1);
  });
  // ---- the ballot template (Phase 4a): optional options may be included or not, nothing else ----

  it('contests: the template with vale included or omitted both pass', async () => {
    assert.ok(!manifest.contests[0]!.options.some((o) => o.optionId === 'vale'));
    const withVale = signManifest(
      buildManifest(cfg, {
        electionId: ELECTION,
        opensAt: OPENS,
        closesAt: CLOSES,
        trustees: keys,
        includeOptional: [{ contestId: 'president', optionId: 'vale' }],
      }),
      federal,
    );
    assert.deepEqual(
      withVale.manifest.contests[0]!.options.map((o) => o.optionId),
      ['rivers', 'summit', 'meadow', 'skip', 'vale'],
    );
    for (const m of [signed, withVale]) {
      const path = await writeJson('template-ok.json', m);
      const r = await check(['--share', sharePath('pine'), '--manifest', path]);
      assert.equal(r.code, 0, r.err.join('\n'));
      assert.equal(r.out[1], `  manifest hash: ${manifestHash(m.manifest)}`);
    }
  });

  it('contests_mismatch: an extra, relabelled, reordered or missing required option (re-signed by federal)', async () => {
    const president = (m: ElectionManifest) => {
      const c = m.contests.find((x) => x.contestId === 'president');
      if (c === undefined) throw new Error('fixture');
      return c;
    };
    const cases: [string, (m: ElectionManifest) => void][] = [
      ['extra', (m) => void president(m).options.push({ optionId: 'mallory', label: 'Mallory' })],
      ['relabelled', (m) => void (president(m).options[0]!.label = 'Someone Else')],
      ['renamed id', (m) => void (president(m).options[0]!.optionId = 'riverz')],
      ['reordered', (m) => void president(m).options.reverse()],
      ['missing', (m) => void president(m).options.splice(1, 1)],
      [
        'vale out of order',
        (m) => void president(m).options.unshift({ optionId: 'vale', label: 'Robin Vale' }),
      ],
      [
        'vale relabelled',
        (m) => void president(m).options.push({ optionId: 'vale', label: 'Robin Vail' }),
      ],
      ['contest retitled', (m) => void (president(m).title = 'Supreme Leader')],
    ];
    for (const [what, mutate] of cases) {
      const path = await writeJson(`contests-${what.replace(/ /g, '-')}.json`, resigned(mutate));
      const r = await check(['--share', sharePath('pine'), '--manifest', path]);
      assert.equal(r.code, 2, `${what}: ${r.err.join('\n')}`);
      expectFailed(r, 'contests_mismatch');
    }
  });

  // ---- Phase 5a: a version 2 manifest (the election's name, its year and renamed teams) ----

  it('a v2 manifest with renamed teams and its own name passes; a v2 structure change fails', async () => {
    const v2 = buildManifest(cfg, {
      electionId: ELECTION,
      opensAt: OPENS,
      closesAt: CLOSES,
      trustees: keys,
      includeOptional: [{ contestId: 'president', optionId: 'vale' }],
      year: 2027,
      title: '2027 Presidential Election',
      optionLabels: [
        { contestId: 'president', optionId: 'rivers', label: 'Team Red' },
        { contestId: 'president', optionId: 'summit', label: 'Team Blue' },
        { contestId: 'president', optionId: 'vale', label: 'Team C' },
      ],
    });
    assert.equal(v2.version, 2);
    const signedV2 = signManifest(v2, federal);
    const okPath = await writeJson('v2-renamed.json', signedV2);
    const ok = await check(['--share', sharePath('pine'), '--manifest', okPath]);
    assert.equal(ok.code, 0, ok.err.join('\n'));
    assert.equal(ok.out[1], `  manifest hash: ${manifestHash(v2)}`);
    // Labels are free in v2, the structure is not: reordered, extra or missing options fail.
    const president = (m: ElectionManifest) => {
      const c = m.contests.find((x) => x.contestId === 'president');
      if (c === undefined) throw new Error('fixture');
      return c;
    };
    const cases: [string, (m: ElectionManifest) => void][] = [
      ['reordered', (m) => void president(m).options.reverse()],
      ['extra', (m) => void president(m).options.push({ optionId: 'mallory', label: 'Mallory' })],
      ['missing', (m) => void president(m).options.splice(1, 1)],
      ['contest retitled', (m) => void (president(m).title = 'Supreme Leader')],
    ];
    for (const [what, mutate] of cases) {
      const m = structuredClone(v2);
      mutate(m);
      const path = await writeJson(`v2-${what.replace(/ /g, '-')}.json`, signManifest(m, federal));
      const r = await check(['--share', sharePath('pine'), '--manifest', path]);
      expectFailed(r, 'contests_mismatch');
    }
    // A label outside the bounds (a bidi override) is not a manifest at all.
    const bidi = structuredClone(v2);
    president(bidi).options[0]!.label = 'Team ‮Red';
    const bidiPath = await writeJson('v2-bidi.json', signManifest(bidi, federal));
    const refused = await check(['--share', sharePath('pine'), '--manifest', bidiPath]);
    assert.notEqual(refused.code, 0, refused.out.join('\n'));
  });

  it('trustees are config.trustees: a four-trustee config checks its own manifest and refuses one listing the tiers', async () => {
    const four = [
      { id: 'federal', name: 'Federal election office' },
      { id: 'team-a-observer', name: 'Team A observer' },
      { id: 'team-b-observer', name: 'Team B observer' },
      { id: 'auditor', name: 'Independent auditor' },
    ];
    const fourPath = join(tmp, 'four-trustees.json');
    await writeFile(fourPath, JSON.stringify({ ...structuredClone(cfg), trustees: four }));
    const fourCfg = loadJurisdictionsConfig(fourPath);
    const dir = join(tmp, 'four-shares');
    const errs: string[] = [];
    const code = await runKeygen(
      ['--election', ELECTION, '--all', '--out', dir, '--config', fourPath],
      () => undefined,
      (l) => errs.push(l),
    );
    assert.equal(code, 0, errs.join('\n'));
    const fourKeys: TrusteePublicKeyWire[] = [];
    for (const t of four) {
      fourKeys.push(
        TrusteePublicKeySchema.parse(
          JSON.parse(await readFile(join(dir, `${t.id}.pub.json`), 'utf8')),
        ),
      );
      secrets.push(
        TrusteeShareFileSchema.parse(JSON.parse(await readFile(sharePath(t.id, dir), 'utf8')))
          .secretScalar,
      );
    }
    const fourSigned = signManifest(
      buildManifest(fourCfg, {
        electionId: ELECTION,
        opensAt: OPENS,
        closesAt: CLOSES,
        trustees: fourKeys,
      }),
      federal,
    );
    assert.deepEqual(
      fourSigned.manifest.trustees.map((t) => t.trusteeId),
      four.map((t) => t.id),
    );
    const fourManifest = await writeJson('four-manifest.json', fourSigned);
    const run = async (args: string[]): Promise<Run> => {
      const out: string[] = [];
      const err: string[] = [];
      const c = await runCheckManifest(
        [...args, '--config', fourPath],
        (l) => out.push(l),
        (l) => err.push(l),
      );
      const r = { code: c, out, err };
      runs.push(r);
      return r;
    };
    const ok = await run(['--share', sharePath('auditor', dir), '--manifest', fourManifest]);
    assert.equal(ok.code, 0, ok.err.join('\n'));
    assert.equal(
      ok.out[2],
      '  your key (auditor) is trustee 4 of 4 and matches your secret share.',
    );
    // The six-tier-trustee manifest (validly signed by federal) is not what this config expects.
    expectFailed(
      await run(['--share', sharePath('federal', dir), '--manifest', manifestPath]),
      'trustees_mismatch',
    );
  });
});
