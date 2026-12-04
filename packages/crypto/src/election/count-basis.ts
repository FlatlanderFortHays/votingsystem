// Federal's signed count basis (Phase 5b, DESIGN 8.6, 12): for each county of the manifest what
// federal saw at the county, its state and itself when it started the count, the two-of-three
// outcome and the agreed sealed totals. Federal signs it under 'vs/sig/count-basis/v1' in the
// transaction that applies record 5 (CLOSED -> TALLYING); federal itself, every state and county,
// the trustee CLI, the simulator and the browser verify it with checkCountBasis. Also here: the
// share targets the basis defines, the all-or-nothing check of one trustee's shares, a county's
// decryption and the check of one tier's signed result entry. Browser-safe: no Node APIs.
import {
  ballotStyleSpecFromManifest,
  decideCountyOutcome,
  digestsEqual,
  ResultEntryWireSchema,
  SignedCountBasisSchema,
  stateOfCounty,
  totalsFitStyle,
  type CountBasis,
  type ContestCounts,
  type DecryptionShareWire,
  type ElectionManifest,
  type ElectionRecord,
  type JurisdictionsConfig,
  type ResultBody,
  type SignedCountBasis,
} from '@vs/shared';
import {
  decodeNonIdentityPoint,
  decryptTally,
  verifyDecryptionShare,
  type CiphertextJson,
} from '../ballot/index.js';
import {
  b64uToBytes,
  bytesToB64u,
  canonicalizeToBytes,
  concatBytes,
  lpUtf8,
  sha256,
  SIG_TAGS,
  totalsJsonHash,
  verifyBoardEntry,
  verifyTagged,
} from '../ledger/index.js';
import type { TaggedSigner } from './signer.js';

export const COUNT_BASIS_HASH_TAG = 'vs/count-basis/v1';

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function issuesText(error: {
  issues: readonly { path: PropertyKey[]; message: string }[];
}): string {
  return error.issues
    .map((i) => `${i.path.length > 0 ? i.path.map(String).join('.') : '(root)'}: ${i.message}`)
    .join('; ');
}

/** b64u(SHA-256(lpUtf8(COUNT_BASIS_HASH_TAG) || JCS(basis))): 43 chars. */
export function countBasisHash(basis: CountBasis): string {
  return bytesToB64u(sha256(concatBytes(lpUtf8(COUNT_BASIS_HASH_TAG), canonicalizeToBytes(basis))));
}

/** { basis, signature: b64u(signer.sign(SIG_TAGS.countBasis, JCS(basis))) } */
export function signCountBasis(basis: CountBasis, signer: TaggedSigner): SignedCountBasis {
  return {
    basis,
    signature: bytesToB64u(signer.sign(SIG_TAGS.countBasis, canonicalizeToBytes(basis))),
  };
}

export type CountBasisSignatureCheck =
  | { ok: true; signed: SignedCountBasis; basis: CountBasis; basisHash: string }
  | { ok: false; reason: 'malformed' | 'bad_signature'; detail: string };

/** Shape + signature under the pinned federal key. Never throws. */
export function verifyCountBasisSignature(
  signed: unknown,
  federalPublicKey: string,
): CountBasisSignatureCheck {
  try {
    const parsed = SignedCountBasisSchema.safeParse(signed);
    if (!parsed.success)
      return { ok: false, reason: 'malformed', detail: issuesText(parsed.error) };
    const value = parsed.data;
    let signatureOk: boolean;
    try {
      signatureOk = verifyTagged(
        SIG_TAGS.countBasis,
        canonicalizeToBytes(value.basis),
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
        detail: 'the count basis signature does not verify under the pinned federal key',
      };
    }
    return { ok: true, signed: value, basis: value.basis, basisHash: countBasisHash(value.basis) };
  } catch (error) {
    return { ok: false, reason: 'malformed', detail: describe(error) };
  }
}

export type CountBasisRejectReason =
  | 'malformed'
  | 'bad_signature'
  | 'wrong_election'
  | 'manifest_mismatch'
  | 'record_mismatch'
  | 'counties_mismatch'
  | 'observations_mismatch'
  | 'outcome_mismatch'
  | 'totals_mismatch';
