// The federal-signed election manifest (DESIGN 7 step 3, 8.2, 9): what a verifier expects from
// config, how federal builds and signs it, and the full verification every tier, the browser and
// the trustee CLI run against the federal key pinned in config. Browser-safe: no Node APIs.
import {
  ConfigError,
  countyContestIds,
  ElectionManifestSchema,
  labelledBallotContests,
  listCountyIds,
  listTiers,
  listTrustees,
  matchTemplateContests,
  SignedManifestSchema,
  templateContests,
  type BallotTemplateContest,
  type ElectionManifest,
  type JurisdictionsConfig,
  type ManifestBallotStyle,
  type ManifestContest,
  type OptionLabelRef,
  type OptionRef,
  type SignedManifest,
  type TierPublicKey,
  type TrusteePublicKeyWire,
} from '@vs/shared';
import { combineJointKey, encodePoint, TallyError } from '../ballot/index.js';
import {
  b64uToBytes,
  bytesToB64u,
  canonicalize,
  canonicalizeToBytes,
  SIG_TAGS,
  verifyTagged,
} from '../ledger/index.js';
import { manifestHash } from './hashes.js';
import type { TaggedSigner } from './signer.js';

export type ManifestErrorCode =
  | 'config_incomplete' // a tier public key in config is null
  | 'trustees_mismatch' // trustee ids are not exactly the configured ones
  | 'invalid_trustee_key' // combineJointKey refused a key (PoK, duplicate, identity)
  | 'unknown_optional_option' // includeOptional names something the template cannot include
  | 'invalid_labels' // optionLabels name an option not on the ballot, or two labels repeat
  | 'invalid_manifest'; // the result does not parse (e.g. opensAt >= closesAt)

export class ManifestError extends Error {
  readonly code: ManifestErrorCode;

  constructor(code: ManifestErrorCode, message?: string) {
    super(message ?? code);
    this.code = code;
    this.name = 'ManifestError';
  }
}

/** Everything a verifier expects, derived from config only. */
export interface ManifestExpectations {
  electionId: string;
  federalPublicKey: string; // cfg.federal.publicKey: the pinned key
  title: string; // cfg.ballotTemplate.title
  template: readonly BallotTemplateContest[]; // cfg.ballotTemplate.contests (optional flags kept)
  ballotStyles: ManifestBallotStyle[]; // one per county, listCountyIds order, contestIds = countyContestIds
  trusteeIds: string[]; // cfg.trustees ids, config order (n-of-n)
  tierPublicKeys: TierPublicKey[]; // listTiers(cfg) order: { tierId, publicKey }
}

/** Throws ConfigError if cfg.federal.publicKey or any tier publicKey is null. */
export function manifestExpectations(
  cfg: JurisdictionsConfig,
  electionId: string,
): ManifestExpectations {
  const federalPublicKey = cfg.federal.publicKey;
  if (federalPublicKey === null) throw new ConfigError('config has no federal public key');
  const tiers = listTiers(cfg);
  const tierPublicKeys = tiers.map((t): TierPublicKey => {
    if (t.publicKey === null) throw new ConfigError(`config has no public key for tier ${t.id}`);
    return { tierId: t.id, publicKey: t.publicKey };
  });
  return {
    electionId,
    federalPublicKey,
    title: cfg.ballotTemplate.title,
    template: cfg.ballotTemplate.contests.map((c) => ({
      ...c,
      options: c.options.map((o) => ({ ...o })),
    })),
    ballotStyles: listCountyIds(cfg).map((c) => ({
      styleId: c,
      countyId: c,
      contestIds: countyContestIds(cfg, c),
    })),
    trusteeIds: listTrustees(cfg).map((t) => t.id),
    tierPublicKeys,
  };
}

function issuesText(error: {
  issues: readonly { path: PropertyKey[]; message: string }[];
}): string {
  return error.issues
    .map((i) => `${i.path.length > 0 ? i.path.map(String).join('.') : '(root)'}: ${i.message}`)
    .join('; ');
}

/**
 * The manifest federal signs (D§7 step 3). Throws ManifestError. `trustees` may come in any order;
 * the manifest lists them in config.trustees order, as { trusteeId, publicKey, pok } copies. The
 * contests are the ballot template with exactly the `includeOptional` optional options kept.
 * Without `year`: a version 1 manifest (template title and labels; `title` or `optionLabels` then
 * throw invalid_manifest). With `year` (Phase 5a): version 2, carrying the year, `title` (default
 * the template's) and the labels with `optionLabels` applied (problems: invalid_labels).
 */
