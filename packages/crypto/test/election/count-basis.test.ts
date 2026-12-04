// @vs/crypto/election count basis (Phase 5b spec 5.4, 10.1): federal's signed two-of-three count
// basis (hash, signature, tag separation), every checkCountBasis refusal in order with a minimal
// change, the share targets, the all-or-nothing check of one trustee's shares (a false share is
// refused naming its target: THREAT_MODEL S16), a county's decryption from real encrypted ballots,
// and the check of one tier's signed result entry.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  ballotStyleSpecFromManifest,
  type CountBasis,
  type CountBasisCounty,
  type CountTotals,
  type DecryptionShareWire,
  type ElectionRecord,
  type JurisdictionsConfig,
  type ResultBody,
  type SignedCountBasis,
  type SnapshotDigest,
  type TierObservation,
} from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import {
  addCiphertexts,
  BASE_POINT,
  ciphertextFromJson,
  ciphertextToBytes,
  computeDecryptionShare,
  decodePoint,
  encodePoint,
  encryptBallot,
  generateTrusteeKey,
  TallyError,
  ZERO_CIPHERTEXT,
  type Ciphertext,
} from '../../src/ballot/index.js';
import {
  basisShareTargets,
  buildElectionRecord,
  buildManifest,
  checkCountBasis,
  COUNT_BASIS_HASH_TAG,
  countBasisHash,
  decryptCountyResult,
  electionRecordHash,
  manifestHash,
  signCountBasis,
  signerFromSecretKey,
  verifyCountBasisSignature,
  verifyManifestSignature,
  verifyElectionRecordSignature,
  verifyDemoYearRecord,
  verifyResultEntry,
  verifyTrusteeShares,
  type CountBasisRejectReason,
} from '../../src/election/index.js';
import {
  bytesToB64u,
  canonicalizeToBytes,
  computeEntryHash,
  ed25519Keygen,
  lpUtf8,
  sha256,
  SIG_TAGS,
  signEntryHash,
  signTagged,
  totalsJsonHash,
  totalsToJson,
  utf8Encode,
  verifyTagged,
  type TotalsRow,
} from '../../src/ledger/index.js';

const ELECTION = 'count-basis-test';
const OPENS = '2026-12-01T00:00:00.000Z';
const CLOSES = '2026-12-08T00:00:00.000Z';
const at = (i: number): string => new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString();
const h = (label: string): string => bytesToB64u(sha256(utf8Encode(label)));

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
const FEDERAL_KEY = cfg.federal.publicKey as string;
const federal = signerFromSecretKey(secrets.get('federal')!);
const rogue = signerFromSecretKey(ed25519Keygen().secretKey);
const trusteeKeys = cfg.trustees.map((t) => generateTrusteeKey(ELECTION, t.id));
const manifest = buildManifest(cfg, {
  electionId: ELECTION,
  opensAt: OPENS,
  closesAt: CLOSES,
  trustees: trusteeKeys.map((k) => k.json),
});
const MANIFEST_HASH = manifestHash(manifest);
const jointKey = decodePoint(manifest.jointKey);

// Records 1..5 (DRAFT..TALLYING), as federal signs them.
const records: ElectionRecord[] = [];
for (let i = 0; i < 5; i++) {
  records.push(
    buildElectionRecord({
      electionId: ELECTION,
      prev: records[i - 1] ?? null,
      at: at(i),
      manifestHash: i >= 2 ? MANIFEST_HASH : null,
    }),
  );
}
const record5 = records[4]!;
const tallyingRecord = { record: record5, recordHash: electionRecordHash(record5) };
const record4 = records[3]!;

// ---- encrypted ballots and their sealed totals ----

interface CountyBallots {
  totals: CountTotals;
  expected: Map<string, number>; // `${contestId}/${optionId}` -> count
  ballotCount: number;
}

