// @vs/crypto/election manifest (Phase 3 spec 4.6, 16.1; Phase 4a 4.2): build from config (the
// ballot template with optional options, config.trustees) + the trustee keys, sign with the federal
// key, and the full verification every follower, the browser and the trustee CLI run. Every reject
// reason is reached; S15 (rogue trustee key) is refused.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  ConfigError,
  listTiers,
  listTrustees,
  matchTemplateContests,
  type ElectionManifest,
  type JurisdictionsConfig,
  type SignedManifest,
  type TrusteePublicKeyWire,
} from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import {
  decodePoint,
  encodePoint,
  generateTrusteeKey,
  mulBase,
  randomScalar,
} from '../../src/ballot/index.js';
import {
  buildManifest,
  ELECTION_HASH_TAGS,
  manifestExpectations,
  ManifestError,
  manifestHash,
  signManifest,
  signerFromSecretKey,
  verifyManifestSignature,
  verifySignedManifest,
  type ManifestExpectations,
  type ManifestRejectReason,
} from '../../src/election/index.js';
import { bytesToB64u, canonicalize, ed25519Keygen } from '../../src/ledger/index.js';

const ELECTION = 'e2e-phase3';
const OPENS = '2026-12-01T00:00:00.000Z';
const CLOSES = '2026-12-08T00:00:00.000Z';

/** The fixture config with a fresh Ed25519 key for every tier (secrets kept here, never on disk). */
function testConfig(): { cfg: JurisdictionsConfig; secrets: Map<string, Uint8Array> } {
  const cfg = structuredClone(loadJurisdictionsConfig(TEST_CONFIG_PATH));
  const secrets = new Map<string, Uint8Array>();
  const fresh = (endpoint: { id: string; publicKey: string | null }): void => {
    const kp = ed25519Keygen();
    secrets.set(endpoint.id, kp.secretKey);
    endpoint.publicKey = bytesToB64u(kp.publicKey);
  };
  fresh(cfg.federal);
  for (const state of cfg.states) {
    fresh(state);
    for (const county of state.counties) fresh(county);
  }
  return { cfg, secrets };
}

const { cfg, secrets } = testConfig();
const federal = signerFromSecretKey(secrets.get('federal')!);
const trusteeIds = listTrustees(cfg).map((t) => t.id);
const keys = trusteeIds.map((id) => generateTrusteeKey(ELECTION, id));
const trustees: TrusteePublicKeyWire[] = keys.map((k) => k.json);
const expected: ManifestExpectations = manifestExpectations(cfg, ELECTION);

const built: ElectionManifest = buildManifest(cfg, {
  electionId: ELECTION,
  opensAt: OPENS,
  closesAt: CLOSES,
  trustees,
});
const signed: SignedManifest = signManifest(built, federal);

/** A copy of the manifest changed by `mutate`, re-signed with the real federal key. */
function resigned(mutate: (m: ElectionManifest) => void): SignedManifest {
  const m = structuredClone(built);
  mutate(m);
  return signManifest(m, federal);
}

function expectReject(value: unknown, reason: ManifestRejectReason, exp = expected): void {
  const check = verifySignedManifest(value, exp);
  assert.equal(check.ok, false, `expected ${reason}`);
  if (!check.ok) assert.equal(check.reason, reason, check.detail);
}

function expectManifestError(fn: () => unknown, code: ManifestError['code']): void {
  assert.throws(fn, (e) => {
    assert.ok(e instanceof ManifestError, String(e));
    assert.equal(e.code, code, e.message);
    return true;
  });
}