export function buildManifest(
  cfg: JurisdictionsConfig,
  input: {
    electionId: string;
    opensAt: string;
    closesAt: string;
    trustees: readonly TrusteePublicKeyWire[];
    includeOptional?: readonly OptionRef[]; // default []
    year?: number; // set: version 2
    title?: string; // version 2 only; default cfg.ballotTemplate.title
    optionLabels?: readonly OptionLabelRef[]; // version 2 only; default: the template's labels
  },
): ElectionManifest {
  const v2 = input.year !== undefined;
  if (!v2 && (input.title !== undefined || input.optionLabels !== undefined)) {
    throw new ManifestError(
      'invalid_manifest',
      'a title or option labels need a year (a version 2 manifest)',
    );
  }
  let exp: ManifestExpectations;
  try {
    exp = manifestExpectations(cfg, input.electionId);
  } catch (error) {
    if (error instanceof ConfigError) throw new ManifestError('config_incomplete', error.message);
    throw error;
  }

  let contests: ManifestContest[];
  try {
    if (v2) {
      const labelled = labelledBallotContests(
        exp.template,
        input.includeOptional ?? [],
        input.optionLabels ?? [],
      );
      if (!labelled.ok) throw new ManifestError('invalid_labels', labelled.detail);
      contests = labelled.contests;
    } else {
      contests = templateContests(exp.template, input.includeOptional ?? []);
    }
  } catch (error) {
    if (error instanceof ConfigError) {
      throw new ManifestError('unknown_optional_option', error.message);
    }
    throw error;
  }

  const expected = new Set(exp.trusteeIds);
  const seen = new Set<string>();
  const duplicate: string[] = [];
  const unexpected: string[] = [];
  for (const t of input.trustees) {
    if (seen.has(t.trusteeId)) duplicate.push(t.trusteeId);
    else if (!expected.has(t.trusteeId)) unexpected.push(t.trusteeId);
    seen.add(t.trusteeId);
  }
  const missing = exp.trusteeIds.filter((id) => !seen.has(id));
  if (missing.length > 0 || unexpected.length > 0 || duplicate.length > 0) {
    const parts: string[] = [];
    if (missing.length > 0) parts.push(`missing: ${missing.join(', ')}`);
    if (unexpected.length > 0) parts.push(`unexpected: ${unexpected.join(', ')}`);
    if (duplicate.length > 0) parts.push(`duplicate: ${duplicate.join(', ')}`);
    throw new ManifestError('trustees_mismatch', parts.join('; '));
  }

  const byId = new Map(input.trustees.map((t) => [t.trusteeId, t]));
  const trustees = exp.trusteeIds.map((id) => {
    const t = byId.get(id)!;
    return { trusteeId: t.trusteeId, publicKey: t.publicKey, pok: { a: t.pok.a, z: t.pok.z } };
  });

  let jointKey: string;
  try {
    jointKey = encodePoint(combineJointKey(input.electionId, trustees));
  } catch (error) {
    if (error instanceof TallyError) {
      throw new ManifestError('invalid_trustee_key', `${error.code}: ${error.message}`);
    }
    throw error;
  }

  const parsed = ElectionManifestSchema.safeParse({
    version: v2 ? 2 : 1,
    electionId: input.electionId,
    title: v2 ? (input.title ?? exp.title) : exp.title,
    ...(v2 ? { year: input.year } : {}),
    opensAt: input.opensAt,
    closesAt: input.closesAt,
    contests,
    ballotStyles: exp.ballotStyles,
    trustees,
    jointKey,
    tierPublicKeys: exp.tierPublicKeys,
  });
  if (!parsed.success) throw new ManifestError('invalid_manifest', issuesText(parsed.error));
  return parsed.data;
}

/** { manifest, signature: b64u(signer.sign(SIG_TAGS.manifest, canonicalizeToBytes(manifest))) } */
export function signManifest(manifest: ElectionManifest, signer: TaggedSigner): SignedManifest {
  return {
    manifest,
    signature: bytesToB64u(signer.sign(SIG_TAGS.manifest, canonicalizeToBytes(manifest))),
  };
}

export type ManifestRejectReason =
  | 'malformed'
  | 'bad_signature'
  | 'wrong_election'
  | 'title_mismatch'
  | 'contests_mismatch'
  | 'ballot_styles_mismatch'
  | 'tier_keys_mismatch'
  | 'trustees_mismatch'
  | 'invalid_trustee_key'
  | 'joint_key_mismatch';