/** `n` ballots for `countyId`; ballot i picks option (i + contest index) mod options of each contest. */
function castBallots(countyId: string, n: number): CountyBallots {
  const style = ballotStyleSpecFromManifest(manifest, countyId);
  const sums = new Map<string, Ciphertext>();
  const expected = new Map<string, number>();
  for (const contest of style.contests) {
    for (const optionId of contest.options) expected.set(`${contest.contestId}/${optionId}`, 0);
  }
  for (let i = 0; i < n; i++) {
    const choices: Record<string, string[]> = {};
    style.contests.forEach((contest, ci) => {
      const pick = contest.options[(i + ci) % contest.options.length]!;
      choices[contest.contestId] = [pick];
      const key = `${contest.contestId}/${pick}`;
      expected.set(key, (expected.get(key) ?? 0) + 1);
    });
    const alias = bytesToB64u(sha256(utf8Encode(`${countyId}-${i}`)).slice(0, 16));
    const { ballot } = encryptBallot({ electionId: ELECTION, jointKey, alias, style, choices });
    for (const contest of ballot.contests) {
      for (const sel of contest.selections) {
        const key = `${contest.contestId}/${sel.optionId}`;
        sums.set(key, addCiphertexts(sums.get(key) ?? ZERO_CIPHERTEXT, ciphertextFromJson(sel)));
      }
    }
  }
  const rows: TotalsRow[] = [];
  for (const [key, ct] of sums) {
    const [contestId, optionId] = key.split('/') as [string, string];
    const bytes = ciphertextToBytes(ct);
    rows.push({ contestId, optionId, alpha: bytes.alpha, beta: bytes.beta, ballotCount: n });
  }
  return { totals: totalsToJson(ELECTION, countyId, rows), expected, ballotCount: n };
}

const pine = castBallots('pine', 5);
const cedar = castBallots('cedar', 3);
const harbor = castBallots('harbor', 0);

function digestOf(b: { totals: CountTotals; ballotCount: number }, salt = ''): SnapshotDigest {
  return {
    ballotCount: b.ballotCount,
    submissionCount: b.ballotCount,
    activeSetHash: h(`active-${b.totals.countyId}-${salt}`),
    submissionSetHash: h(`submissions-${b.totals.countyId}-${salt}`),
    totalsHash: bytesToB64u(totalsJsonHash(b.totals)),
  };
}

const ROLES = ['county', 'state', 'federal'] as const;
const stateOf = (countyId: string): string =>
  cfg.states.find((s) => s.counties.some((c) => c.id === countyId))!.id;

function observation(
  role: (typeof ROLES)[number],
  tier: string,
  digest: SnapshotDigest | 'unreachable' | 'not_closed',
): TierObservation {
  if (digest === 'unreachable') {
    return { role, tier, status: 'unreachable', digest: null, asOf: null, detail: 'timeout' };
  }
  if (digest === 'not_closed') {
    return { role, tier, status: 'not_closed', digest: null, asOf: null, detail: 'state:OPEN' };
  }
  return { role, tier, status: 'ok', digest, asOf: at(10), detail: null };
}

function observations(
  countyId: string,
  digests: [
    SnapshotDigest | 'unreachable' | 'not_closed',
    SnapshotDigest | 'unreachable' | 'not_closed',
    SnapshotDigest | 'unreachable' | 'not_closed',
  ],
): CountBasisCounty['observations'] {
  const tiers = [countyId, stateOf(countyId), cfg.federal.id];
  return [
    observation('county', tiers[0]!, digests[0]),
    observation('state', tiers[1]!, digests[1]),
    observation('federal', tiers[2]!, digests[2]),
  ];
}

const pineDigest = digestOf(pine);
const cedarDigest = digestOf(cedar);
const cedarStuffed = { ...digestOf(cedar, 'stuffed'), ballotCount: 9, submissionCount: 9 };
const harborDigest = digestOf(harbor);