export type CountBasisCheck =
  | { ok: true; signed: SignedCountBasis; basis: CountBasis; basisHash: string }
  | { ok: false; reason: CountBasisRejectReason; countyId: string | null; detail: string };

/**
 * Full verification (federal's own output, every follower, the trustee CLI, the simulator, the
 * browser). In order, first failure wins:
 * 1. verifyCountBasisSignature;
 * 2. basis.electionId === electionId (wrong_election);
 * 3. basis.manifestHash === manifestHash (manifest_mismatch);
 * 4. tallyingRecord is seq 5, CLOSED -> TALLYING, of this election, its manifestHash ===
 *    manifestHash; basis.tallyingRecordHash === tallyingRecord.recordHash; basis.at ===
 *    tallyingRecord.record.at (record_mismatch);
 * 5. basis.counties' ids are exactly manifest.ballotStyles' countyIds in manifest order
 *    (counties_mismatch);
 * 6. per county: observations' tiers are [countyId, the county's state id (cfg), cfg.federal.id]
 *    (observations_mismatch);
 * 7. per county: d = decideCountyOutcome(observations). If basis outcome ∈ {agreed, two_of_three}:
 *    outcome, oddTier equal d's and digestsEqual(agreed, d.agreed). If basis outcome is withheld:
 *    either d.outcome is withheld and reason === d.reason, or d.outcome ∈ {agreed, two_of_three}
 *    and reason is totals_malformed, or totals_unavailable while federal's own observation is not
 *    the agreed digest (federal agreeing held the totals itself) (outcome_mismatch);
 * 8. per non-withheld county: b64u(totalsJsonHash(totals)) === agreed.totalsHash and
 *    totalsFitStyle(totals, manifest, countyId, agreed.ballotCount) (totals_mismatch).
 * Never throws.
 */
