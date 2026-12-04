// Phase 5b count fixtures for web tests, built with the real crypto and test keys held in memory
// only: the repo's test config with a fresh Ed25519 key per tier (secrets kept here to sign result
// entries), an election with real trustee keys, federal's signed records 1..6, encrypted ballots
// and their sealed totals, a signed two-of-three count basis (pine agreed with 5 ballots, cedar two
// of three with its county database the odd one, harbor agreed with none), every trustee's
// decryption shares, and tiers' signed /results answers.
import {
  ballotStyleSpecFromManifest,
  COUNT_VIEW_FORMAT,
  ElectionDetailSchema,
  listCounties,
  listTiers,
  RESULT_FORMAT,
  RESULTS_FORMAT,
  TRUSTEE_SHARES_FORMAT,
  type ContestCounts,
  type CountBasis,
  type CountTotals,
  type CountView,
  type DecryptionShareWire,
  type ElectionDetail,
  type ElectionManifest,
  type ElectionRecord,
  type JurisdictionsConfig,
  type ResultBody,
  type ResultEntryWire,
  type SignedCountBasis,
  type SignedElectionRecord,
  type SnapshotDigest,
  type TierObservation,
  type TierResults,
  type TrusteeSharesFile,
} from '@vs/shared';
import {
  addCiphertexts,
  ciphertextFromJson,
  ciphertextToBytes,
  computeDecryptionShare,
  decodePoint,
  encryptBallot,
  generateTrusteeKey,
  ZERO_CIPHERTEXT,
  type Ciphertext,
} from '@vs/crypto/ballot';
import {
  basisShareTargets,
  buildElectionRecord,
  buildManifest,
  countBasisHash,
  decryptCountyResult,
  electionRecordHash,
  manifestHash,
  signCountBasis,
  signElectionRecord,
  signerFromSecretKey,
  signManifest,
  type TaggedSigner,
} from '@vs/crypto/election';
import {
  bytesToB64u,
  computeEntryHash,
  ed25519Keygen,
  sha256,
  signEntryHash,
  totalsJsonHash,
  totalsToJson,
  utf8Encode,
  type TotalsRow,
} from '@vs/crypto/ledger';
import { verifyFederalDetail, type FederalVerification } from '../src/lib/election.js';
import { cfg as repoCfg } from './helpers.js';

export const ELECTION = 'sim-count-web';
const OPENS = '2026-12-01T00:00:00.000Z';
const CLOSES = '2026-12-08T00:00:00.000Z';
export const at = (i: number): string => new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString();
const h = (label: string): string => bytesToB64u(sha256(utf8Encode(label)));

export interface CountWorld {
  cfg: JurisdictionsConfig;
  federal: TaggedSigner;
  rogue: TaggedSigner;
  manifest: ElectionManifest;
  manifestHash: string;
  records: SignedElectionRecord[]; // 1..6
  detail(count: number): ElectionDetail;
  verification(count: number): FederalVerification;
  basis: CountBasis;
  signed: SignedCountBasis;
  basisHash: string;
  /** Re-signs a changed copy of the basis (with federal's key, or `signer`). */
  variant(mutate: (b: CountBasis) => void, signer?: TaggedSigner): SignedCountBasis;
  trusteeIds: string[];
  shares(trusteeIndex: number): DecryptionShareWire[];
  sharesFile(trusteeIndex: number): TrusteeSharesFile;
  /** Federal's count view: the basis and the shares of the trustees in `uploaded`. */
  view(uploaded: readonly number[], over?: Partial<CountView>): CountView;
  /** The decrypted numbers of each non-withheld county (federal's reference). */
  expected: Map<string, ContestCounts>;
  digests: { pine: SnapshotDigest; cedar: SnapshotDigest; cedarStuffed: SnapshotDigest };
  /** A tier's result body for a county as it would publish it. */
  resultBody(tierId: string, countyId: string, over?: Partial<ResultBody>): ResultBody;
  /** That body as a board entry signed with the tier's key (or `secretOf` another tier's). */
  entry(body: ResultBody, seq?: number, secretOf?: string): ResultEntryWire;
  /** A tier's GET /results answer with every county of its scope counted (or `bodies`). */
  tierResults(
    tierId: string,
    opts?: { bodies?: ResultBody[]; over?: Partial<TierResults> },
  ): TierResults;
}

/** The counties of a tier's scope, config order. */
function scopeOf(cfg: JurisdictionsConfig, tierId: string): string[] {
  if (tierId === cfg.federal.id) return listCounties(cfg).map((c) => c.id);
  const state = cfg.states.find((s) => s.id === tierId);
  if (state !== undefined) return state.counties.map((c) => c.id);
  return [tierId];
}

