// Signed election fixtures for web tests (built the way web/test/election.test.ts builds its own):
// the repo's test config with a fresh Ed25519 key for every tier, and for any election id a signed
// manifest, signed lifecycle records and the federal detail that carries them. The federal secret
// key stays in memory.
import {
  ElectionDetailSchema,
  listTrustees,
  type ElectionDetail,
  type ElectionRecord,
  type JurisdictionsConfig,
  type OptionLabelRef,
  type SignedElectionRecord,
  type SignedManifest,
  type TierElectionStatus,
} from '@vs/shared';
import { generateTrusteeKey } from '@vs/crypto/ballot';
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
import { cfg as repoCfg } from './helpers.js';

export const OPENS = '2026-12-01T00:00:00.000Z';
export const CLOSES = '2026-12-08T00:00:00.000Z';

/** The repo config with a fresh Ed25519 key for every tier; the federal signer for it. */
export function testConfig(): { cfg: JurisdictionsConfig; federal: TaggedSigner } {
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

/** A signer federal's pinned key does not know (forgeries). */
export function otherSigner(): TaggedSigner {
  return signerFromSecretKey(ed25519Keygen().secretKey);
}

export interface ElectionFixture {
  electionId: string;
  signedManifest: SignedManifest;
  manifestHash: string;
  /** Records 1..count (DRAFT, KEY_CEREMONY, OPEN, CLOSED), signed by `signer`. */
  records(count: number, signer?: TaggedSigner): SignedElectionRecord[];
  /** Federal's detail carrying these records and manifest (null: not finalized). */
  detailWith(recs: SignedElectionRecord[], m?: SignedManifest | null): ElectionDetail;
  /** A county tier's own view that agrees with `recs` (its last record applied). */
  tierStatus(tierId: string, recs: SignedElectionRecord[]): TierElectionStatus;
}

/** Phase 5a: a version 2 manifest (year, the election's name, team names) when `year` is set. */
export interface FixtureOptions {
  year?: number;
  title?: string;
  optionLabels?: OptionLabelRef[];
}

export function electionFixture(
  cfg: JurisdictionsConfig,
  federal: TaggedSigner,
  electionId: string,
  opts: FixtureOptions = {},
): ElectionFixture {
  const trusteeKeys = listTrustees(cfg).map((t) => generateTrusteeKey(electionId, t.id).json);
  const manifest = buildManifest(cfg, {
    electionId,
    opensAt: OPENS,
    closesAt: CLOSES,
    trustees: trusteeKeys,
    ...(opts.year === undefined
      ? {}
      : { year: opts.year, title: opts.title, optionLabels: opts.optionLabels }),
  });
  const signedManifest = signManifest(manifest, federal);
  const mHash = manifestHash(manifest);

  const records = (count: number, signer: TaggedSigner = federal): SignedElectionRecord[] => {
    const out: SignedElectionRecord[] = [];
    let prev: ElectionRecord | null = null;
    for (let i = 1; i <= count; i++) {
      const record = buildElectionRecord({
        electionId,
        prev,
        at: `2026-12-01T00:0${i}:00.000Z`,
        manifestHash: i >= 3 ? mHash : null,
      });
      out.push(signElectionRecord(record, signer));
      prev = record;
    }
    return out;
  };

  const detailWith = (
    recs: SignedElectionRecord[],
    m: SignedManifest | null = signedManifest,
  ): ElectionDetail => {
    const last = recs[recs.length - 1]!.record;
    return ElectionDetailSchema.parse({
      electionId,
      title: manifest.title,
      includeOptional: [],
      state: last.to,
      createdAt: recs[0]!.record.at,
      updatedAt: last.at,
      trustees: trusteeKeys.map((key) => ({ trusteeId: key.trusteeId, key, uploadedAt: OPENS })),
      manifest: m,
      manifestHash: m === null ? null : manifestHash(m.manifest),
      records: recs,
    });
  };

  const tierStatus = (tierId: string, recs: SignedElectionRecord[]): TierElectionStatus => {
    const last = recs[recs.length - 1]!;
    return {
      tier: tierId,
      electionId,
      state: last.record.to,
      manifestHash: last.record.manifestHash,
      lastRecord: last,
      lastRecordBoardSeq: recs.length,
      updatedAt: last.record.at,
    };
  };

  return { electionId, signedManifest, manifestHash: mHash, records, detailWith, tierStatus };
}
