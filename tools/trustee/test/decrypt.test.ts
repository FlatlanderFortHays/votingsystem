// trustee:decrypt (Phase 5b spec 7.7, 10.2; DESIGN 8.6, 12) with a fetch stub: writes a valid shares
// file (every proof verifies against the trustee's manifest key; mode 0644; never overwritten);
// refuses a substituted key, a tampered basis, a basis tied to another record 5, no record 5, a tier
// that accepted another basis (basis_equivocation) and an agreeing tier that refused it
// (basis_disputed); exits 1 while an agreeing tier has not re-checked the basis; only warns about a
// refusing odd tier; nothing to decrypt -> exit 0 and no file; no output line ever carries the
// secret or a share value.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  addCiphertexts,
  ciphertextFromJson,
  ciphertextToBytes,
  decodeNonIdentityPoint,
  encryptBallot,
  generateTrusteeKey,
  ZERO_CIPHERTEXT,
  type Ciphertext,
} from '@vs/crypto/ballot';
import {
  buildElectionRecord,
  buildManifest,
  countBasisHash,
  electionRecordHash,
  manifestHash,
  signCountBasis,
  signElectionRecord,
  signerFromSecretKey,
  signManifest,
  verifyTrusteeShares,
  type TaggedSigner,
} from '@vs/crypto/election';
import {
  bytesToB64u,
  ed25519Keygen,
  totalsJsonHash,
  totalsToJson,
  type TotalsRow,
} from '@vs/crypto/ledger';
import {
  ballotStyleSpecFromManifest,
  COUNT_BASIS_FORMAT,
  COUNT_VIEW_FORMAT,
  listTiers,
  RESULTS_FORMAT,
  TrusteePublicKeySchema,
  type CountBasis,
  type CountBasisCounty,
  type CountTotals,
  type ElectionManifest,
  type ElectionRecord,
  type JurisdictionsConfig,
  type SignedElectionRecord,
  type SnapshotDigest,
  type TrusteePublicKeyWire,
} from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import { runKeygen } from '../src/cli.js';
import { readTrusteeSharesFile, runDecrypt, SHARES_FILE_SUFFIX } from '../src/decrypt.js';
import { readTrusteeShareFile } from '../src/share-file.js';

const ELECTION = 'decrypt-test';
const FEDERAL = 'https://federal.example.test';
const at = (i: number): string => new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString();

interface RawEndpoint {
  id: string;
  publicKey: string | null;
}

interface Run {
  code: number;
  out: string[];
  err: string[];
}