export function checkCountBasis(
  signed: unknown,
  input: {
    cfg: JurisdictionsConfig;
    federalPublicKey: string;
    electionId: string;
    manifest: ElectionManifest; // already verified by the caller
    manifestHash: string;
    tallyingRecord: { record: ElectionRecord; recordHash: string }; // verified record 5
  },
): CountBasisCheck {
  try {
    const sig = verifyCountBasisSignature(signed, input.federalPublicKey);
    if (!sig.ok) return { ok: false, reason: sig.reason, countyId: null, detail: sig.detail };
    const { basis } = sig;
    const fail = (
      reason: CountBasisRejectReason,
      countyId: string | null,
      detail: string,
    ): CountBasisCheck => ({ ok: false, reason, countyId, detail });

    if (basis.electionId !== input.electionId) {
      return fail('wrong_election', null, `the basis is for election ${basis.electionId}`);
    }
    if (basis.manifestHash !== input.manifestHash) {
      return fail('manifest_mismatch', null, 'the basis binds another manifest');
    }
    const { record, recordHash } = input.tallyingRecord;
    if (
      record.seq !== 5 ||
      record.from !== 'CLOSED' ||
      record.to !== 'TALLYING' ||
      record.electionId !== input.electionId ||
      record.manifestHash !== input.manifestHash
    ) {
      return fail('record_mismatch', null, "the given record is not this election's record 5");
    }
    if (basis.tallyingRecordHash !== recordHash) {
      return fail('record_mismatch', null, 'the basis binds another record 5');
    }
    if (basis.at !== record.at) {
      return fail('record_mismatch', null, "the basis time is not record 5's time");
    }

    const expectedCounties = input.manifest.ballotStyles.map((s) => s.countyId);
    const gotCounties = basis.counties.map((c) => c.countyId);
    if (
      expectedCounties.length !== gotCounties.length ||
      expectedCounties.some((id, i) => gotCounties[i] !== id)
    ) {
      return fail(
        'counties_mismatch',
        null,
        "the basis counties are not the manifest ballot styles' counties in manifest order",
      );
    }

    for (const county of basis.counties) {
      let stateId: string;
      try {
        stateId = stateOfCounty(input.cfg, county.countyId);
      } catch {
        return fail('observations_mismatch', county.countyId, 'the county is not in the config');
      }
      const expectedTiers = [county.countyId, stateId, input.cfg.federal.id];
      if (county.observations.some((o, i) => o.tier !== expectedTiers[i])) {
        return fail(
          'observations_mismatch',
          county.countyId,
          'the observations are not of the county, its state and federal',
        );
      }
    }

    for (const county of basis.counties) {
      const d = decideCountyOutcome(county.observations);
      if (county.outcome === 'withheld') {
        // totals_unavailable claims federal could get no copy of the agreed totals. When federal's
        // own observation is the agreed digest, federal held that copy itself (its own rows hash to
        // the agreed totalsHash, and start-count re-checks its own digest in the record 5
        // transaction), so an honest federal can never sign that combination: a basis that does is
        // federal silently dropping a county (Phase 5b review F1).
        const federalObs = county.observations[2];
        const federalHeldAgreed =
          d.agreed !== null &&
          federalObs.status === 'ok' &&
          federalObs.digest !== null &&
          digestsEqual(federalObs.digest, d.agreed);
        const fits =
          d.outcome === 'withheld'
            ? county.reason === d.reason
            : county.reason === 'totals_malformed' ||
              (county.reason === 'totals_unavailable' && !federalHeldAgreed);
        if (!fits) {
          return fail(
            'outcome_mismatch',
            county.countyId,
            `withheld (${String(county.reason)}) does not follow from the observations (${d.outcome})`,
          );
        }
      } else if (
        county.outcome !== d.outcome ||
        county.oddTier !== d.oddTier ||
        county.agreed === null ||
        d.agreed === null ||
        !digestsEqual(county.agreed, d.agreed)
      ) {
        return fail(
          'outcome_mismatch',
          county.countyId,
          `${county.outcome} does not follow from the observations (${d.outcome})`,
        );
      }
    }

    for (const county of basis.counties) {
      if (county.outcome === 'withheld') continue;
      const { agreed, totals } = county;
      if (agreed === null || totals === null) {
        return fail('totals_mismatch', county.countyId, 'no agreed totals');
      }
      if (bytesToB64u(totalsJsonHash(totals)) !== agreed.totalsHash) {
        return fail(
          'totals_mismatch',
          county.countyId,
          'the totals do not hash to the agreed hash',
        );
      }
      if (!totalsFitStyle(totals, input.manifest, county.countyId, agreed.ballotCount)) {
        return fail('totals_mismatch', county.countyId, 'the totals do not fit the ballot style');
      }
    }
    return { ok: true, signed: sig.signed, basis, basisHash: sig.basisHash };
  } catch (error) {
    return { ok: false, reason: 'malformed', countyId: null, detail: describe(error) };
  }
}

export interface ShareTarget {
  countyId: string;
  contestId: string;
  optionId: string;
  ciphertext: CiphertextJson; // { alpha, beta } of the agreed totals row
}

/** Every totals row of every non-withheld county (basis county order, totals order), optionally
 *  only for `countyIds`. */
export function basisShareTargets(basis: CountBasis, countyIds?: readonly string[]): ShareTarget[] {
  const scope = countyIds === undefined ? null : new Set(countyIds);
  const out: ShareTarget[] = [];
  for (const county of basis.counties) {
    if (county.outcome === 'withheld' || county.totals === null) continue;
    if (scope !== null && !scope.has(county.countyId)) continue;
    for (const contest of county.totals.contests) {
      for (const option of contest.options) {
        out.push({
          countyId: county.countyId,
          contestId: contest.contestId,
          optionId: option.optionId,
          ciphertext: { alpha: option.alpha, beta: option.beta },
        });
      }
    }
  }
  return out;
}

export type TrusteeSharesCheck =
  | { ok: true; shares: number }
  | {
      ok: false;
      reason: 'unknown_trustee' | 'wrong_trustee' | 'shares_incomplete' | 'invalid_share';
      countyId: string | null;
      contestId: string | null;
      optionId: string | null;
      detail: string;
    };

const targetKey = (t: { countyId: string; contestId: string; optionId: string }): string =>
  `${t.countyId}\u0000${t.contestId}\u0000${t.optionId}`;

