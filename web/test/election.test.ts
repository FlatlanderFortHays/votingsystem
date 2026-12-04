// web/src/lib/election.ts (Phase 3 spec 14.2, 16.4): trustee .pub.json parsing (a secret share is
// refused before anything is sent; S15: a key without a valid PoK for this election is refused),
// the browser's own verification of federal's manifest and lifecycle records against the pinned
// key, the every-tier rows and their grouping by state, config.trustees (Phase 4a: trustees are
// their own list, not the tiers), the create form's helpers, and the small formatting helpers.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ElectionDetailSchema,
  listTiers,
  listTrustees,
  type ElectionDetail,
  type ElectionRecord,
  type JurisdictionsConfig,
  type SignedElectionRecord,
  type SignedManifest,
  type TierElectionStatus,
  type TrusteePublicKeyWire,
} from '@vs/shared';
import { encodeScalar, generateTrusteeKey } from '@vs/crypto/ballot';
import {
  buildElectionRecord,
  buildManifest,
  manifestHash,
  signElectionRecord,
  signManifest,
  signerFromSecretKey,
  type TaggedSigner,
} from '@vs/crypto/election';
import { bytesToB64u, ed25519Keygen } from '@vs/crypto/ledger';
import { ApiError } from '../src/lib/api.js';
import {
  countyStatuses,
  federalStateView,
  includedOptionsText,
  isoToLocalInput,
  localInputToIso,
  manifestCheckText,
  manifestFacts,
  optionalOptionChoices,
  parseTrusteeKeyFile,
  recordRows,
  shortHash,
  STATE_LABELS,
  suggestElectionId,
  tierRow,
  tierRowGroups,
  trusteeName,
  trusteeProofRows,
  verifyFederalDetail,
  type FederalVerification,
  type TierRow,
} from '../src/lib/election.js';
import { TierNotDeployedError } from '../src/lib/tiers.js';
import { tierResultsCell, verifyTierResults } from '../src/lib/count.js';
import { countWorld, ELECTION as COUNT_ELECTION } from './count-fixtures.js';
import { cfg as repoCfg } from './helpers.js';

const ELECTION = 'web-test-2026';
const OPENS = '2026-12-01T00:00:00.000Z';
const CLOSES = '2026-12-08T00:00:00.000Z';

/** The repo config with a fresh Ed25519 key for every tier; the federal secret stays in memory. */
function testConfig(): { cfg: JurisdictionsConfig; federal: TaggedSigner } {
  const cfg = structuredClone(repoCfg);
  let federal: TaggedSigner | null = null;
  const fresh = (endpoint: { id: string; publicKey: string | null }): void => {
    const kp = ed25519Keygen();
    endpoint.publicKey = bytesToB64u(kp.publicKey);
    if (endpoint.id === cfg.federal.id) federal = signerFromSecretKey(kp.secretKey);
  };
  fresh(cfg.federal);
  for (const state of cfg.states) {
    fresh(state);
    for (const county of state.counties) fresh(county);
  }
  if (federal === null) throw new Error('no federal signer');
  return { cfg, federal };
}

const { cfg, federal } = testConfig();
const tierIds = listTiers(cfg).map((t) => t.id);
const trusteeIds = listTrustees(cfg).map((t) => t.id);
const trusteePairs = trusteeIds.map((id) => generateTrusteeKey(ELECTION, id));
const trusteeKeys: TrusteePublicKeyWire[] = trusteePairs.map((k) => k.json);

const manifest = buildManifest(cfg, {
  electionId: ELECTION,
  opensAt: OPENS,
  closesAt: CLOSES,
  trustees: trusteeKeys,
});
const signedManifest: SignedManifest = signManifest(manifest, federal);
const mHash = manifestHash(manifest);

/** Records 1..count (DRAFT, KEY_CEREMONY, OPEN, CLOSED), signed by `signer`. */
function records(count: number, signer: TaggedSigner = federal): SignedElectionRecord[] {
  const out: SignedElectionRecord[] = [];
  let prev: ElectionRecord | null = null;
  for (let i = 1; i <= count; i++) {
    const record = buildElectionRecord({
      electionId: ELECTION,
      prev,
      at: `2026-12-01T00:0${i}:00.000Z`,
      manifestHash: i >= 3 ? mHash : null,
    });
    out.push(signElectionRecord(record, signer));
    prev = record;
  }
  return out;
}