describe('manifestExpectations', () => {
  it('derives everything from config', () => {
    assert.equal(expected.electionId, ELECTION);
    assert.equal(expected.federalPublicKey, cfg.federal.publicKey);
    assert.equal(expected.title, cfg.ballotTemplate.title);
    assert.deepEqual(expected.trusteeIds, trusteeIds);
    // The fixture's trustees are its six tier ids (in listTiers order).
    assert.deepEqual(
      trusteeIds,
      listTiers(cfg).map((t) => t.id),
    );
    assert.deepEqual(
      expected.tierPublicKeys,
      listTiers(cfg).map((t) => ({ tierId: t.id, publicKey: t.publicKey })),
    );
    assert.deepEqual(expected.template, cfg.ballotTemplate.contests);
    assert.notEqual(expected.template, cfg.ballotTemplate.contests); // a copy
    for (const s of expected.ballotStyles) {
      assert.equal(s.styleId, s.countyId);
      assert.equal(s.contestIds.length, 3); // federal, state, county
    }
  });

  it('throws ConfigError without a federal key or a tier key', () => {
    const noFederal = structuredClone(cfg);
    noFederal.federal.publicKey = null;
    assert.throws(() => manifestExpectations(noFederal, ELECTION), ConfigError);
    const noCounty = structuredClone(cfg);
    noCounty.states[0]!.counties[0]!.publicKey = null;
    assert.throws(
      () => manifestExpectations(noCounty, ELECTION),
      (e) => e instanceof ConfigError && /config has no public key for tier/.test(e.message),
    );
  });
});

