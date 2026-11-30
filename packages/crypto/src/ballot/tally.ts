// Key ceremony (n-of-n, DESIGN 8.2) and threshold-free decryption of aggregates (DESIGN 8.6).
import { smallDiscreteLog } from './dlog.js';
import { ciphertextFromJson, type Ciphertext } from './elgamal.js';
import { TallyError } from './errors.js';
import {
  decodeNonIdentityPoint,
  decodePoint,
  encodePoint,
  IDENTITY_POINT,
  mul,
  mulBase,
  randomScalar,
  type RistrettoPoint,
  type Scalar,
} from './group.js';
import {
  proveDecryptionShare,
  proveKeyPossession,
  verifyDecryptionShareProof,
  verifyKeyPossession,
} from './proofs.js';
import type { CiphertextJson, DecryptionShareJson, Rng, TrusteePublicKeyJson } from './types.js';

export interface TrusteeKeyPair {
  trusteeId: string;
  secret: Scalar;
  publicKey: RistrettoPoint;
  json: TrusteePublicKeyJson;
}

export function generateTrusteeKey(
  electionId: string,
  trusteeId: string,
  rng?: Rng,
): TrusteeKeyPair {
  const secret = randomScalar(rng);
  const publicKey = mulBase(secret);
  const pok = proveKeyPossession(electionId, trusteeId, secret, rng);
  return {
    trusteeId,
    secret,
    publicKey,
    json: { trusteeId, publicKey: encodePoint(publicKey), pok },
  };
}

// Canonical, non-identity, valid proof of knowledge. Never throws.
export function verifyTrusteePublicKey(electionId: string, key: TrusteePublicKeyJson): boolean {
  try {
    if (typeof key !== 'object' || key === null || typeof key.trusteeId !== 'string') return false;
    const K = decodeNonIdentityPoint(key.publicKey);
    return verifyKeyPossession(electionId, key.trusteeId, K, key.pok);
  } catch {
    return false;
  }
}

// K = Σ K_i, accepted only when every K_i proves knowledge of its secret: without the PoK the last
// trustee could publish K_n = K' − Σ K_j and own the whole key (rogue-key attack).
export function combineJointKey(
  electionId: string,
  keys: readonly TrusteePublicKeyJson[],
): RistrettoPoint {
  if (keys.length === 0) throw new TallyError('empty', 'no trustee keys');
  const ids = new Set<string>();
  const encodings = new Set<string>();
  let joint = IDENTITY_POINT;
  for (const key of keys) {
    if (ids.has(key.trusteeId)) {
      throw new TallyError('duplicate_trustee', `trustee ${key.trusteeId} appears twice`);
    }
    ids.add(key.trusteeId);
    if (encodings.has(key.publicKey)) {
      throw new TallyError('duplicate_key', `trustee ${key.trusteeId} reuses a public key`);
    }
    encodings.add(key.publicKey);
    if (!verifyTrusteePublicKey(electionId, key)) {
      throw new TallyError('invalid_pok', `trustee ${key.trusteeId}: invalid key or proof`);
    }
    joint = joint.add(decodeNonIdentityPoint(key.publicKey));
  }
  if (joint.is0()) throw new TallyError('identity_key', 'joint key is the identity');
  return joint;
}

export function computeDecryptionShare(params: {
  electionId: string;
  jointKey: RistrettoPoint;
  trusteeId: string;
  secret: Scalar;
  countyId: string;
  contestId: string;
  optionId: string;
  ciphertext: CiphertextJson;
  rng?: Rng;
}): DecryptionShareJson {
  const { electionId, jointKey, trusteeId, secret, countyId, contestId, optionId, rng } = params;
  const ct = ciphertextFromJson(params.ciphertext);
  const share = mul(ct.alpha, secret);
  const proof = proveDecryptionShare(
    { electionId, jointKey },
    { trusteeId, countyId, contestId, optionId },
    ct,
    secret,
    share,
    rng,
  );
  return { trusteeId, countyId, contestId, optionId, share: encodePoint(share), proof };
}