/** pine agreed (5 ballots), cedar two of three (its county odd; 3 ballots), harbor agreed (empty). */
function baseBasis(): CountBasis {
  return {
    format: 'vs-count-basis/v1',
    electionId: ELECTION,
    manifestHash: MANIFEST_HASH,
    tallyingRecordHash: tallyingRecord.recordHash,
    at: record5.at,
    counties: [
      {
        countyId: 'pine',
        observations: observations('pine', [pineDigest, pineDigest, pineDigest]),
        outcome: 'agreed',
        oddTier: null,
        reason: null,
        agreed: pineDigest,
        totals: structuredClone(pine.totals),
      },
      {
        countyId: 'cedar',
        observations: observations('cedar', [cedarStuffed, cedarDigest, cedarDigest]),
        outcome: 'two_of_three',
        oddTier: 'cedar',
        reason: null,
        agreed: cedarDigest,
        totals: structuredClone(cedar.totals),
      },
      {
        countyId: 'harbor',
        observations: observations('harbor', [harborDigest, harborDigest, harborDigest]),
        outcome: 'agreed',
        oddTier: null,
        reason: null,
        agreed: harborDigest,
        totals: structuredClone(harbor.totals),
      },
    ],
  };
}

const checkInput = {
  cfg,
  federalPublicKey: FEDERAL_KEY,
  electionId: ELECTION,
  manifest,
  manifestHash: MANIFEST_HASH,
  tallyingRecord,
};

function variant(mutate: (b: CountBasis) => void): SignedCountBasis {
  const b = baseBasis();
  mutate(b);
  return signCountBasis(b, federal);
}

function expectRefused(
  signed: unknown,
  reason: CountBasisRejectReason,
  countyId: string | null = null,
  input: Partial<typeof checkInput> = {},
): void {
  const check = checkCountBasis(signed, { ...checkInput, ...input });
  assert.equal(check.ok, false, `expected ${reason}`);
  if (!check.ok) {
    assert.equal(check.reason, reason, check.detail);
    assert.equal(check.countyId, countyId, check.detail);
  }
}

function county(b: CountBasis, id: string): CountBasisCounty {
  return b.counties.find((c) => c.countyId === id)!;
}

// ---- hash, signature, tags ----

describe('count basis hash and signature', () => {
  it('countBasisHash is SHA-256 over the tag and the JCS bytes', () => {
    const basis = baseBasis();
    const expected = createHash('sha256')
      .update(lpUtf8(COUNT_BASIS_HASH_TAG))
      .update(canonicalizeToBytes(basis))
      .digest('base64url');
    assert.equal(COUNT_BASIS_HASH_TAG, 'vs/count-basis/v1');
    assert.equal(countBasisHash(basis), expected);
    assert.equal(countBasisHash(basis).length, 43);
    const other = baseBasis();
    other.at = at(30);
    assert.notEqual(countBasisHash(other), expected);
  });

  it('signs and verifies under the pinned federal key', () => {
    const signed = signCountBasis(baseBasis(), federal);
    const check = verifyCountBasisSignature(signed, FEDERAL_KEY);
    assert.ok(check.ok);
    if (check.ok) assert.equal(check.basisHash, countBasisHash(signed.basis));
    const forged = signCountBasis(baseBasis(), rogue);
    const bad = verifyCountBasisSignature(forged, FEDERAL_KEY);
    assert.equal(bad.ok ? 'ok' : bad.reason, 'bad_signature');
    const malformed = verifyCountBasisSignature({ basis: {}, signature: 'x' }, FEDERAL_KEY);
    assert.equal(malformed.ok ? 'ok' : malformed.reason, 'malformed');
    assert.equal(verifyCountBasisSignature(null, FEDERAL_KEY).ok, false);
    assert.equal(verifyCountBasisSignature(signed, 'not-a-key').ok, false);
  });

  it('tag separation: a basis signature is nothing else, and nothing else is a basis signature', () => {
    const secret = secrets.get('federal')!;
    const fedKey = Uint8Array.from(Buffer.from(FEDERAL_KEY, 'base64url'));
    const signed = signCountBasis(baseBasis(), federal);
    const payload = canonicalizeToBytes(signed.basis);
    const sig = Uint8Array.from(Buffer.from(signed.signature, 'base64url'));
    for (const tag of [SIG_TAGS.manifest, SIG_TAGS.electionState, SIG_TAGS.demoYear]) {
      assert.equal(verifyTagged(tag, payload, sig, fedKey), false, tag);
    }
    // The basis signature placed on a manifest, a record or a demo-year record does not verify.
    assert.equal(
      verifyManifestSignature({ manifest, signature: signed.signature }, FEDERAL_KEY).ok,
      false,
    );
    assert.equal(
      verifyElectionRecordSignature({ record: record5, signature: signed.signature }, FEDERAL_KEY)
        .ok,
      false,
    );
    assert.equal(
      verifyDemoYearRecord(
        {
          record: { format: 'vs-demo-year/v1', year: 2027, at: at(1) },
          signature: signed.signature,
        },
        FEDERAL_KEY,
      ).ok,
      false,
    );
    // The reverse: the same basis bytes signed under each other tag never verify as a basis.
    for (const tag of [SIG_TAGS.manifest, SIG_TAGS.electionState, SIG_TAGS.demoYear]) {
      const other = bytesToB64u(signTagged(tag, payload, secret));
      const check = verifyCountBasisSignature(
        { basis: signed.basis, signature: other },
        FEDERAL_KEY,
      );
      assert.equal(check.ok ? 'ok' : check.reason, 'bad_signature', tag);
    }
  });
});