describe('buildManifest', () => {
  it('builds a manifest that verifies against the pinned federal key', () => {
    const check = verifySignedManifest(signed, expected);
    assert.equal(check.ok, true, check.ok ? '' : `${check.reason}: ${check.detail}`);
    if (check.ok) {
      assert.equal(check.manifestHash, manifestHash(built));
      assert.deepEqual(check.manifest, built);
    }
    assert.deepEqual(
      built.trustees.map((t) => t.trusteeId),
      trusteeIds,
    );
    assert.equal(built.title, cfg.ballotTemplate.title);
    assert.equal(built.opensAt, OPENS);
    // No optional option without includeOptional; no `optional` field anywhere.
    assert.deepEqual(
      built.contests[0]!.options.map((o) => o.optionId),
      ['rivers', 'summit', 'meadow', 'skip'],
    );
    assert.equal(JSON.stringify(built).includes('optional'), false);
  });

  it('includeOptional keeps exactly the named optional options, and verifies', () => {
    const withVale = buildManifest(cfg, {
      electionId: ELECTION,
      opensAt: OPENS,
      closesAt: CLOSES,
      trustees,
      includeOptional: [{ contestId: 'president', optionId: 'vale' }],
    });
    assert.deepEqual(
      withVale.contests[0]!.options.map((o) => o.optionId),
      ['rivers', 'summit', 'meadow', 'skip', 'vale'],
    );
    const check = verifySignedManifest(signManifest(withVale, federal), expected);
    assert.equal(check.ok, true, check.ok ? '' : `${check.reason}: ${check.detail}`);
    assert.deepEqual(matchTemplateContests(expected.template, withVale.contests), {
      ok: true,
      includeOptional: [{ contestId: 'president', optionId: 'vale' }],
    });
    const empty = buildManifest(cfg, {
      electionId: ELECTION,
      opensAt: OPENS,
      closesAt: CLOSES,
      trustees,
      includeOptional: [],
    });
    assert.equal(canonicalize(empty), canonicalize(built));
  });

  it('unknown_optional_option for a ref the template cannot include', () => {
    const run = (ref: { contestId: string; optionId: string }[]) => () =>
      buildManifest(cfg, {
        electionId: ELECTION,
        opensAt: OPENS,
        closesAt: CLOSES,
        trustees,
        includeOptional: ref,
      });
    expectManifestError(
      run([{ contestId: 'president', optionId: 'zed' }]),
      'unknown_optional_option',
    );
    expectManifestError(run([{ contestId: 'mayor', optionId: 'vale' }]), 'unknown_optional_option');
    expectManifestError(
      run([{ contestId: 'president', optionId: 'rivers' }]),
      'unknown_optional_option',
    );
    expectManifestError(
      run([
        { contestId: 'president', optionId: 'vale' },
        { contestId: 'president', optionId: 'vale' },
      ]),
      'unknown_optional_option',
    );
  });

  it('trustees come from config.trustees, not the tiers', () => {
    const four = structuredClone(cfg);
    four.trustees = [
      { id: 'federal', name: 'Federal election office' },
      { id: 'team-a-observer', name: 'Team A observer' },
      { id: 'team-b-observer', name: 'Team B observer' },
      { id: 'auditor', name: 'Independent auditor' },
    ];
    const fourKeys = four.trustees.map((t) => generateTrusteeKey(ELECTION, t.id).json);
    const m = buildManifest(four, {
      electionId: ELECTION,
      opensAt: OPENS,
      closesAt: CLOSES,
      trustees: [...fourKeys].reverse(),
    });
    assert.deepEqual(
      m.trustees.map((t) => t.trusteeId),
      ['federal', 'team-a-observer', 'team-b-observer', 'auditor'],
    );
    const exp4 = manifestExpectations(four, ELECTION);
    assert.equal(verifySignedManifest(signManifest(m, federal), exp4).ok, true);
    // The tier trustees are refused under the four-trustee config, and vice versa.
    expectManifestError(
      () =>
        buildManifest(four, { electionId: ELECTION, opensAt: OPENS, closesAt: CLOSES, trustees }),
      'trustees_mismatch',
    );
    expectReject(signed, 'trustees_mismatch', exp4);
  });

  it('lists trustees in config order whatever the input order', () => {
    const reordered = buildManifest(cfg, {
      electionId: ELECTION,
      opensAt: OPENS,
      closesAt: CLOSES,
      trustees: [...trustees].reverse(),
    });
    assert.equal(canonicalize(reordered), canonicalize(built));
  });

  it('config_incomplete when a tier key is missing', () => {
    const noKey = structuredClone(cfg);
    noKey.states[1]!.publicKey = null;
    expectManifestError(
      () =>
        buildManifest(noKey, { electionId: ELECTION, opensAt: OPENS, closesAt: CLOSES, trustees }),
      'config_incomplete',
    );
  });

  it('trustees_mismatch for a missing, unexpected or duplicate trustee', () => {
    const run = (list: TrusteePublicKeyWire[]) => () =>
      buildManifest(cfg, {
        electionId: ELECTION,
        opensAt: OPENS,
        closesAt: CLOSES,
        trustees: list,
      });
    expectManifestError(run(trustees.slice(1)), 'trustees_mismatch');
    expectManifestError(
      run([...trustees, generateTrusteeKey(ELECTION, 'atlantis').json]),
      'trustees_mismatch',
    );
    expectManifestError(run([...trustees, trustees[0]!]), 'trustees_mismatch');
    assert.throws(run(trustees.slice(1)), /missing: federal/);
  });

  it('invalid_trustee_key for a broken PoK or a key proven for another election (S15)', () => {
    const broken = trustees.map((t, i) =>
      i === 2 ? { ...t, pok: { a: t.pok.a, z: trustees[3]!.pok.z } } : t,
    );
    expectManifestError(
      () =>
        buildManifest(cfg, {
          electionId: ELECTION,
          opensAt: OPENS,
          closesAt: CLOSES,
          trustees: broken,
        }),
      'invalid_trustee_key',
    );
    const otherElection = trustees.map((t, i) =>
      i === 0 ? generateTrusteeKey('other-election', t.trusteeId).json : t,
    );
    expectManifestError(
      () =>
        buildManifest(cfg, {
          electionId: ELECTION,
          opensAt: OPENS,
          closesAt: CLOSES,
          trustees: otherElection,
        }),
      'invalid_trustee_key',
    );
  });

  it('invalid_manifest when opensAt >= closesAt', () => {
    expectManifestError(
      () =>
        buildManifest(cfg, { electionId: ELECTION, opensAt: CLOSES, closesAt: OPENS, trustees }),
      'invalid_manifest',
    );
  });
});