// Never throws; the ids in `share` must equal `expected`.
export function verifyDecryptionShare(params: {
  electionId: string;
  jointKey: RistrettoPoint;
  trusteePublicKey: RistrettoPoint;
  ciphertext: CiphertextJson;
  share: DecryptionShareJson;
  expected: { trusteeId: string; countyId: string; contestId: string; optionId: string };
}): boolean {
  try {
    const { share, expected } = params;
    if (
      share.trusteeId !== expected.trusteeId ||
      share.countyId !== expected.countyId ||
      share.contestId !== expected.contestId ||
      share.optionId !== expected.optionId
    ) {
      return false;
    }
    if (params.trusteePublicKey.is0()) return false;
    const ct = ciphertextFromJson(params.ciphertext);
    const D = decodePoint(share.share);
    return verifyDecryptionShareProof(
      { electionId: params.electionId, jointKey: params.jointKey },
      expected,
      ct,
      params.trusteePublicKey,
      D,
      share.proof,
    );
  } catch {
    return false;
  }
}

// M = β − Σ D_i = t·G when every D_i = s_i·α.
export function combineShares(
  ciphertext: Ciphertext,
  shares: readonly RistrettoPoint[],
): RistrettoPoint {
  let sum = IDENTITY_POINT;
  for (const d of shares) sum = sum.add(d);
  return ciphertext.beta.subtract(sum);
}

// Baby-step giant-step: smallest t in [0, maxCount] with t·G = M.
export function recoverCount(M: RistrettoPoint, maxCount: number): number {
  return smallDiscreteLog(M, maxCount);
}

// Verifies exactly one valid share per trustee (no missing, extra or duplicate shares), then combines
// them and recovers the count.
export function decryptTally(params: {
  electionId: string;
  jointKey: RistrettoPoint;
  trustees: readonly TrusteePublicKeyJson[];
  ciphertext: CiphertextJson;
  shares: readonly DecryptionShareJson[];
  countyId: string;
  contestId: string;
  optionId: string;
  maxCount: number;
}): number {
  const { electionId, jointKey, trustees, shares, countyId, contestId, optionId, maxCount } =
    params;
  if (!Number.isSafeInteger(maxCount) || maxCount < 0 || maxCount > 0xffff_ffff) {
    throw new TallyError('bad_max_count', 'maxCount must be an integer in 0..2^32-1');
  }
  // Re-checks every trustee PoK and that the caller's joint key really is Σ K_i, so shares are
  // verified against the key ballots were encrypted under.
  const combined = combineJointKey(electionId, trustees);
  if (!combined.equals(jointKey)) {
    throw new TallyError('invalid_share', 'joint key is not the sum of the trustee keys');
  }
  const keyById = new Map<string, RistrettoPoint>();
  for (const t of trustees) keyById.set(t.trusteeId, decodeNonIdentityPoint(t.publicKey));

  const ct = ciphertextFromJson(params.ciphertext);
  const seen = new Set<string>();
  const points: RistrettoPoint[] = [];
  for (const share of shares) {
    const key = keyById.get(share.trusteeId);
    if (key === undefined) {
      throw new TallyError('extra_share', `share from unknown trustee ${share.trusteeId}`);
    }
    if (seen.has(share.trusteeId)) {
      throw new TallyError('extra_share', `second share from trustee ${share.trusteeId}`);
    }
    seen.add(share.trusteeId);
    const ok = verifyDecryptionShare({
      electionId,
      jointKey,
      trusteePublicKey: key,
      ciphertext: params.ciphertext,
      share,
      expected: { trusteeId: share.trusteeId, countyId, contestId, optionId },
    });
    if (!ok) throw new TallyError('invalid_share', `invalid share from trustee ${share.trusteeId}`);
    points.push(decodePoint(share.share));
  }
  for (const t of trustees) {
    if (!seen.has(t.trusteeId)) {
      throw new TallyError('missing_share', `no share from trustee ${t.trusteeId}`);
    }
  }
  return recoverCount(combineShares(ct, points), maxCount);
}