function detailWith(
  recs: SignedElectionRecord[],
  m: SignedManifest | null = signedManifest,
): ElectionDetail {
  const last = recs[recs.length - 1]!.record;
  return ElectionDetailSchema.parse({
    electionId: ELECTION,
    title: cfg.ballotTemplate.title,
    includeOptional: [],
    state: last.to,
    createdAt: recs[0]!.record.at,
    updatedAt: last.at,
    trustees: trusteeKeys.map((key) => ({ trusteeId: key.trusteeId, key, uploadedAt: OPENS })),
    manifest: m,
    manifestHash: m === null ? null : manifestHash(m.manifest),
    records: recs,
  });
}

const otherSigner = signerFromSecretKey(ed25519Keygen().secretKey);

describe('parseTrusteeKeyFile', () => {
  const key = trusteeKeys[1]!;

  it('accepts a valid .pub.json', () => {
    const result = parseTrusteeKeyFile(cfg, ELECTION, JSON.stringify(key, null, 2));
    assert.deepEqual(result, { ok: true, key });
  });

  it('refuses text that is not JSON', () => {
    const result = parseTrusteeKeyFile(cfg, ELECTION, 'not json {');
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.code, 'not_json');
  });

  it('refuses a secret share file without echoing it', () => {
    const pair = trusteePairs[1]!;
    const secretScalar = encodeScalar(pair.secret);
    const share = {
      format: 'vs-trustee-share/v1',
      electionId: ELECTION,
      trusteeId: pair.trusteeId,
      secretScalar,
      publicKey: pair.json.publicKey,
      createdAt: OPENS,
    };
    const result = parseTrusteeKeyFile(cfg, ELECTION, JSON.stringify(share));
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.code, 'secret_share');
    assert.ok(!JSON.stringify(result).includes(secretScalar));
    // Any secretScalar field is enough, even inside an otherwise valid-looking key.
    const sneaky = parseTrusteeKeyFile(cfg, ELECTION, JSON.stringify({ ...key, secretScalar }));
    assert.equal(!sneaky.ok && sneaky.code, 'secret_share');
    assert.ok(!JSON.stringify(sneaky).includes(secretScalar));
  });

  it('refuses an extra field or a missing proof', () => {
    const extra = parseTrusteeKeyFile(cfg, ELECTION, JSON.stringify({ ...key, note: 'x' }));
    assert.equal(!extra.ok && extra.code, 'invalid');
    const { pok: _pok, ...noPok } = key;
    const missing = parseTrusteeKeyFile(cfg, ELECTION, JSON.stringify(noPok));
    assert.equal(!missing.ok && missing.code, 'invalid');
    const array = parseTrusteeKeyFile(cfg, ELECTION, '[]');
    assert.equal(!array.ok && array.code, 'invalid');
  });

  it('refuses a trustee that is not configured', () => {
    const stranger = generateTrusteeKey(ELECTION, 'nowhere').json;
    const result = parseTrusteeKeyFile(cfg, ELECTION, JSON.stringify(stranger));
    assert.equal(!result.ok && result.code, 'unknown_trustee');
  });

  it('refuses a key proven for another election or trustee (S15)', () => {
    const other = generateTrusteeKey('another-election', key.trusteeId).json;
    const result = parseTrusteeKeyFile(cfg, ELECTION, JSON.stringify(other));
    assert.equal(!result.ok && result.code, 'invalid_pok');
    // A key whose proof was made for another trustee id, relabelled.
    const relabelled = { ...trusteeKeys[2]!, trusteeId: key.trusteeId };
    const r2 = parseTrusteeKeyFile(cfg, ELECTION, JSON.stringify(relabelled));
    assert.equal(!r2.ok && r2.code, 'invalid_pok');
  });
});