describe('verifySignedManifest reject reasons', () => {
  it('malformed', () => {
    expectReject({ manifest: built }, 'malformed');
    expectReject({ ...signed, extra: 1 }, 'malformed');
    expectReject({ ...signed, manifest: { ...built, closesAt: built.opensAt } }, 'malformed');
  });

  it('bad_signature: signed by another key, or changed after signing', () => {
    const other = signerFromSecretKey(secrets.get('aurora')!);
    expectReject(signManifest(built, other), 'bad_signature');
    expectReject(
      { ...signed, manifest: { ...built, opensAt: '2026-12-01T00:00:00.001Z' } },
      'bad_signature',
    );
    const tampered = structuredClone(signed);
    tampered.manifest.contests[0]!.options[0]!.label += '!';
    expectReject(tampered, 'bad_signature');
  });

  it('bad_signature for a bad pinned key string', () => {
    expectReject(signed, 'bad_signature', { ...expected, federalPublicKey: 'not-a-key' });
    expectReject(signed, 'bad_signature', {
      ...expected,
      federalPublicKey: cfg.states[0]!.publicKey!,
    });
  });

  it('wrong_election', () => {
    expectReject(signed, 'wrong_election', manifestExpectations(cfg, 'another-election'));
  });

  it('title, contests, ballot styles and tier keys must equal config (re-signed by federal)', () => {
    expectReject(
      resigned((m) => {
        m.title = `${m.title} (revised)`;
      }),
      'title_mismatch',
    );
    expectReject(
      resigned((m) => {
        m.contests[0]!.options[0]!.label = 'Someone Else';
      }),
      'contests_mismatch',
    );
    expectReject(
      resigned((m) => {
        m.contests[0]!.options.push({ optionId: 'mallory', label: 'Mallory' });
      }),
      'contests_mismatch',
    );
    expectReject(
      resigned((m) => {
        m.contests[0]!.options = m.contests[0]!.options.filter((o) => o.optionId !== 'summit');
      }),
      'contests_mismatch',
    );
    expectReject(
      resigned((m) => {
        m.contests[0]!.options.reverse();
      }),
      'contests_mismatch',
    );
    expectReject(
      resigned((m) => {
        m.ballotStyles[0]!.contestIds.reverse();
      }),
      'ballot_styles_mismatch',
    );
    expectReject(
      resigned((m) => {
        m.tierPublicKeys[1]!.publicKey = m.tierPublicKeys[2]!.publicKey;
      }),
      'tier_keys_mismatch',
    );
  });

  it('trustees_mismatch for a missing, extra or reordered trustee', () => {
    expectReject(
      resigned((m) => {
        m.trustees.pop();
      }),
      'trustees_mismatch',
    );
    expectReject(
      resigned((m) => {
        m.trustees.push(generateTrusteeKey(ELECTION, 'atlantis').json);
      }),
      'trustees_mismatch',
    );
    expectReject(
      resigned((m) => {
        m.trustees.reverse();
      }),
      'trustees_mismatch',
    );
  });

  it('invalid_trustee_key: a broken PoK re-signed by federal (S15)', () => {
    expectReject(
      resigned((m) => {
        const t = m.trustees[1]!;
        t.pok = { a: t.pok.a, z: m.trustees[2]!.pok.z };
      }),
      'invalid_trustee_key',
    );
  });

  it("invalid_trustee_key: a rogue last key K' - sum(others) without a valid PoK (S15)", () => {
    // The attacker knows x for K' = xG and wants K' to be the joint key.
    const rogueJoint = mulBase(randomScalar());
    let others = decodePoint(trustees[0]!.publicKey);
    for (const t of trustees.slice(1, -1)) others = others.add(decodePoint(t.publicKey));
    const rogueKey = encodePoint(rogueJoint.subtract(others));
    expectReject(
      resigned((m) => {
        const last = m.trustees[m.trustees.length - 1]!;
        last.publicKey = rogueKey; // keeps the old (now invalid) proof: no PoK for this key
        m.jointKey = encodePoint(rogueJoint);
      }),
      'invalid_trustee_key',
    );
  });

  it('joint_key_mismatch', () => {
    expectReject(
      resigned((m) => {
        m.jointKey = encodePoint(mulBase(randomScalar()));
      }),
      'joint_key_mismatch',
    );
  });

  it('never throws on junk input', () => {
    const junk: unknown[] = [
      null,
      undefined,
      [],
      {},
      'manifest',
      42,
      true,
      { manifest: null, signature: null },
      { manifest: [], signature: 'A'.repeat(86) },
      { manifest: { ...built, trustees: [{ trusteeId: 1 }] }, signature: signed.signature },
      { manifest: { a: { b: { c: [1, 2, { d: null }] } } }, signature: {} },
    ];
    for (const value of junk) {
      const check = verifySignedManifest(value, expected);
      assert.equal(check.ok, false);
      if (!check.ok) assert.equal(check.reason, 'malformed');
    }
    // Junk expectations: still a refusal, never a throw.
    const check = verifySignedManifest(signed, { ...expected, federalPublicKey: 42 as never });
    assert.equal(check.ok, false);
  });
});