describe('trustee:decrypt', () => {
  let tmp: string;
  let configPath: string;
  let cfg: JurisdictionsConfig;
  let federal: TaggedSigner;
  let shareDir: string;
  let keys: TrusteePublicKeyWire[];
  let manifest: ElectionManifest;
  let records: SignedElectionRecord[];
  const secrets: string[] = [];
  const runs: Run[] = [];

  before(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'vs-decrypt-'));
    configPath = join(tmp, 'config.json');
    const raw = JSON.parse(await readFile(TEST_CONFIG_PATH, 'utf8')) as {
      federal: RawEndpoint;
      states: (RawEndpoint & { counties: RawEndpoint[] })[];
    };
    for (const e of [raw.federal, ...raw.states.flatMap((s) => [s, ...s.counties])]) {
      const kp = ed25519Keygen();
      if (e.id === 'federal') federal = signerFromSecretKey(kp.secretKey);
      e.publicKey = bytesToB64u(kp.publicKey);
    }
    await writeFile(configPath, JSON.stringify(raw, null, 2) + '\n');
    cfg = loadJurisdictionsConfig(configPath);
    shareDir = join(tmp, 'keys');
    const kg = await runKeygen(
      ['--election', ELECTION, '--all', '--out', shareDir, '--config', configPath],
      () => undefined,
      () => undefined,
    );
    assert.equal(kg, 0);
    keys = [];
    for (const t of cfg.trustees) {
      keys.push(
        TrusteePublicKeySchema.parse(
          JSON.parse(await readFile(join(shareDir, `${t.id}.pub.json`), 'utf8')),
        ),
      );
      secrets.push((await readTrusteeShareFile(join(shareDir, `${t.id}.share.json`))).secretScalar);
    }
    manifest = buildManifest(cfg, {
      electionId: ELECTION,
      opensAt: at(0),
      closesAt: at(600),
      trustees: keys,
    });
    const mh = manifestHash(manifest);
    const plain: ElectionRecord[] = [];
    for (let i = 0; i < 5; i++) {
      plain.push(
        buildElectionRecord({
          electionId: ELECTION,
          prev: plain[i - 1] ?? null,
          at: at(i),
          manifestHash: i >= 2 ? mh : null,
        }),
      );
    }
    records = plain.map((r) => signElectionRecord(r, federal));
  });
  after(async () => {
    const all = runs.flatMap((r) => [...r.out, ...r.err]).join('\n');
    for (const s of secrets) assert.ok(!all.includes(s), 'a secret was printed');
    await rm(tmp, { recursive: true, force: true });
  });

  // ---- fixtures ----

  function castTotals(countyId: string, n: number): CountTotals {
    const style = ballotStyleSpecFromManifest(manifest, countyId);
    const jointKey = decodeNonIdentityPoint(manifest.jointKey);
    const sums = new Map<string, Ciphertext>();
    for (let i = 0; i < n; i++) {
      const choices: Record<string, string[]> = {};
      style.contests.forEach(
        (c, ci) => (choices[c.contestId] = [c.options[(i + ci) % c.options.length]!]),
      );
      const { ballot } = encryptBallot({
        electionId: ELECTION,
        jointKey,
        alias: bytesToB64u(randomBytes(16)),
        style,
        choices,
      });
      for (const c of ballot.contests) {
        for (const sel of c.selections) {
          const key = `${c.contestId}/${sel.optionId}`;
          sums.set(key, addCiphertexts(sums.get(key) ?? ZERO_CIPHERTEXT, ciphertextFromJson(sel)));
        }
      }
    }
    const rows: TotalsRow[] = [...sums].map(([key, ct]) => {
      const [contestId, optionId] = key.split('/') as [string, string];
      const b = ciphertextToBytes(ct);
      return { contestId, optionId, alpha: b.alpha, beta: b.beta, ballotCount: n };
    });
    return totalsToJson(ELECTION, countyId, rows);
  }

  const digest = (t: CountTotals, n: number): SnapshotDigest => ({
    ballotCount: n,
    submissionCount: n,
    activeSetHash: bytesToB64u(randomBytes(32)),
    submissionSetHash: bytesToB64u(randomBytes(32)),
    totalsHash: bytesToB64u(totalsJsonHash(t)),
  });

  /** An agreed county, or two of three with `odd` the role whose digest differs. */
  function county(countyId: string, n: number, odd: 0 | 1 | 2 | null = null): CountBasisCounty {
    const stateId = cfg.states.find((s) => s.counties.some((c) => c.id === countyId))!.id;
    const totals = castTotals(countyId, n);
    const d = digest(totals, n);
    const tiers = [countyId, stateId, 'federal'];
    const roles = ['county', 'state', 'federal'] as const;
    const observations = roles.map((role, i) => ({
      role,
      tier: tiers[i]!,
      status: 'ok' as const,
      digest: i === odd ? { ...d, activeSetHash: bytesToB64u(randomBytes(32)) } : d,
      asOf: at(10),
      detail: null,
    })) as CountBasisCounty['observations'];
    return {
      countyId,
      observations,
      outcome: odd === null ? 'agreed' : 'two_of_three',
      oddTier: odd === null ? null : tiers[odd]!,
      reason: null,
      agreed: d,
      totals,
    };
  }

  function basisOf(counties: CountBasisCounty[], record5 = records[4]!.record): CountBasis {
    return {
      format: COUNT_BASIS_FORMAT,
      electionId: ELECTION,
      manifestHash: manifestHash(manifest),
      tallyingRecordHash: electionRecordHash(record5),
      at: record5.at,
      counties,
    };
  }

  interface World {
    detail?: unknown;
    signedBasis: unknown;
    /** tierId -> basis status ('accepted' with a hash, 'refused', 'none', or 'down') */
    tiers?: Record<
      string,
      { status: 'accepted'; hash?: string } | { status: 'refused' } | { status: 'none' } | 'down'
    >;
  }

  function fetchStub(w: World): typeof fetch {
    const signed = w.signedBasis as { basis: CountBasis } | null;
    const hash = signed === null ? null : countBasisHash(signed.basis);
    const json = (body: unknown, status = 200): Response =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    return (async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.origin === FEDERAL) {
        if (url.pathname === `/elections/${ELECTION}`) {
          return json(
            w.detail ?? {
              electionId: ELECTION,
              title: cfg.ballotTemplate.title,
              includeOptional: [],
              state: 'TALLYING',
              createdAt: at(0),
              updatedAt: at(4),
              trustees: keys.map((k) => ({ trusteeId: k.trusteeId, key: k, uploadedAt: at(1) })),
              manifest: signManifest(manifest, federal),
              manifestHash: manifestHash(manifest),
              records,
            },
          );
        }
        if (url.pathname === `/elections/${ELECTION}/count`) {
          return json({
            format: COUNT_VIEW_FORMAT,
            electionId: ELECTION,
            state: 'TALLYING',
            basis: signed,
            basisHash: hash,
            basisBoardSeq: signed === null ? null : 12,
            trustees: keys.map((k) => ({
              trusteeId: k.trusteeId,
              shares: null,
              uploadedAt: null,
              boardSeq: null,
            })),
            refusals: [],
          });
        }
        return json({ error: 'not_found' }, 404);
      }
      const tier = listTiers(cfg).find((t) => url.port === String(t.devPort));
      if (tier === undefined || url.pathname !== '/results')
        return json({ error: 'not_found' }, 404);
      const spec = w.tiers?.[tier.id] ?? { status: 'accepted' };
      if (spec === 'down') throw new TypeError('fetch failed');
      const basis =
        spec.status === 'accepted'
          ? {
              status: 'accepted',
              basisHash: spec.hash ?? hash,
              reason: null,
              detail: null,
              checks: [],
            }
          : spec.status === 'refused'
            ? {
                status: 'refused',
                basisHash: hash,
                reason: 'basis_misstates_self',
                detail: null,
                checks: [],
              }
            : { status: 'none', basisHash: null, reason: null, detail: null, checks: [] };
      return json({
        format: RESULTS_FORMAT,
        tier: tier.id,
        kind: tier.kind,
        electionId: ELECTION,
        state: 'TALLYING',
        basis,
        shares: [],
        results: [],
      });
    }) as typeof fetch;
  }

  async function decrypt(trusteeId: string, w: World, out?: string): Promise<Run> {
    const o: string[] = [];
    const e: string[] = [];
    const code = await runDecrypt(
      [
        '--share',
        join(shareDir, `${trusteeId}.share.json`),
        '--federal',
        FEDERAL,
        '--config',
        configPath,
        ...(out !== undefined ? ['--out', out] : []),
      ],
      (l) => o.push(l),
      (l) => e.push(l),
      { fetch: fetchStub(w), now: () => new Date(at(20)) },
    );
    const run = { code, out: o, err: e };
    runs.push(run);
    return run;
  }

  const expectRefused = (r: Run, reason: string): void => {
    assert.equal(r.code, 2, [...r.out, ...r.err].join('\n'));
    assert.ok(
      r.err.some((l) => l.startsWith(`trustee:decrypt: FAILED (${reason}): `)),
      r.err.join('\n'),
    );
  };

  // ---- tests ----

  it('writes every share of the basis, verifiable; 0644; never overwrites', async () => {
    const basis = basisOf([county('pine', 2), county('cedar', 1), county('harbor', 0)]);
    const signed = signCountBasis(basis, federal);
    const outDir = join(tmp, 'out-ok');
    await mkdir(outDir);
    const r = await decrypt('aurora', { signedBasis: signed }, outDir);
    assert.equal(r.code, 0, r.err.join('\n'));
    const path = join(outDir, `aurora${SHARES_FILE_SUFFIX}`);
    assert.equal(
      r.out[0],
      `OK: ${r.out[0]!.split(' ')[1]} decryption shares for 2 counties written to ${path}.`,
    );
    assert.equal(
      r.out[1],
      `  count basis ${countBasisHash(basis)}: 3 agreed, 0 two of three, 0 withheld.`,
    );
    const file = await readTrusteeSharesFile(path);
    assert.equal(file.basisHash, countBasisHash(basis));
    assert.equal(file.trusteeId, 'aurora');
    assert.deepEqual(
      verifyTrusteeShares({
        electionId: ELECTION,
        manifest,
        basis,
        trusteeId: 'aurora',
        shares: file.shares,
      }),
      { ok: true, shares: file.shares.length },
    );
    if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o644);
    // No share value in any output line.
    const printed = [...r.out, ...r.err].join('\n');
    for (const s of file.shares) assert.ok(!printed.includes(s.share));
    const again = await decrypt('aurora', { signedBasis: signed }, outDir);
    assert.equal(again.code, 1);
    assert.match(again.err.join('\n'), /refusing to overwrite/);
  });

  it('refuses a substituted key, a tampered basis, another record 5 and a missing record 5', async () => {
    const basis = basisOf([county('pine', 1), county('cedar', 0), county('harbor', 0)]);
    const signed = signCountBasis(basis, federal);
    // A federal admin uploaded another key in aurora's name (a consistent, validly signed manifest).
    const rogue = buildManifest(cfg, {
      electionId: ELECTION,
      opensAt: at(0),
      closesAt: at(600),
      trustees: keys.map((k) =>
        k.trusteeId === 'aurora' ? generateTrusteeKey(ELECTION, 'aurora').json : k,
      ),
    });
    const detail = {
      electionId: ELECTION,
      title: cfg.ballotTemplate.title,
      includeOptional: [],
      state: 'TALLYING',
      createdAt: at(0),
      updatedAt: at(4),
      trustees: keys.map((k) => ({ trusteeId: k.trusteeId, key: k, uploadedAt: at(1) })),
      manifest: signManifest(rogue, federal),
      manifestHash: manifestHash(rogue),
      records,
    };
    expectRefused(await decrypt('aurora', { signedBasis: signed, detail }), 'key_substituted');

    const tampered = structuredClone(signed);
    tampered.basis.counties[0]!.observations[0].asOf = at(11);
    expectRefused(await decrypt('aurora', { signedBasis: tampered }), 'bad_signature');

    const otherFive = buildElectionRecord({
      electionId: ELECTION,
      prev: records[3]!.record,
      at: at(99),
      manifestHash: manifestHash(manifest),
    });
    expectRefused(
      await decrypt('aurora', {
        signedBasis: signCountBasis(basisOf(basis.counties, otherFive), federal),
      }),
      'record_mismatch',
    );

    const four = {
      electionId: ELECTION,
      title: cfg.ballotTemplate.title,
      includeOptional: [],
      state: 'CLOSED',
      createdAt: at(0),
      updatedAt: at(3),
      trustees: keys.map((k) => ({ trusteeId: k.trusteeId, key: k, uploadedAt: at(1) })),
      manifest: signManifest(manifest, federal),
      manifestHash: manifestHash(manifest),
      records: records.slice(0, 4),
    };
    expectRefused(await decrypt('aurora', { signedBasis: signed, detail: four }), 'not_tallying');
  });

  it('cross-checks the tiers: equivocation, dispute, unconfirmed, and a refusing odd tier', async () => {
    const basis = basisOf([county('pine', 1, 0), county('cedar', 1), county('harbor', 0)]);
    const signed = signCountBasis(basis, federal);
    const other = bytesToB64u(randomBytes(32));
    expectRefused(
      await decrypt('pine', {
        signedBasis: signed,
        tiers: { harbor: { status: 'accepted', hash: other } },
      }),
      'basis_equivocation',
    );
    expectRefused(
      await decrypt('pine', { signedBasis: signed, tiers: { aurora: { status: 'refused' } } }),
      'basis_disputed',
    );
    const none = await decrypt('pine', {
      signedBasis: signed,
      tiers: { cedar: { status: 'none' } },
    });
    assert.equal(none.code, 1);
    assert.match(none.err.join('\n'), /run again once every tier has re-checked the basis/);
    const down = await decrypt('pine', { signedBasis: signed, tiers: { borealis: 'down' } });
    assert.equal(down.code, 1);
    // Pine is the odd tier for its only county: its refusal is a warning, and the shares are written.
    const outDir = join(tmp, 'out-odd');
    await mkdir(outDir);
    const ok = await decrypt(
      'pine',
      { signedBasis: signed, tiers: { pine: { status: 'refused' } } },
      outDir,
    );
    assert.equal(ok.code, 0, ok.err.join('\n'));
    assert.ok(
      ok.err.some((l) => l.startsWith('trustee:decrypt: warning: pine refused the count basis')),
    );
    // F2: the outvoted database and the one-ballot counts are shown before the shares are written.
    assert.ok(
      ok.err.some((l) =>
        l.startsWith(
          'trustee:decrypt: warning: pine is counted from two of three databases: 1 ballot(s) agreed, the outvoted pine held',
        ),
      ),
      ok.err.join('\n'),
    );
    assert.ok(
      ok.err.some(
        (l) =>
          l ===
          "trustee:decrypt: warning: cedar's counted totals hold only 1 ballot(s): its decrypted result shows how that one voter voted.",
      ),
      ok.err.join('\n'),
    );
    assert.equal(
      ok.out[1],
      `  count basis ${countBasisHash(basis)}: 2 agreed, 1 two of three, 0 withheld.`,
    );
  });

  it('creates a missing --out folder and leaves no temp file behind (F6)', async () => {
    const basis = basisOf([county('pine', 2), county('cedar', 1), county('harbor', 0)]);
    const outDir = join(tmp, 'out-new', 'nested');
    const r = await decrypt('borealis', { signedBasis: signCountBasis(basis, federal) }, outDir);
    assert.equal(r.code, 0, r.err.join('\n'));
    assert.deepEqual(await readdir(outDir), [`borealis${SHARES_FILE_SUFFIX}`]);
    await readTrusteeSharesFile(join(outDir, `borealis${SHARES_FILE_SUFFIX}`));
  });

  it('nothing to decrypt: exit 0 and no file', async () => {
    const basis = basisOf([county('pine', 0), county('cedar', 0), county('harbor', 0)]);
    const outDir = join(tmp, 'out-empty');
    await mkdir(outDir);
    const r = await decrypt('federal', { signedBasis: signCountBasis(basis, federal) }, outDir);
    assert.equal(r.code, 0, r.err.join('\n'));
    assert.equal(r.out[0], 'nothing to decrypt: no county has ballots in the count basis');
    await assert.rejects(stat(join(outDir, `federal${SHARES_FILE_SUFFIX}`)));
  });

  it('usage errors exit 1', async () => {
    const o: string[] = [];
    const e: string[] = [];
    assert.equal(
      await runDecrypt(
        [],
        (l) => o.push(l),
        (l) => e.push(l),
      ),
      1,
    );
    assert.equal(
      await runDecrypt(
        ['--share', 'x'],
        (l) => o.push(l),
        (l) => e.push(l),
      ),
      1,
    );
    assert.equal(
      await runDecrypt(
        ['--bogus'],
        (l) => o.push(l),
        (l) => e.push(l),
      ),
      1,
    );
    runs.push({ code: 1, out: o, err: e });
  });
});