describe('verifyFederalDetail', () => {
  it('verifies a genuine detail', () => {
    const v = verifyFederalDetail(cfg, detailWith(records(4)));
    assert.equal(v.pinnedKey, true);
    assert.ok(v.manifest?.ok);
    assert.equal(v.manifest.ok && v.manifest.manifestHash, mHash);
    assert.ok(v.records.ok);
    assert.equal(v.records.verified.length, 4);
  });

  it('verifies records given out of order and reports a missing manifest as null', () => {
    const v = verifyFederalDetail(cfg, detailWith(records(2).reverse(), null));
    assert.equal(v.manifest, null);
    assert.ok(v.records.ok);
    assert.equal(v.records.head?.state, 'KEY_CEREMONY');
  });

  it('refuses a manifest signed by another key', () => {
    const forged = signManifest(manifest, otherSigner);
    const v = verifyFederalDetail(cfg, detailWith(records(2), forged));
    assert.equal(v.manifest?.ok, false);
    assert.equal(v.manifest?.ok === false && v.manifest.reason, 'bad_signature');
  });

  it('refuses a manifest whose trustee key is swapped for a rogue one', () => {
    const rogue = generateTrusteeKey('another-election', tierIds[0]!).json;
    const tampered = structuredClone(signedManifest);
    tampered.manifest.trustees[0] = rogue;
    const v = verifyFederalDetail(
      cfg,
      detailWith(records(2), signManifest(tampered.manifest, federal)),
    );
    assert.equal(v.manifest?.ok === false && v.manifest.reason, 'invalid_trustee_key');
  });

  it('refuses a tampered record and keeps the valid prefix', () => {
    const recs = records(3);
    const tampered = structuredClone(recs);
    tampered[1]!.record.at = '2026-12-01T09:00:00.000Z';
    const v = verifyFederalDetail(cfg, detailWith(tampered));
    assert.equal(v.records.ok, false);
    assert.equal(!v.records.ok && v.records.index, 1);
    assert.equal(!v.records.ok && v.records.reason, 'bad_signature');
    assert.equal(v.records.verified.length, 1);
  });

  it('refuses everything without a pinned federal key, without throwing', () => {
    const unpinned = structuredClone(cfg);
    unpinned.federal.publicKey = null;
    const v = verifyFederalDetail(unpinned, detailWith(records(3)));
    assert.equal(v.pinnedKey, false);
    assert.equal(v.manifest, null);
    assert.equal(v.records.ok, false);
    assert.equal(v.records.verified.length, 0);
  });
});

describe('recordRows (the lifecycle record table)', () => {
  it('marks every record of a genuine chain verified, with unique keys', () => {
    const detail = detailWith(records(3));
    const rows = recordRows(detail, verifyFederalDetail(cfg, detail));
    assert.deepEqual(
      rows.map((r) => [r.record.seq, r.verified]),
      [
        [1, true],
        [2, true],
        [3, true],
      ],
    );
    assert.equal(new Set(rows.map((r) => r.key)).size, rows.length);
  });

  it('a forged copy that repeats a verified seq is not marked verified', () => {
    const recs = records(3);
    const forged = structuredClone(recs[2]!);
    forged.record.at = '2030-01-01T00:00:00.000Z'; // original signature kept
    const detail = detailWith([...recs, forged]);
    const v = verifyFederalDetail(cfg, detail);
    assert.equal(v.records.ok, false);
    const rows = recordRows(detail, v);
    assert.deepEqual(
      rows.map((r) => [r.record.seq, r.record.at, r.verified]),
      [
        [1, recs[0]!.record.at, true],
        [2, recs[1]!.record.at, true],
        [3, recs[2]!.record.at, true],
        [3, '2030-01-01T00:00:00.000Z', false],
      ],
    );
    assert.equal(new Set(rows.map((r) => r.key)).size, 4, 'React keys stay unique');
  });

  it('a validly signed equivocating record 3 after the verified one is not marked verified', () => {
    const recs = records(2);
    const r3 = records(3)[2]!;
    const other = signElectionRecord(
      buildElectionRecord({
        electionId: ELECTION,
        prev: recs[1]!.record,
        at: '2026-12-02T00:00:00.000Z',
        manifestHash: mHash,
      }),
      federal,
    );
    const detail = detailWith([...recs, r3, other]);
    const rows = recordRows(detail, verifyFederalDetail(cfg, detail));
    assert.deepEqual(
      rows.map((r) => r.verified),
      [true, true, true, false],
    );
  });

  it('nothing is verified without a pinned key', () => {
    const unpinned = structuredClone(cfg);
    unpinned.federal.publicKey = null;
    const detail = detailWith(records(3));
    const rows = recordRows(detail, verifyFederalDetail(unpinned, detail));
    assert.ok(rows.every((r) => !r.verified));
  });
});