export function countWorld(): CountWorld {
  const cfg = structuredClone(repoCfg);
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
  const federal = signerFromSecretKey(secrets.get(cfg.federal.id) as Uint8Array);
  const rogue = signerFromSecretKey(ed25519Keygen().secretKey);

  const trusteeKeys = cfg.trustees.map((t) => generateTrusteeKey(ELECTION, t.id));
  const manifest = buildManifest(cfg, {
    electionId: ELECTION,
    opensAt: OPENS,
    closesAt: CLOSES,
    trustees: trusteeKeys.map((k) => k.json),
  });
  const signedManifest = signManifest(manifest, federal);
  const mHash = manifestHash(manifest);
  const jointKey = decodePoint(manifest.jointKey);

  const plain: ElectionRecord[] = [];
  for (let i = 0; i < 6; i++) {
    plain.push(
      buildElectionRecord({
        electionId: ELECTION,
        prev: plain[i - 1] ?? null,
        at: at(i),
        manifestHash: i >= 2 ? mHash : null,
      }),
    );
  }
  const records = plain.map((r) => signElectionRecord(r, federal));
  const record5 = plain[4] as ElectionRecord;

  const detail = (count: number): ElectionDetail => {
    const recs = records.slice(0, count);
    const last = (recs[recs.length - 1] as SignedElectionRecord).record;
    return ElectionDetailSchema.parse({
      electionId: ELECTION,
      title: manifest.title,
      includeOptional: [],
      state: last.to,
      createdAt: (recs[0] as SignedElectionRecord).record.at,
      updatedAt: last.at,
      trustees: trusteeKeys.map((k) => ({
        trusteeId: k.trusteeId,
        key: k.json,
        uploadedAt: OPENS,
      })),
      manifest: count >= 3 ? signedManifest : null,
      manifestHash: count >= 3 ? mHash : null,
      records: recs,
    });
  };

  // ---- ballots and their sealed totals ----
  function castBallots(countyId: string, n: number): { totals: CountTotals; ballotCount: number } {
    const style = ballotStyleSpecFromManifest(manifest, countyId);
    const sums = new Map<string, Ciphertext>();
    for (let i = 0; i < n; i++) {
      const choices: Record<string, string[]> = {};
      style.contests.forEach((contest, ci) => {
        choices[contest.contestId] = [contest.options[(i + ci) % contest.options.length] as string];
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
    return { totals: totalsToJson(ELECTION, countyId, rows), ballotCount: n };
  }
  const pine = castBallots('pine', 5);
  const cedar = castBallots('cedar', 3);
  const harbor = castBallots('harbor', 0);
  const digestOf = (
    b: { totals: CountTotals; ballotCount: number },
    salt = '',
  ): SnapshotDigest => ({
    ballotCount: b.ballotCount,
    submissionCount: b.ballotCount,
    activeSetHash: h(`active-${b.totals.countyId}-${salt}`),
    submissionSetHash: h(`submissions-${b.totals.countyId}-${salt}`),
    totalsHash: bytesToB64u(totalsJsonHash(b.totals)),
  });
  const pineDigest = digestOf(pine);
  const cedarDigest = digestOf(cedar);
  const cedarStuffed = { ...digestOf(cedar, 'stuffed'), ballotCount: 9, submissionCount: 9 };
  const harborDigest = digestOf(harbor);

  const stateOf = (countyId: string): string =>
    (cfg.states.find((s) => s.counties.some((c) => c.id === countyId)) as { id: string }).id;
  const obs = (countyId: string, digests: [SnapshotDigest, SnapshotDigest, SnapshotDigest]) => {
    const tiers = [countyId, stateOf(countyId), cfg.federal.id];
    const roles = ['county', 'state', 'federal'] as const;
    return roles.map((role, i): TierObservation => ({
      role,
      tier: tiers[i] as string,
      status: 'ok',
      digest: digests[i] as SnapshotDigest,
      asOf: at(10),
      detail: null,
    })) as [TierObservation, TierObservation, TierObservation];
  };

  const basis: CountBasis = {
    format: 'vs-count-basis/v1',
    electionId: ELECTION,
    manifestHash: mHash,
    tallyingRecordHash: electionRecordHash(record5),
    at: record5.at,
    counties: [
      {
        countyId: 'pine',
        observations: obs('pine', [pineDigest, pineDigest, pineDigest]),
        outcome: 'agreed',
        oddTier: null,
        reason: null,
        agreed: pineDigest,
        totals: pine.totals,
      },
      {
        countyId: 'cedar',
        observations: obs('cedar', [cedarStuffed, cedarDigest, cedarDigest]),
        outcome: 'two_of_three',
        oddTier: 'cedar',
        reason: null,
        agreed: cedarDigest,
        totals: cedar.totals,
      },
      {
        countyId: 'harbor',
        observations: obs('harbor', [harborDigest, harborDigest, harborDigest]),
        outcome: 'agreed',
        oddTier: null,
        reason: null,
        agreed: harborDigest,
        totals: harbor.totals,
      },
    ],
  };
  const signed = signCountBasis(basis, federal);
  const basisHash = countBasisHash(basis);
  const variant = (mutate: (b: CountBasis) => void, signer: TaggedSigner = federal) => {
    const b = structuredClone(basis);
    mutate(b);
    return signCountBasis(b, signer);
  };

  const shareCache = new Map<number, DecryptionShareWire[]>();
  const shares = (i: number): DecryptionShareWire[] => {
    const cached = shareCache.get(i);
    if (cached !== undefined) return cached;
    const key = trusteeKeys[i] as (typeof trusteeKeys)[number];
    const out = basisShareTargets(basis).map((t) =>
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
    shareCache.set(i, out);
    return out;
  };
  const sharesFile = (i: number): TrusteeSharesFile => ({
    format: TRUSTEE_SHARES_FORMAT,
    electionId: ELECTION,
    trusteeId: (trusteeKeys[i] as (typeof trusteeKeys)[number]).trusteeId,
    basisHash,
    shares: shares(i),
    createdAt: at(20),
  });
  const view = (uploaded: readonly number[], over: Partial<CountView> = {}): CountView => ({
    format: COUNT_VIEW_FORMAT,
    electionId: ELECTION,
    state: 'TALLYING',
    basis: signed,
    basisHash,
    basisBoardSeq: 12,
    trustees: trusteeKeys.map((k, i) => ({
      trusteeId: k.trusteeId,
      shares: uploaded.includes(i) ? shares(i) : null,
      uploadedAt: uploaded.includes(i) ? at(21) : null,
      boardSeq: uploaded.includes(i) ? 20 + i : null,
    })),
    refusals: [],
    ...over,
  });

  const everyShare = trusteeKeys.flatMap((_, i) => shares(i));
  const expected = new Map<string, ContestCounts>();
  for (const countyId of ['pine', 'cedar', 'harbor']) {
    expected.set(
      countyId,
      decryptCountyResult({ electionId: ELECTION, manifest, basis, countyId, shares: everyShare }),
    );
  }

  const resultBody = (tierId: string, countyId: string, over: Partial<ResultBody> = {}) => {
    const county = basis.counties.find((c) => c.countyId === countyId);
    const agreed = county?.agreed as SnapshotDigest;
    return {
      format: RESULT_FORMAT,
      electionId: ELECTION,
      countyId,
      tier: tierId,
      basisHash,
      status: 'counted',
      totalsHash: agreed.totalsHash,
      ballotCount: agreed.ballotCount,
      contests: expected.get(countyId) ?? null,
      reason: null,
      ...over,
    } as ResultBody;
  };
  const entry = (body: ResultBody, seq = 40, secretOf?: string): ResultEntryWire => {
    const prevHash = sha256(utf8Encode(`prev-${seq}`));
    const entryHash = computeEntryHash({ prevHash, seq, entryType: 'result', body });
    const secret = secrets.get(secretOf ?? body.tier) as Uint8Array;
    return {
      seq,
      prevHash: bytesToB64u(prevHash),
      entryType: 'result',
      body,
      entryHash: bytesToB64u(entryHash),
      sig: bytesToB64u(signEntryHash(entryHash, secret)),
      createdAt: at(30),
    };
  };
  const tierResults = (
    tierId: string,
    opts: { bodies?: ResultBody[]; over?: Partial<TierResults> } = {},
  ): TierResults => {
    const tier = listTiers(cfg).find((t) => t.id === tierId);
    const bodies =
      opts.bodies ?? scopeOf(cfg, tierId).map((countyId) => resultBody(tierId, countyId));
    return {
      format: RESULTS_FORMAT,
      tier: tierId,
      kind: tier?.kind ?? 'county',
      electionId: ELECTION,
      state: 'TALLYING',
      basis: { status: 'accepted', basisHash, reason: null, detail: null, checks: [] },
      shares: trusteeKeys.map((k) => ({
        trusteeId: k.trusteeId,
        status: 'stored',
        reason: null,
        boardSeq: 30,
      })),
      results: bodies.map((b, i) => entry(b, 40 + i)),
      ...opts.over,
    };
  };

  return {
    cfg,
    federal,
    rogue,
    manifest,
    manifestHash: mHash,
    records,
    detail,
    verification: (count) => verifyFederalDetail(cfg, detail(count)),
    basis,
    signed,
    basisHash,
    variant,
    trusteeIds: trusteeKeys.map((k) => k.trusteeId),
    shares,
    sharesFile,
    view,
    expected,
    digests: { pine: pineDigest, cedar: cedarDigest, cedarStuffed },
    resultBody,
    entry,
    tierResults,
  };
}