// ---- checkCountBasis ----

describe('checkCountBasis', () => {
  it('accepts the agreed / two-of-three / empty basis', () => {
    const signed = signCountBasis(baseBasis(), federal);
    const check = checkCountBasis(signed, checkInput);
    assert.ok(check.ok, check.ok ? '' : `${check.reason}: ${check.detail}`);
    if (check.ok) assert.equal(check.basisHash, countBasisHash(signed.basis));
  });

  it('accepts withheld counties whose reason follows from the observations', () => {
    // no majority: three different digests
    const noMajority = variant((b) => {
      const c = county(b, 'harbor');
      c.observations = observations('harbor', [
        harborDigest,
        { ...harborDigest, activeSetHash: h('x') },
        { ...harborDigest, activeSetHash: h('y') },
      ]);
      Object.assign(c, { outcome: 'withheld', reason: 'no_majority', agreed: null, totals: null });
    });
    assert.ok(checkCountBasis(noMajority, checkInput).ok);
    // too few observations: two tiers unreachable / not closed
    const tooFew = variant((b) => {
      const c = county(b, 'harbor');
      c.observations = observations('harbor', ['unreachable', 'not_closed', harborDigest]);
      Object.assign(c, {
        outcome: 'withheld',
        reason: 'too_few_observations',
        agreed: null,
        totals: null,
      });
    });
    assert.ok(checkCountBasis(tooFew, checkInput).ok);
    // two agree (the county and its state), federal is the odd one and could not fetch the totals
    const unavailable = variant((b) => {
      Object.assign(county(b, 'cedar'), {
        observations: observations('cedar', [cedarDigest, cedarDigest, cedarStuffed]),
        outcome: 'withheld',
        oddTier: null,
        reason: 'totals_unavailable',
        agreed: null,
        totals: null,
      });
    });
    assert.ok(checkCountBasis(unavailable, checkInput).ok);
    const malformed = variant((b) => {
      Object.assign(county(b, 'pine'), {
        outcome: 'withheld',
        reason: 'totals_malformed',
        agreed: null,
        totals: null,
      });
    });
    assert.ok(checkCountBasis(malformed, checkInput).ok);
  });

  it('1. a tampered signature -> bad_signature; a broken shape -> malformed', () => {
    const signed = signCountBasis(baseBasis(), federal);
    const tampered = structuredClone(signed);
    tampered.basis.at = at(40);
    expectRefused(tampered, 'bad_signature');
    expectRefused({ ...signed, extra: 1 }, 'malformed');
  });

  it('2. another election -> wrong_election', () => {
    expectRefused(signCountBasis(baseBasis(), federal), 'wrong_election', null, {
      electionId: 'other-election',
    });
  });

  it('3. another manifest hash -> manifest_mismatch', () => {
    expectRefused(
      variant((b) => {
        b.manifestHash = h('other manifest');
      }),
      'manifest_mismatch',
    );
  });

  it('4. another record hash, another time or not record 5 -> record_mismatch', () => {
    expectRefused(
      variant((b) => {
        b.tallyingRecordHash = h('other record');
      }),
      'record_mismatch',
    );
    expectRefused(
      variant((b) => {
        b.at = at(41);
      }),
      'record_mismatch',
    );
    expectRefused(signCountBasis(baseBasis(), federal), 'record_mismatch', null, {
      tallyingRecord: { record: record4, recordHash: electionRecordHash(record4) },
    });
  });

  it('5. counties out of order or missing -> counties_mismatch', () => {
    expectRefused(
      variant((b) => {
        b.counties.reverse();
      }),
      'counties_mismatch',
    );
    expectRefused(
      variant((b) => {
        b.counties.pop();
      }),
      'counties_mismatch',
    );
  });

  it('6. an observation of the wrong tier -> observations_mismatch', () => {
    expectRefused(
      variant((b) => {
        county(b, 'pine').observations[1].tier = 'borealis';
      }),
      'observations_mismatch',
      'pine',
    );
  });

  it('7. an outcome that does not follow the rule -> outcome_mismatch', () => {
    // cedar's observations are two of three; claiming agreed is refused
    expectRefused(
      variant((b) => {
        Object.assign(county(b, 'cedar'), { outcome: 'agreed', oddTier: null });
      }),
      'outcome_mismatch',
      'cedar',
    );
    // the wrong odd tier
    expectRefused(
      variant((b) => {
        county(b, 'cedar').oddTier = 'aurora';
      }),
      'outcome_mismatch',
      'cedar',
    );
    // agreed on the stuffed digest (the minority)
    expectRefused(
      variant((b) => {
        county(b, 'cedar').agreed = cedarStuffed;
      }),
      'outcome_mismatch',
      'cedar',
    );
  });

  it('7. a withheld reason that does not fit -> outcome_mismatch', () => {
    // pine's three observations agree, so no_majority does not follow
    expectRefused(
      variant((b) => {
        Object.assign(county(b, 'pine'), {
          outcome: 'withheld',
          reason: 'no_majority',
          agreed: null,
          totals: null,
        });
      }),
      'outcome_mismatch',
      'pine',
    );
    // no majority observed: totals_unavailable does not fit (nothing agreed to fetch)
    expectRefused(
      variant((b) => {
        const c = county(b, 'harbor');
        c.observations = observations('harbor', [
          harborDigest,
          { ...harborDigest, totalsHash: h('x') },
          'unreachable',
        ]);
        Object.assign(c, {
          outcome: 'withheld',
          reason: 'totals_unavailable',
          agreed: null,
          totals: null,
        });
      }),
      'outcome_mismatch',
      'harbor',
    );
  });

  it('7. totals_unavailable while federal held the agreed digest itself -> outcome_mismatch (F1)', () => {
    // All three agree: federal had its own copy of the totals, so it cannot claim none was found.
    expectRefused(
      variant((b) => {
        Object.assign(county(b, 'pine'), {
          outcome: 'withheld',
          reason: 'totals_unavailable',
          agreed: null,
          totals: null,
        });
      }),
      'outcome_mismatch',
      'pine',
    );
    // Two of three with federal agreeing (the county odd): the same.
    expectRefused(
      variant((b) => {
        Object.assign(county(b, 'cedar'), {
          outcome: 'withheld',
          oddTier: null,
          reason: 'totals_unavailable',
          agreed: null,
          totals: null,
        });
      }),
      'outcome_mismatch',
      'cedar',
    );
    // Federal unreachable at itself (it could not even read its own snapshot): still allowed.
    const fedUnreachable = variant((b) => {
      Object.assign(county(b, 'cedar'), {
        observations: observations('cedar', [cedarDigest, cedarDigest, 'unreachable']),
        outcome: 'withheld',
        oddTier: null,
        reason: 'totals_unavailable',
        agreed: null,
        totals: null,
      });
    });
    const check = checkCountBasis(fedUnreachable, checkInput);
    assert.ok(check.ok, check.ok ? '' : `${check.reason}: ${check.detail}`);
  });

  it('8. totals not hashing to the agreed hash -> totals_mismatch', () => {
    expectRefused(
      variant((b) => {
        const totals = county(b, 'pine').totals!;
        const first = totals.contests[0]!.options[0]!;
        const second = totals.contests[0]!.options[1]!;
        [first.alpha, second.alpha] = [second.alpha, first.alpha];
      }),
      'totals_mismatch',
      'pine',
    );
  });

  it('8. totals that hash right but do not fit the ballot style -> totals_mismatch', () => {
    // pine's totals without one option, with every tier's digest naming exactly those totals
    expectRefused(
      variant((b) => {
        const c = county(b, 'pine');
        const totals = c.totals!;
        totals.contests[0]!.options.pop();
        const digest = { ...pineDigest, totalsHash: bytesToB64u(totalsJsonHash(totals)) };
        c.observations = observations('pine', [digest, digest, digest]);
        c.agreed = digest;
      }),
      'totals_mismatch',
      'pine',
    );
  });
});