describe('federalStateView', () => {
  it("shows the verified chain head's state; federal's unsigned claim only as a claim", () => {
    const genuine = detailWith(records(3));
    assert.deepEqual(federalStateView(genuine, verifyFederalDetail(cfg, genuine)), {
      verified: 'OPEN',
      claimed: 'OPEN',
      agrees: true,
    });
    const claimsClosed = ElectionDetailSchema.parse({ ...genuine, state: 'CLOSED' });
    assert.deepEqual(federalStateView(claimsClosed, verifyFederalDetail(cfg, claimsClosed)), {
      verified: 'OPEN',
      claimed: 'CLOSED',
      agrees: false,
    });
  });

  it('a refused chain reports the state of its valid prefix only', () => {
    const recs = records(3);
    const tampered = structuredClone(recs);
    tampered[2]!.record.at = '2026-12-01T09:00:00.000Z';
    const detail = detailWith(tampered);
    const view = federalStateView(detail, verifyFederalDetail(cfg, detail));
    assert.equal(view.verified, 'KEY_CEREMONY');
    assert.equal(view.claimed, 'OPEN');
    assert.equal(view.agrees, false);
  });
});

describe('tierRow', () => {
  const recs = records(3);
  const detail = detailWith(recs);
  const verification: FederalVerification = verifyFederalDetail(cfg, detail);
  const fed = { detail, verification };
  const pine = 'pine';

  const status = (over: Partial<TierElectionStatus> = {}): TierElectionStatus => ({
    tier: pine,
    electionId: ELECTION,
    state: 'OPEN',
    manifestHash: mHash,
    lastRecord: recs[2]!,
    lastRecordBoardSeq: 7,
    updatedAt: OPENS,
    ...over,
  });
  const row = (s: TierElectionStatus) => tierRow(cfg, pine, fed, { ok: true, status: s });

  it('match: same last record and manifest', () => {
    const r = row(status());
    assert.equal(r.status, 'match');
    assert.equal(r.recordSeq, 3);
    assert.equal(r.boardSeq, 7);
    assert.equal(r.kind, 'county');
    assert.equal(r.problem, null);
  });

  it('behind: an earlier record, or the manifest not stored yet', () => {
    const r = row(
      status({
        state: 'KEY_CEREMONY',
        lastRecord: recs[1]!,
        manifestHash: null,
        lastRecordBoardSeq: 2,
      }),
    );
    assert.equal(r.status, 'behind');
    const withManifest = row(status({ state: 'KEY_CEREMONY', lastRecord: recs[1]! }));
    assert.equal(withManifest.status, 'behind');
  });

  it('mismatch: forged record, other manifest, other record content', () => {
    const forged = signElectionRecord(recs[2]!.record, otherSigner);
    assert.equal(row(status({ lastRecord: forged })).status, 'mismatch');
    assert.equal(row(status({ manifestHash: 'A'.repeat(43) })).status, 'mismatch');
    const other = signElectionRecord(
      { ...recs[2]!.record, at: '2026-12-02T00:00:00.000Z' },
      federal,
    );
    const r = row(status({ lastRecord: other }));
    assert.equal(r.status, 'mismatch');
    assert.match(r.problem ?? '', /differs from federal/);
    assert.equal(row(status({ state: 'CLOSED' })).status, 'mismatch');
    assert.equal(row(status({ tier: 'cedar' })).status, 'mismatch');
  });

  it('mismatch: a tier ahead of what federal verifiably shows', () => {
    const ahead = records(4)[3]!;
    assert.equal(row(status({ state: 'CLOSED', lastRecord: ahead })).status, 'mismatch');
  });

  it('not_known: the tier has not applied record 1', () => {
    const r = row(
      status({
        state: null,
        manifestHash: null,
        lastRecord: null,
        lastRecordBoardSeq: null,
        updatedAt: null,
      }),
    );
    assert.equal(r.status, 'not_known');
  });

  it('unreachable and not_deployed', () => {
    const down = tierRow(cfg, pine, fed, {
      ok: false,
      error: new ApiError(0, 'network_error', 'down'),
    });
    assert.equal(down.status, 'unreachable');
    assert.match(down.problem ?? '', /could not be reached/);
    const nd = tierRow(cfg, pine, fed, { ok: false, error: new TierNotDeployedError(pine) });
    assert.equal(nd.status, 'not_deployed');
    assert.equal(nd.state, null);
  });
});