describe('verifyManifestSignature (signature only, no config checks)', () => {
  it('accepts a federal-signed manifest even if it does not match config', () => {
    const offConfig = resigned((m) => {
      m.title = `${m.title} (revised)`;
    });
    const check = verifyManifestSignature(offConfig, expected.federalPublicKey);
    assert.equal(check.ok, true);
    if (check.ok) assert.equal(check.manifestHash, manifestHash(offConfig.manifest));
  });

  it('refuses another key, a change after signing, and junk, without throwing', () => {
    const other = signerFromSecretKey(secrets.get('aurora')!);
    const reasonOf = (value: unknown, key = expected.federalPublicKey): string => {
      const check = verifyManifestSignature(value, key);
      return check.ok ? 'ok' : check.reason;
    };
    assert.equal(reasonOf(signManifest(built, other)), 'bad_signature');
    assert.equal(
      reasonOf({ ...signed, manifest: { ...built, closesAt: '2026-12-09T00:00:00.000Z' } }),
      'bad_signature',
    );
    assert.equal(reasonOf(signed, 'not-a-key'), 'bad_signature');
    assert.equal(reasonOf(signed, 42 as never), 'bad_signature');
    assert.equal(reasonOf({ manifest: built }), 'malformed');
    assert.equal(reasonOf(null), 'malformed');
  });
});