// ---- share targets and trustee shares ----

function sharesOf(trusteeIndex: number, basis: CountBasis): DecryptionShareWire[] {
  const key = trusteeKeys[trusteeIndex]!;
  return basisShareTargets(basis).map((t) =>
    computeDecryptionShare({
      electionId: ELECTION,
      jointKey,
      trusteeId: key.trusteeId,
      secret: key.secret,
      countyId: t.countyId,
      contestId: t.contestId,
      optionId: t.optionId,
      ciphertext: t.ciphertext,
    }),
  );
}

describe('basisShareTargets', () => {
  it('every totals row of every non-withheld county, in basis and totals order', () => {
    const basis = baseBasis();
    const targets = basisShareTargets(basis);
    const expected = [pine, cedar].flatMap((b) =>
      b.totals.contests.flatMap((c) =>
        c.options.map((o) => `${b.totals.countyId}/${c.contestId}/${o.optionId}`),
      ),
    );
    assert.deepEqual(
      targets.map((t) => `${t.countyId}/${t.contestId}/${t.optionId}`),
      expected,
    );
    assert.equal(targets.length, 22); // 11 options in each county's style; harbor is empty
    const first = pine.totals.contests[0]!.options[0]!;
    assert.deepEqual(targets[0]!.ciphertext, { alpha: first.alpha, beta: first.beta });
  });

  it('scope: only the given counties; withheld counties have none', () => {
    const basis = baseBasis();
    assert.deepEqual(
      [...new Set(basisShareTargets(basis, ['cedar']).map((t) => t.countyId))],
      ['cedar'],
    );
    assert.deepEqual(basisShareTargets(basis, ['harbor']), []);
    assert.deepEqual(basisShareTargets(basis, []), []);
    Object.assign(county(basis, 'pine'), {
      outcome: 'withheld',
      reason: 'totals_malformed',
      agreed: null,
      totals: null,
    });
    assert.deepEqual(basisShareTargets(basis, ['pine']), []);
  });
});