describe('trustees are config.trustees, not the tiers', () => {
  // The default config's shape: four named trustees, none of them a state or county tier.
  const fourCfg = structuredClone(cfg);
  fourCfg.trustees = [
    { id: 'federal', name: 'Federal election office' },
    { id: 'team-a-observer', name: 'Team A observer' },
    { id: 'team-b-observer', name: 'Team B observer' },
    { id: 'auditor', name: 'Independent auditor' },
  ];

  it('accepts a configured trustee and refuses a tier id that is not one', () => {
    const observer = generateTrusteeKey(ELECTION, 'team-a-observer').json;
    assert.deepEqual(parseTrusteeKeyFile(fourCfg, ELECTION, JSON.stringify(observer)), {
      ok: true,
      key: observer,
    });
    for (const id of ['aurora', 'pine', 'mallory']) {
      const k = generateTrusteeKey(ELECTION, id).json;
      const r = parseTrusteeKeyFile(fourCfg, ELECTION, JSON.stringify(k));
      assert.equal(!r.ok && r.code, 'unknown_trustee', id);
    }
  });

  it('names trustees from config.trustees', () => {
    assert.equal(trusteeName(fourCfg, 'auditor'), 'Independent auditor');
    assert.equal(trusteeName(fourCfg, 'aurora'), 'aurora');
  });

  it('verifies a manifest whose trustees are the four, in config order', () => {
    const keys = fourCfg.trustees.map((t) => generateTrusteeKey(ELECTION, t.id).json);
    const m = buildManifest(fourCfg, {
      electionId: ELECTION,
      opensAt: OPENS,
      closesAt: CLOSES,
      trustees: keys,
    });
    assert.deepEqual(
      m.trustees.map((t) => t.trusteeId),
      fourCfg.trustees.map((t) => t.id),
    );
    const v = verifyFederalDetail(fourCfg, detailWith(records(2), signManifest(m, federal)));
    // records(2) were built for the fixture manifest's hash, but they carry none before OPEN.
    assert.ok(v.manifest?.ok);
  });
});

describe('optional ballot options', () => {
  it('verifies a manifest that includes an optional option (vale)', () => {
    const m = buildManifest(cfg, {
      electionId: ELECTION,
      opensAt: OPENS,
      closesAt: CLOSES,
      trustees: trusteeKeys,
      includeOptional: [{ contestId: 'president', optionId: 'vale' }],
    });
    const president = m.contests.find((c) => c.contestId === 'president');
    assert.ok(president?.options.some((o) => o.optionId === 'vale'));
    const v = verifyFederalDetail(cfg, detailWith(records(2), signManifest(m, federal)));
    assert.ok(v.manifest?.ok);
  });

  it('refuses a manifest with an option the template does not have', () => {
    const tampered = structuredClone(manifest);
    tampered.contests[0]!.options.push({ optionId: 'mallory', label: 'Mallory' });
    const v = verifyFederalDetail(cfg, detailWith(records(2), signManifest(tampered, federal)));
    assert.equal(v.manifest?.ok === false && v.manifest.reason, 'contests_mismatch');
  });

  it('offers one checkbox per optional option, labelled with its contest', () => {
    const choices = optionalOptionChoices(cfg.ballotTemplate.contests);
    assert.deepEqual(choices, [
      {
        contestId: 'president',
        optionId: 'vale',
        key: 'president/vale',
        label: 'Robin Vale (President)',
      },
    ]);
    const teamC = optionalOptionChoices([
      {
        contestId: 'president',
        jurisdiction: 'federal',
        title: 'President',
        selections: 1,
        options: [
          { optionId: 'team-a', label: 'Team A' },
          { optionId: 'team-b', label: 'Team B' },
          { optionId: 'team-c', label: 'Team C', optional: true },
        ],
      },
    ]);
    assert.equal(teamC[0]?.label, 'Team C (President)');
    assert.equal(includedOptionsText(cfg.ballotTemplate.contests, []), 'None');
    assert.equal(
      includedOptionsText(cfg.ballotTemplate.contests, [
        { contestId: 'president', optionId: 'vale' },
      ]),
      'Robin Vale (President)',
    );
  });

  it('suggests election-YYYYMMDD-HHMMSS in UTC', () => {
    assert.equal(
      suggestElectionId(new Date('2026-12-01T09:05:07.900Z')),
      'election-20261201-090507',
    );
  });
});