export type ManifestCheck =
  | { ok: true; signed: SignedManifest; manifest: ElectionManifest; manifestHash: string }
  | { ok: false; reason: ManifestRejectReason; detail: string };

function sameJson(a: unknown, b: unknown): boolean {
  try {
    return canonicalize(a) === canonicalize(b);
  } catch {
    return false;
  }
}

export type ManifestSignatureCheck =
  | { ok: true; signed: SignedManifest; manifest: ElectionManifest; manifestHash: string }
  | { ok: false; reason: 'malformed' | 'bad_signature'; detail: string };

/**
 * Shape + signature only, no config checks: did federal really sign this manifest? A follower
 * runs it before calling a differing manifest equivocation (only two statements that BOTH carry
 * federal's signature prove federal equivocated). Never throws.
 */
export function verifyManifestSignature(
  signed: unknown,
  federalPublicKey: string,
): ManifestSignatureCheck {
  try {
    const parsed = SignedManifestSchema.safeParse(signed);
    if (!parsed.success) {
      return { ok: false, reason: 'malformed', detail: issuesText(parsed.error) };
    }
    const value = parsed.data;
    let signatureOk: boolean;
    try {
      signatureOk = verifyTagged(
        SIG_TAGS.manifest,
        canonicalizeToBytes(value.manifest),
        b64uToBytes(value.signature, 64),
        b64uToBytes(federalPublicKey, 32),
      );
    } catch {
      signatureOk = false;
    }
    if (!signatureOk) {
      return {
        ok: false,
        reason: 'bad_signature',
        detail: 'the manifest signature does not verify under the pinned federal key',
      };
    }
    return {
      ok: true,
      signed: value,
      manifest: value.manifest,
      manifestHash: manifestHash(value.manifest),
    };
  } catch (error) {
    return {
      ok: false,
      reason: 'malformed',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Full verification (D§7: every tier and the browser). Never throws. */
export function verifySignedManifest(
  signed: unknown,
  expected: ManifestExpectations,
): ManifestCheck {
  try {
    const sig = verifyManifestSignature(signed, expected.federalPublicKey);
    if (!sig.ok) return sig;
    const value = sig.signed;
    const manifest = value.manifest;

    if (manifest.electionId !== expected.electionId) {
      return {
        ok: false,
        reason: 'wrong_election',
        detail: `manifest is for election ${manifest.electionId}, expected ${expected.electionId}`,
      };
    }
    // Version 1: title and labels pinned to config. Version 2 (Phase 5a): the election's own name
    // and team names, bounded by the schema; the contest structure is still pinned.
    if (manifest.version === 1 && !sameJson(manifest.title, expected.title)) {
      return { ok: false, reason: 'title_mismatch', detail: 'the title differs from config' };
    }
    const contestsMatch = matchTemplateContests(expected.template, manifest.contests, {
      labels: manifest.version === 2 ? 'free' : 'template',
    });
    if (!contestsMatch.ok) {
      return { ok: false, reason: 'contests_mismatch', detail: contestsMatch.detail };
    }
    if (!sameJson(manifest.ballotStyles, expected.ballotStyles)) {
      return {
        ok: false,
        reason: 'ballot_styles_mismatch',
        detail: 'the ballot styles differ from config',
      };
    }
    if (!sameJson(manifest.tierPublicKeys, expected.tierPublicKeys)) {
      return {
        ok: false,
        reason: 'tier_keys_mismatch',
        detail: 'the tier public keys differ from config',
      };
    }
    const ids = manifest.trustees.map((t) => t.trusteeId);
    if (!sameJson(ids, expected.trusteeIds)) {
      return {
        ok: false,
        reason: 'trustees_mismatch',
        detail: `trustees [${ids.join(', ')}], expected [${expected.trusteeIds.join(', ')}]`,
      };
    }

    let joint: string;
    try {
      joint = encodePoint(combineJointKey(manifest.electionId, manifest.trustees));
    } catch (error) {
      const detail =
        error instanceof TallyError
          ? `${error.code}: ${error.message}`
          : error instanceof Error
            ? error.message
            : String(error);
      return { ok: false, reason: 'invalid_trustee_key', detail };
    }
    if (joint !== manifest.jointKey) {
      return {
        ok: false,
        reason: 'joint_key_mismatch',
        detail: 'the joint key is not the sum of the trustee keys',
      };
    }

    return sig;
  } catch (error) {
    // Defensive: nothing above should throw, but a verifier must never crash its caller.
    return {
      ok: false,
      reason: 'malformed',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}