describe('manifestHash', () => {
  it("equals SHA-256(lp('vs/manifest-hash/v1') || JCS(manifest)) computed with node:crypto", () => {
    const tag = Buffer.from(ELECTION_HASH_TAGS.manifest, 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(tag.length);
    const independent = createHash('sha256')
      .update(Buffer.concat([len, tag, Buffer.from(canonicalize(built), 'utf8')]))
      .digest('base64url');
    assert.equal(manifestHash(built), independent);
    assert.equal(manifestHash(built).length, 43);
  });
});

// Phase 5a: version 2 manifests carry the year, the election's own name and team names.
describe('version 2 manifests (Phase 5a)', () => {
  const VALE = { contestId: 'president', optionId: 'vale' };
  const v2 = (over: Partial<Parameters<typeof buildManifest>[1]> = {}): ElectionManifest =>
    buildManifest(cfg, {
      electionId: ELECTION,
      opensAt: OPENS,
      closesAt: CLOSES,
      trustees,
      year: 2027,
      ...over,
    });

  it('builds with the year, the title and renamed teams, and verifies', () => {
    const m = v2({
      title: '2027 Presidential Election',
      includeOptional: [VALE],
      optionLabels: [
        { contestId: 'president', optionId: 'rivers', label: 'Red Team' },
        { contestId: 'president', optionId: 'vale', label: 'Green Team' },
      ],
    });
    assert.equal(m.version, 2);
    if (m.version !== 2) return;
    assert.equal(m.year, 2027);
    assert.equal(m.title, '2027 Presidential Election');
    assert.deepEqual(
      m.contests[0]!.options.map((o) => o.label),
      ['Red Team', 'Blair Summit', 'Casey Meadow', 'Skip this contest', 'Green Team'],
    );
    assert.equal(m.contests[1]!.options[0]!.label, 'Dana Frost'); // other contests: template
    const check = verifySignedManifest(signManifest(m, federal), expected);
    assert.equal(check.ok, true, check.ok ? '' : `${check.reason}: ${check.detail}`);
  });

  it('defaults: the template title and labels', () => {
    const m = v2();
    assert.equal(m.version, 2);
    assert.equal(m.title, cfg.ballotTemplate.title);
    assert.deepEqual(m.contests, built.contests);
    assert.equal(verifySignedManifest(signManifest(m, federal), expected).ok, true);
  });

  it('invalid_labels: an option not on the ballot, a duplicate name', () => {
    expectManifestError(
      () => v2({ optionLabels: [{ contestId: 'president', optionId: 'vale', label: 'Green' }] }),
      'invalid_labels',
    );
    expectManifestError(
      () =>
        v2({
          optionLabels: [{ contestId: 'president', optionId: 'rivers', label: 'blair summit' }],
        }),
      'invalid_labels',
    );
    // includeOptional problems keep their own code.
    expectManifestError(
      () => v2({ includeOptional: [{ contestId: 'president', optionId: 'rivers' }] }),
      'unknown_optional_option',
    );
  });

  it('invalid_manifest: out-of-bounds text, or a title or labels without a year', () => {
    expectManifestError(() => v2({ title: 'x'.repeat(81) }), 'invalid_manifest');
    expectManifestError(
      () =>
        v2({ optionLabels: [{ contestId: 'president', optionId: 'rivers', label: 'Red\u202e' }] }),
      'invalid_manifest',
    );
    expectManifestError(
      () =>
        buildManifest(cfg, {
          electionId: ELECTION,
          opensAt: OPENS,
          closesAt: CLOSES,
          trustees,
          title: 'No year',
        }),
      'invalid_manifest',
    );
    expectManifestError(
      () =>
        buildManifest(cfg, {
          electionId: ELECTION,
          opensAt: OPENS,
          closesAt: CLOSES,
          trustees,
          optionLabels: [],
        }),
      'invalid_manifest',
    );
  });

  it('verification: renamed teams and a free title pass; the structure is pinned', () => {
    const base = v2();
    const resignedV2 = (mutate: (m: ElectionManifest) => void): SignedManifest => {
      const m = structuredClone(base);
      mutate(m);
      return signManifest(m, federal);
    };
    const ok = verifySignedManifest(
      resignedV2((m) => {
        m.title = 'Any name at all';
        m.contests[0]!.options[0]!.label = 'Someone Else';
      }),
      expected,
    );
    assert.equal(ok.ok, true, ok.ok ? '' : `${ok.reason}: ${ok.detail}`);
    expectReject(
      resignedV2((m) => {
        m.contests[0]!.options.push({ optionId: 'mallory', label: 'Mallory' });
      }),
      'contests_mismatch',
    );
    expectReject(
      resignedV2((m) => {
        m.contests[0]!.options = m.contests[0]!.options.filter((o) => o.optionId !== 'summit');
      }),
      'contests_mismatch',
    );
    expectReject(
      resignedV2((m) => {
        m.contests[0]!.options.reverse();
      }),
      'contests_mismatch',
    );
    // Labels out of bounds or repeated fail parsing.
    expectReject(
      resignedV2((m) => {
        m.contests[0]!.options[1]!.label = m.contests[0]!.options[0]!.label.toUpperCase();
      }),
      'malformed',
    );
    expectReject(
      resignedV2((m) => {
        m.contests[0]!.options[0]!.label = 'x'.repeat(41);
      }),
      'malformed',
    );
  });

  it('a version 1 manifest with a renamed label or title is still refused', () => {
    expectReject(
      resigned((m) => {
        m.contests[0]!.options[0]!.label = 'Red Team';
      }),
      'contests_mismatch',
    );
    expectReject(
      resigned((m) => {
        m.title = '2027 Presidential Election';
      }),
      'title_mismatch',
    );
  });
});