describe('tierRowGroups and countyStatuses', () => {
  const rowOf = (tierId: string, status: TierRow['status']): TierRow => ({
    tierId,
    name: tierId,
    kind: 'county',
    state: null,
    manifestHash: null,
    recordSeq: null,
    boardSeq: null,
    status,
    problem: null,
  });

  it('groups Federal, then each state followed by its counties, in config order', () => {
    const rows = [...tierIds].reverse().map((id) => rowOf(id, 'match'));
    const groups = tierRowGroups(cfg, rows);
    assert.deepEqual(
      groups.map((g) => g.label),
      ['Federal', ...cfg.states.map((s) => s.name)],
    );
    assert.deepEqual(
      groups.flatMap((g) => g.rows.map((r) => r.tierId)),
      tierIds,
    );
    assert.deepEqual(
      groups[1]?.rows.map((r) => r.tierId),
      [cfg.states[0]!.id, ...cfg.states[0]!.counties.map((c) => c.id)],
    );
    assert.deepEqual(
      tierRowGroups(cfg, [rowOf('pine', 'match')]).map((g) => g.id),
      [cfg.states[0]!.id],
    );
  });

  it('maps county tiers only to their status', () => {
    const rows = tierIds.map((id) => rowOf(id, id === 'pine' ? 'mismatch' : 'match'));
    const m = countyStatuses(cfg, rows);
    assert.deepEqual([...m.keys()], ['pine', 'cedar', 'harbor']);
    assert.equal(m.get('pine'), 'mismatch');
    assert.equal(m.get('federal'), undefined);
  });
});