describe('verifyTrusteeShares', () => {
  const basis = baseBasis();
  const all = trusteeKeys.map((_, i) => sharesOf(i, basis));
  const trusteeId = trusteeKeys[0]!.trusteeId;
  const shares = all[0]!;
  const check = (s: readonly DecryptionShareWire[], extra: Record<string, unknown> = {}) =>
    verifyTrusteeShares({ electionId: ELECTION, manifest, basis, trusteeId, shares: s, ...extra });
  const refusal = (result: ReturnType<typeof verifyTrusteeShares>) => {
    assert.equal(result.ok, false);
    return result.ok ? null : result;
  };

  it('ok for every trustee', () => {
    trusteeKeys.forEach((k, i) => {
      assert.deepEqual(
        verifyTrusteeShares({
          electionId: ELECTION,
          manifest,
          basis,
          trusteeId: k.trusteeId,
          shares: all[i]!,
        }),
        { ok: true, shares: 22 },
      );
    });
  });

  it('unknown trustee; a share of another trustee', () => {
    assert.equal(refusal(check(shares, { trusteeId: 'nobody' }))?.reason, 'unknown_trustee');
    // trustee 0 uploading trustee 1's shares
    assert.equal(refusal(check(all[1]!))?.reason, 'wrong_trustee');
  });

  it('missing, extra and duplicate shares -> shares_incomplete', () => {
    const missing = refusal(check(shares.slice(1)));
    assert.equal(missing?.reason, 'shares_incomplete');
    assert.equal(missing?.countyId, 'pine');
    const extra = refusal(
      check([...shares, { ...shares[0]!, countyId: 'harbor', contestId: 'sheriff-harbor' }]),
    );
    assert.equal(extra?.reason, 'shares_incomplete');
    assert.equal(extra?.countyId, 'harbor');
    assert.equal(refusal(check([...shares, shares[3]!]))?.reason, 'shares_incomplete');
  });

  it('a share shifted by G -> invalid_share naming its target', () => {
    const i = 15; // a cedar target
    const target = basisShareTargets(basis)[i]!;
    const lying = shares.map((s, j) =>
      j === i ? { ...s, share: encodePoint(decodePoint(s.share).add(BASE_POINT)) } : s,
    );
    const result = refusal(check(lying));
    assert.equal(result?.reason, 'invalid_share');
    assert.deepEqual(
      [result?.countyId, result?.contestId, result?.optionId],
      [target.countyId, target.contestId, target.optionId],
    );
  });

  it('scope filtering ignores shares of other counties', () => {
    const pineOnly = shares.filter((s) => s.countyId === 'pine');
    assert.deepEqual(check(pineOnly, { countyIds: ['pine'] }), { ok: true, shares: 11 });
    // a broken cedar share does not matter when only pine is in scope
    const brokenCedar = shares.map((s) =>
      s.countyId === 'cedar' ? { ...s, share: encodePoint(BASE_POINT) } : s,
    );
    assert.deepEqual(check(brokenCedar, { countyIds: ['pine'] }), { ok: true, shares: 11 });
    assert.equal(refusal(check(brokenCedar))?.reason, 'invalid_share');
    // without pine's shares, pine in scope is incomplete
    assert.equal(
      refusal(
        check(
          shares.filter((s) => s.countyId !== 'pine'),
          { countyIds: ['pine'] },
        ),
      )?.reason,
      'shares_incomplete',
    );
  });
});