/**
 * All-or-nothing check of one trustee's shares against the basis, for `countyIds` (default: every
 * county). unknown_trustee: trusteeId is not a manifest trustee. wrong_trustee: a share names another
 * trustee. shares_incomplete: a target in scope has no share, or a share in scope is not a target or
 * repeats one (shares for counties outside `countyIds` are ignored; without `countyIds` every share
 * is in scope). invalid_share: the first target (target order) whose share fails
 * verifyDecryptionShare (jointKey = manifest.jointKey, trustee key = the manifest's key of
 * trusteeId, ciphertext = the target's). Never throws.
 */
export function verifyTrusteeShares(input: {
  electionId: string;
  manifest: ElectionManifest;
  basis: CountBasis;
  trusteeId: string;
  shares: readonly DecryptionShareWire[];
  countyIds?: readonly string[];
}): TrusteeSharesCheck {
  const refuse = (
    reason: 'unknown_trustee' | 'wrong_trustee' | 'shares_incomplete' | 'invalid_share',
    at: { countyId: string; contestId: string; optionId: string } | null,
    detail: string,
  ): TrusteeSharesCheck => ({
    ok: false,
    reason,
    countyId: at?.countyId ?? null,
    contestId: at?.contestId ?? null,
    optionId: at?.optionId ?? null,
    detail,
  });
  try {
    const trustee = input.manifest.trustees.find((t) => t.trusteeId === input.trusteeId);
    if (trustee === undefined) {
      return refuse('unknown_trustee', null, `${input.trusteeId} is not a manifest trustee`);
    }
    for (const share of input.shares) {
      if (share.trusteeId !== input.trusteeId) {
        return refuse('wrong_trustee', share, `a share names trustee ${share.trusteeId}`);
      }
    }
    const scope = input.countyIds === undefined ? null : new Set(input.countyIds);
    const targets = basisShareTargets(input.basis, input.countyIds);
    const targetKeys = new Set(targets.map(targetKey));
    const byKey = new Map<string, DecryptionShareWire>();
    for (const share of input.shares) {
      if (scope !== null && !scope.has(share.countyId)) continue;
      const key = targetKey(share);
      if (!targetKeys.has(key)) {
        return refuse('shares_incomplete', share, 'a share is not for a target of the basis');
      }
      if (byKey.has(key)) return refuse('shares_incomplete', share, 'a target has two shares');
      byKey.set(key, share);
    }
    for (const target of targets) {
      if (!byKey.has(targetKey(target))) {
        return refuse('shares_incomplete', target, 'a target of the basis has no share');
      }
    }
    let jointKey: ReturnType<typeof decodeNonIdentityPoint>;
    let trusteeKey: ReturnType<typeof decodeNonIdentityPoint>;
    try {
      jointKey = decodeNonIdentityPoint(input.manifest.jointKey);
      trusteeKey = decodeNonIdentityPoint(trustee.publicKey);
    } catch {
      return refuse('invalid_share', targets[0] ?? null, 'the manifest keys do not decode');
    }
    for (const target of targets) {
      const share = byKey.get(targetKey(target)) as DecryptionShareWire;
      const ok = verifyDecryptionShare({
        electionId: input.electionId,
        jointKey,
        trusteePublicKey: trusteeKey,
        ciphertext: target.ciphertext,
        share,
        expected: {
          trusteeId: input.trusteeId,
          countyId: target.countyId,
          contestId: target.contestId,
          optionId: target.optionId,
        },
      });
      if (!ok) {
        return refuse(
          'invalid_share',
          target,
          `the share's proof does not verify for ${target.countyId}/${target.contestId}/${target.optionId}`,
        );
      }
    }
    return { ok: true, shares: targets.length };
  } catch (error) {
    return refuse('invalid_share', null, describe(error));
  }
}

/**
 * The county's counts: for each contest of its ballot style (manifest order) and each option
 * (manifest order): 0 when the agreed totals are empty (0 ballots); otherwise decryptTally over the
 * target's ciphertext with every manifest trustee's share for it (maxCount = agreed.ballotCount).
 * Throws TallyError (missing/extra/invalid share) or RangeError (withheld county).
 */