describe('datetime-local conversion', () => {
  it('converts local input to ISO and back', () => {
    const iso = localInputToIso('2026-12-01T09:30');
    assert.equal(iso, new Date(2026, 11, 1, 9, 30).toISOString());
    assert.match(iso ?? '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(isoToLocalInput(iso!), '2026-12-01T09:30');
  });

  it('rejects invalid input', () => {
    for (const bad of [
      '',
      '2026-12-01',
      '2026-02-31T10:00',
      '2026-13-01T10:00',
      '2026-12-01T24:00',
      'x',
    ]) {
      assert.equal(localInputToIso(bad), null, bad);
    }
    assert.equal(isoToLocalInput('not a date'), '');
  });
});

describe('shortHash', () => {
  it('groups the first 12 characters', () => {
    assert.equal(shortHash('abcdefghijklmnopqrstuvwxyz'), 'abcd-efgh-ijkl');
    assert.equal(shortHash(mHash).length, 14);
    assert.equal(shortHash(null), '–');
  });
});

// ---- Phase 5a: the election's name, year and team names, verified in the browser ----

describe('manifest facts and trustee proofs (Phase 5a)', () => {
  const v2 = buildManifest(cfg, {
    electionId: ELECTION,
    opensAt: OPENS,
    closesAt: CLOSES,
    trustees: trusteeKeys,
    year: 2027,
    title: 'Spring <script>',
    optionLabels: [
      { contestId: 'president', optionId: 'rivers', label: 'Blue' },
      { contestId: 'president', optionId: 'summit', label: 'Réd' },
    ],
  });

  it('reads the name, year and headline teams of a version 2 manifest', () => {
    const facts = manifestFacts(v2);
    assert.equal(facts.version, 2);
    assert.equal(facts.title, 'Spring <script>');
    assert.equal(facts.year, 2027);
    assert.equal(facts.headline, 'President');
    assert.deepEqual(
      facts.teams.slice(0, 3).map((t) => t.label),
      ['Blue', 'Réd', 'Casey Meadow'],
    );
    assert.match(manifestCheckText(facts), /^Version 2: .* Year 2027\.$/);
  });

  it('treats a version 1 manifest as a 2026 election with the template names', () => {
    const facts = manifestFacts(manifest);
    assert.deepEqual([facts.version, facts.year, facts.title], [1, 2026, cfg.ballotTemplate.title]);
    assert.match(manifestCheckText(facts), /counts as a 2026 election/);
  });

  it('verifies a version 2 manifest with renamed teams against the pinned key', () => {
    const signed = signManifest(v2, federal);
    const v = verifyFederalDetail(
      cfg,
      detailWith(
        records(3).map((r) => r),
        signed,
      ),
    );
    // The records name the version 1 manifest's hash, so the chain is refused, but the manifest
    // itself (signature, structure, label bounds) verifies.
    assert.equal(v.manifest?.ok, true);
    // A forged signature on the same manifest is refused.
    const forged = verifyFederalDetail(cfg, detailWith(records(2), signManifest(v2, otherSigner)));
    assert.equal(forged.manifest?.ok, false);
  });

  it("checks each trustee's proof of knowledge in the browser", () => {
    const detail = detailWith(records(2), null);
    const rows = trusteeProofRows(cfg, detail);
    assert.equal(rows.length, trusteeIds.length);
    assert.ok(rows.every((r) => r.uploaded && r.proofOk));
    // A key generated for another election does not verify for this one.
    const otherKey = generateTrusteeKey('another-election', trusteeIds[0]!).json;
    const swapped = {
      ...detail,
      trustees: detail.trustees.map((t, i) => (i === 0 ? { ...t, key: otherKey } : t)),
    };
    const bad = trusteeProofRows(cfg, swapped);
    assert.deepEqual([bad[0]?.uploaded, bad[0]?.proofOk], [true, false]);
    const missing = {
      ...detail,
      trustees: detail.trustees.map((t, i) =>
        i === 1 ? { ...t, key: null, uploadedAt: null } : t,
      ),
    };
    assert.deepEqual(
      [trusteeProofRows(cfg, missing)[1]?.uploaded, trusteeProofRows(cfg, missing)[1]?.proofOk],
      [false, false],
    );
  });
});

// ---- Phase 5b: records 5 and 6, and the /manage/election Results cell ----

describe('records 5 and 6 and each tier results cell (Phase 5b)', () => {
  const w = countWorld();

  it('verifies Tallying and Certified like records 1 to 4', () => {
    const v = verifyFederalDetail(w.cfg, w.detail(6));
    assert.ok(v.records.ok);
    assert.equal(v.records.head?.state, 'CERTIFIED');
    assert.deepEqual(
      v.records.verified.map((r) => STATE_LABELS[r.record.to]),
      ['Draft', 'Key ceremony', 'Open', 'Closed', 'Tallying', 'Certified'],
    );
    // A tier at record 5 matches federal's verified chain.
    const federal = { detail: w.detail(5), verification: verifyFederalDetail(w.cfg, w.detail(5)) };
    const last = w.records[4];
    assert.ok(last);
    const row = tierRow(w.cfg, 'pine', federal, {
      ok: true,
      status: {
        tier: 'pine',
        electionId: COUNT_ELECTION,
        state: 'TALLYING',
        manifestHash: w.manifestHash,
        lastRecord: last,
        lastRecordBoardSeq: 5,
        updatedAt: last.record.at,
      },
    });
    assert.equal(row.status, 'match');
  });

  it("each tier's Results cell from its verified /results", () => {
    const check = (tierId: string) =>
      verifyTierResults(w.cfg, tierId, w.basisHash, w.tierResults(tierId), COUNT_ELECTION);
    assert.equal(tierResultsCell(check('federal')), '3 of 3 published ✓');
    assert.equal(tierResultsCell(check('pine')), '1 of 1 published ✓');
    assert.equal(
      tierResultsCell(verifyTierResults(w.cfg, 'pine', w.basisHash, null, COUNT_ELECTION)),
      'did not answer',
    );
  });
});