describe('decryptCountyResult', () => {
  const basis = baseBasis();
  const everyShare = trusteeKeys.flatMap((_, i) => sharesOf(i, basis));

  it('equals the encrypted choices, in ballot-style order', () => {
    for (const b of [pine, cedar]) {
      const countyId = b.totals.countyId;
      const counts = decryptCountyResult({
        electionId: ELECTION,
        manifest,
        basis,
        countyId,
        shares: everyShare,
      });
      const style = ballotStyleSpecFromManifest(manifest, countyId);
      assert.deepEqual(
        counts,
        style.contests.map((c) => ({
          contestId: c.contestId,
          options: c.options.map((optionId) => ({
            optionId,
            count: b.expected.get(`${c.contestId}/${optionId}`) ?? 0,
          })),
        })),
      );
      const total = counts[0]!.options.reduce((n, o) => n + o.count, 0);
      assert.equal(total, b.ballotCount);
    }
  });

  it('zeros for a county without ballots (no shares needed)', () => {
    const counts = decryptCountyResult({
      electionId: ELECTION,
      manifest,
      basis,
      countyId: 'harbor',
      shares: [],
    });
    assert.ok(counts.length > 0);
    for (const c of counts) for (const o of c.options) assert.equal(o.count, 0);
  });

  it('a missing or false share throws TallyError; a withheld county throws RangeError', () => {
    const lacking = everyShare.filter(
      (s) => !(s.trusteeId === trusteeKeys[2]!.trusteeId && s.countyId === 'pine'),
    );
    assert.throws(
      () =>
        decryptCountyResult({
          electionId: ELECTION,
          manifest,
          basis,
          countyId: 'pine',
          shares: lacking,
        }),
      (e: unknown) => e instanceof TallyError && e.code === 'missing_share',
    );
    const lying = everyShare.map((s, i) =>
      i === 0 ? { ...s, share: encodePoint(decodePoint(s.share).add(BASE_POINT)) } : s,
    );
    assert.throws(
      () =>
        decryptCountyResult({
          electionId: ELECTION,
          manifest,
          basis,
          countyId: 'pine',
          shares: lying,
        }),
      (e: unknown) => e instanceof TallyError && e.code === 'invalid_share',
    );
    const withheld = baseBasis();
    Object.assign(county(withheld, 'pine'), {
      outcome: 'withheld',
      reason: 'totals_malformed',
      agreed: null,
      totals: null,
    });
    assert.throws(
      () =>
        decryptCountyResult({
          electionId: ELECTION,
          manifest,
          basis: withheld,
          countyId: 'pine',
          shares: everyShare,
        }),
      RangeError,
    );
  });
});