export function decryptCountyResult(input: {
  electionId: string;
  manifest: ElectionManifest;
  basis: CountBasis;
  countyId: string;
  shares: readonly DecryptionShareWire[]; // every trustee's shares for this county (others ignored)
}): ContestCounts {
  const county = input.basis.counties.find((c) => c.countyId === input.countyId);
  if (county === undefined) throw new RangeError(`the basis has no county ${input.countyId}`);
  if (county.outcome === 'withheld' || county.totals === null || county.agreed === null) {
    throw new RangeError(`the basis withheld county ${input.countyId}`);
  }
  const { totals, agreed } = county;
  const style = ballotStyleSpecFromManifest(input.manifest, input.countyId);
  const empty = totals.contests.length === 0;
  const jointKey = empty ? null : decodeNonIdentityPoint(input.manifest.jointKey);
  const out: ContestCounts = [];
  for (const contest of style.contests) {
    const options: { optionId: string; count: number }[] = [];
    for (const optionId of contest.options) {
      if (empty || jointKey === null) {
        options.push({ optionId, count: 0 });
        continue;
      }
      const row = totals.contests
        .find((c) => c.contestId === contest.contestId)
        ?.options.find((o) => o.optionId === optionId);
      if (row === undefined) {
        throw new RangeError(
          `the agreed totals of ${input.countyId} have no row ${contest.contestId}/${optionId}`,
        );
      }
      const count = decryptTally({
        electionId: input.electionId,
        jointKey,
        trustees: input.manifest.trustees,
        ciphertext: { alpha: row.alpha, beta: row.beta },
        shares: input.shares.filter(
          (s) =>
            s.countyId === input.countyId &&
            s.contestId === contest.contestId &&
            s.optionId === optionId,
        ),
        countyId: input.countyId,
        contestId: contest.contestId,
        optionId,
        maxCount: agreed.ballotCount,
      });
      options.push({ optionId, count });
    }
    out.push({ contestId: contest.contestId, options });
  }
  return out;
}

export type ResultEntryCheck =
  | { ok: true; body: ResultBody }
  | {
      ok: false;
      reason:
        | 'malformed'
        | 'bad_signature'
        | 'wrong_tier'
        | 'wrong_election'
        | 'wrong_basis'
        | 'out_of_scope';
      detail: string;
    };

/** ResultEntryWireSchema, verifyBoardEntry under tierPublicKey, body.tier === tierId,
 *  body.electionId === electionId, body.basisHash === basisHash, body.countyId ∈ countyIds.
 *  Never throws. */
export function verifyResultEntry(
  entry: unknown,
  input: {
    tierId: string;
    tierPublicKey: string;
    electionId: string;
    basisHash: string;
    countyIds: readonly string[];
  },
): ResultEntryCheck {
  try {
    const parsed = ResultEntryWireSchema.safeParse(entry);
    if (!parsed.success)
      return { ok: false, reason: 'malformed', detail: issuesText(parsed.error) };
    const e = parsed.data;
    if (!verifyBoardEntry(e, input.tierPublicKey)) {
      return {
        ok: false,
        reason: 'bad_signature',
        detail: `result entry ${e.seq} does not verify under the key of ${input.tierId}`,
      };
    }
    const body = e.body;
    if (body.tier !== input.tierId) {
      return { ok: false, reason: 'wrong_tier', detail: `the result is signed for ${body.tier}` };
    }
    if (body.electionId !== input.electionId) {
      return { ok: false, reason: 'wrong_election', detail: 'the result is of another election' };
    }
    if (body.basisHash !== input.basisHash) {
      return { ok: false, reason: 'wrong_basis', detail: 'the result names another count basis' };
    }
    if (!input.countyIds.includes(body.countyId)) {
      return {
        ok: false,
        reason: 'out_of_scope',
        detail: `${body.countyId} is not a county of ${input.tierId}`,
      };
    }
    return { ok: true, body };
  } catch (error) {
    return { ok: false, reason: 'malformed', detail: describe(error) };
  }
}