// ---- result entries ----

describe('verifyResultEntry', () => {
  const basisHash = countBasisHash(baseBasis());
  const pineKey = cfg.states[0]!.counties[0]!.publicKey as string;
  const pineSecret = secrets.get('pine')!;
  const body = (over: Partial<ResultBody> = {}): ResultBody => ({
    format: 'vs-result/v1',
    electionId: ELECTION,
    countyId: 'pine',
    tier: 'pine',
    basisHash,
    status: 'counted',
    totalsHash: pineDigest.totalsHash,
    ballotCount: 5,
    contests: [{ contestId: 'president', options: [{ optionId: 'rivers', count: 5 }] }],
    reason: null,
    ...over,
  });
  const entry = (b: ResultBody, secret = pineSecret, seq = 42) => {
    const prevHash = sha256(utf8Encode('prev'));
    const entryHash = computeEntryHash({ prevHash, seq, entryType: 'result', body: b });
    return {
      seq,
      prevHash: bytesToB64u(prevHash),
      entryType: 'result',
      body: b,
      entryHash: bytesToB64u(entryHash),
      sig: bytesToB64u(signEntryHash(entryHash, secret)),
      createdAt: at(50),
    };
  };
  const input = {
    tierId: 'pine',
    tierPublicKey: pineKey,
    electionId: ELECTION,
    basisHash,
    countyIds: ['pine'],
  };
  const reasonOf = (r: ReturnType<typeof verifyResultEntry>) => (r.ok ? 'ok' : r.reason);

  it('ok', () => {
    const r = verifyResultEntry(entry(body()), input);
    assert.ok(r.ok);
    if (r.ok) assert.equal(r.body.status, 'counted');
  });

  it('a tampered body or another key -> bad_signature; a broken entry -> malformed', () => {
    const e = entry(body());
    const tampered = { ...e, body: { ...e.body, ballotCount: 6 } };
    assert.equal(reasonOf(verifyResultEntry(tampered, input)), 'bad_signature');
    assert.equal(
      reasonOf(verifyResultEntry(entry(body(), secrets.get('cedar')!), input)),
      'bad_signature',
    );
    assert.equal(reasonOf(verifyResultEntry({ ...e, entryType: 'alert' }, input)), 'malformed');
    assert.equal(reasonOf(verifyResultEntry(null, input)), 'malformed');
  });

  it('wrong tier, election or basis; a county out of scope', () => {
    assert.equal(reasonOf(verifyResultEntry(entry(body({ tier: 'cedar' })), input)), 'wrong_tier');
    assert.equal(
      reasonOf(verifyResultEntry(entry(body({ electionId: 'other-election' })), input)),
      'wrong_election',
    );
    assert.equal(
      reasonOf(verifyResultEntry(entry(body({ basisHash: h('other basis') })), input)),
      'wrong_basis',
    );
    assert.equal(
      reasonOf(verifyResultEntry(entry(body()), { ...input, countyIds: ['cedar'] })),
      'out_of_scope',
    );
  });
});
