// Sigma proofs made non-interactive with Fiat–Shamir (DESIGN 8.2, 8.3, 8.6). Provers use fresh
// random nonces; verifiers never throw: any decode failure, non-canonical scalar or failed equation
// is `false`.
import type { Ciphertext } from './elgamal.js';
import {
  BASE_POINT,
  decodePoint,
  decodeScalar,
  encodePoint,
  encodeScalar,
  IDENTITY_POINT,
  mul,
  mulBase,
  mulPublic,
  randomScalar,
  scalarAdd,
  scalarMul,
  scalarSub,
  type RistrettoPoint,
  type Scalar,
} from './group.js';
import { fiatShamirChallenge } from './transcript.js';
import type {
  DecryptionProofJson,
  Rng,
  SchnorrProofJson,
  SumProofJson,
  ZeroOneProofJson,
} from './types.js';

export interface ProofContext {
  electionId: string;
  jointKey: RistrettoPoint;
}
// countyId and alias are bound so a voter cannot copy another voter's ciphertexts and proofs into
// their own ballot (the Helios ballot-replay privacy attack).
export interface SelectionBinding {
  countyId: string;
  alias: string;
  contestId: string;
  optionId: string;
}
export interface ContestBinding {
  countyId: string;
  alias: string;
  contestId: string;
  limit: number; // L = number of selections required
}
export interface ShareBinding {
  trusteeId: string;
  countyId: string;
  contestId: string;
  optionId: string;
}

function assertLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new RangeError('contest limit must be a safe integer >= 0');
  }
}

function sumCts(cts: readonly Ciphertext[]): Ciphertext {
  let alpha = IDENTITY_POINT;
  let beta = IDENTITY_POINT;
  for (const ct of cts) {
    alpha = alpha.add(ct.alpha);
    beta = beta.add(ct.beta);
  }
  return { alpha, beta };
}

// ---- 0-or-1 (disjunctive Chaum–Pedersen) ----------------------------------------------------

function zeroOneChallenge(
  ctx: ProofContext,
  bind: SelectionBinding,
  ct: Ciphertext,
  commitments: readonly RistrettoPoint[],
): Scalar {
  return fiatShamirChallenge({
    tag: 'vs/01/v1',
    electionId: ctx.electionId,
    jointKey: ctx.jointKey,
    context: [bind.countyId, bind.alias, bind.contestId, bind.optionId],
    statement: [ct.alpha, ct.beta],
    commitments,
  });
}

export function proveZeroOne(
  ctx: ProofContext,
  bind: SelectionBinding,
  ct: Ciphertext,
  m: 0 | 1,
  r: Scalar,
  rng?: Rng,
): ZeroOneProofJson {
  if (m !== 0 && m !== 1) throw new RangeError('proveZeroOne: m must be 0 or 1');
  const K = ctx.jointKey;
  const w = randomScalar(rng);
  const cSim = randomScalar(rng);
  const zSim = randomScalar(rng);
  // Simulated branch j = 1 - m: A = z·G − c·α, B = z·K − c·(β − j·G).
  const j = 1 - m;
  const betaJ = j === 1 ? ct.beta.subtract(BASE_POINT) : ct.beta;
  const aSim = mulBase(zSim).subtract(mul(ct.alpha, cSim));
  const bSim = mul(K, zSim).subtract(mul(betaJ, cSim));
  const aReal = mulBase(w);
  const bReal = mul(K, w);
  const [A0, B0, A1, B1] = m === 0 ? [aReal, bReal, aSim, bSim] : [aSim, bSim, aReal, bReal];
  const c = zeroOneChallenge(ctx, bind, ct, [A0, B0, A1, B1]);
  const cReal = scalarSub(c, cSim);
  const zReal = scalarAdd(w, scalarMul(cReal, r));
  const [c0, c1, z0, z1] = m === 0 ? [cReal, cSim, zReal, zSim] : [cSim, cReal, zSim, zReal];
  return {
    a0: encodePoint(A0),
    b0: encodePoint(B0),
    a1: encodePoint(A1),
    b1: encodePoint(B1),
    c0: encodeScalar(c0),
    c1: encodeScalar(c1),
    z0: encodeScalar(z0),
    z1: encodeScalar(z1),
  };
}

export function verifyZeroOne(
  ctx: ProofContext,
  bind: SelectionBinding,
  ct: Ciphertext,
  proof: ZeroOneProofJson,
): boolean {
  try {
    const K = ctx.jointKey;
    const A = [decodePoint(proof.a0), decodePoint(proof.a1)] as const;
    const B = [decodePoint(proof.b0), decodePoint(proof.b1)] as const;
    const c = [decodeScalar(proof.c0), decodeScalar(proof.c1)] as const;
    const z = [decodeScalar(proof.z0), decodeScalar(proof.z1)] as const;
    const challenge = zeroOneChallenge(ctx, bind, ct, [A[0], B[0], A[1], B[1]]);
    if (scalarAdd(c[0], c[1]) !== challenge) return false;
    for (const j of [0, 1] as const) {
      const betaJ = j === 1 ? ct.beta.subtract(BASE_POINT) : ct.beta;
      if (!mulPublic(BASE_POINT, z[j]).equals(A[j].add(mulPublic(ct.alpha, c[j])))) return false;
      if (!mulPublic(K, z[j]).equals(B[j].add(mulPublic(betaJ, c[j])))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// ---- Contest sum (Chaum–Pedersen on the product ciphertext) ---------------------------------

function sumChallenge(
  ctx: ProofContext,
  bind: ContestBinding,
  total: Ciphertext,
  A: RistrettoPoint,
  B: RistrettoPoint,
): Scalar {
  return fiatShamirChallenge({
    tag: 'vs/sum/v1',
    electionId: ctx.electionId,
    jointKey: ctx.jointKey,
    context: [bind.countyId, bind.alias, bind.contestId, String(bind.limit)],
    statement: [total.alpha, total.beta],
    commitments: [A, B],
  });
}

// Proves Σβ − L·G = R·K with Σα = R·G, i.e. the contest's selections encrypt a total of L.
export function proveContestSum(
  ctx: ProofContext,
  bind: ContestBinding,
  cts: readonly Ciphertext[],
  rSum: Scalar,
  rng?: Rng,
): SumProofJson {
  assertLimit(bind.limit);
  const total = sumCts(cts);
  const w = randomScalar(rng);
  const A = mulBase(w);
  const B = mul(ctx.jointKey, w);
  const c = sumChallenge(ctx, bind, total, A, B);
  const z = scalarAdd(w, scalarMul(c, rSum));
  return { a: encodePoint(A), b: encodePoint(B), z: encodeScalar(z) };
}

export function verifyContestSum(
  ctx: ProofContext,
  bind: ContestBinding,
  cts: readonly Ciphertext[],
  proof: SumProofJson,
): boolean {
  try {
    assertLimit(bind.limit);
    const total = sumCts(cts);
    const A = decodePoint(proof.a);
    const B = decodePoint(proof.b);
    const z = decodeScalar(proof.z);
    const c = sumChallenge(ctx, bind, total, A, B);
    const shifted = total.beta.subtract(mulPublic(BASE_POINT, BigInt(bind.limit)));
    if (!mulPublic(BASE_POINT, z).equals(A.add(mulPublic(total.alpha, c)))) return false;
    if (!mulPublic(ctx.jointKey, z).equals(B.add(mulPublic(shifted, c)))) return false;
    return true;
  } catch {
    return false;
  }
}

// ---- Trustee Schnorr proof of knowledge (rogue-key defence, DESIGN 8.2) ---------------------

function pokChallenge(
  electionId: string,
  trusteeId: string,
  K: RistrettoPoint,
  A: RistrettoPoint,
): Scalar {
  return fiatShamirChallenge({
    tag: 'vs/pok/v1',
    electionId,
    jointKey: IDENTITY_POINT,
    context: [trusteeId],
    statement: [K],
    commitments: [A],
  });
}

export function proveKeyPossession(
  electionId: string,
  trusteeId: string,
  secret: Scalar,
  rng?: Rng,
): SchnorrProofJson {
  const K = mulBase(secret);
  if (K.is0()) throw new RangeError('trustee secret must be non-zero');
  const w = randomScalar(rng);
  const A = mulBase(w);
  const c = pokChallenge(electionId, trusteeId, K, A);
  return { a: encodePoint(A), z: encodeScalar(scalarAdd(w, scalarMul(c, secret))) };
}

export function verifyKeyPossession(
  electionId: string,
  trusteeId: string,
  publicKey: RistrettoPoint,
  proof: SchnorrProofJson,
): boolean {
  try {
    if (publicKey.is0()) return false;
    const A = decodePoint(proof.a);
    const z = decodeScalar(proof.z);
    const c = pokChallenge(electionId, trusteeId, publicKey, A);
    return mulPublic(BASE_POINT, z).equals(A.add(mulPublic(publicKey, c)));
  } catch {
    return false;
  }
}

// ---- Decryption share: log_G K_i = log_A D_i (DESIGN 8.6) -----------------------------------

function decChallenge(
  ctx: ProofContext,
  bind: ShareBinding,
  ct: Ciphertext,
  trusteeKey: RistrettoPoint,
  share: RistrettoPoint,
  a: RistrettoPoint,
  b: RistrettoPoint,
): Scalar {
  return fiatShamirChallenge({
    tag: 'vs/dec/v1',
    electionId: ctx.electionId,
    jointKey: ctx.jointKey,
    context: [bind.trusteeId, bind.countyId, bind.contestId, bind.optionId],
    statement: [trusteeKey, ct.alpha, ct.beta, share],
    commitments: [a, b],
  });
}

export function proveDecryptionShare(
  ctx: ProofContext,
  bind: ShareBinding,
  ct: Ciphertext,
  secret: Scalar,
  share: RistrettoPoint,
  rng?: Rng,
): DecryptionProofJson {
  const trusteeKey = mulBase(secret);
  const w = randomScalar(rng);
  const a = mulBase(w);
  const b = mul(ct.alpha, w);
  const c = decChallenge(ctx, bind, ct, trusteeKey, share, a, b);
  return {
    a: encodePoint(a),
    b: encodePoint(b),
    z: encodeScalar(scalarAdd(w, scalarMul(c, secret))),
  };
}

export function verifyDecryptionShareProof(
  ctx: ProofContext,
  bind: ShareBinding,
  ct: Ciphertext,
  trusteeKey: RistrettoPoint,
  share: RistrettoPoint,
  proof: DecryptionProofJson,
): boolean {
  try {
    const a = decodePoint(proof.a);
    const b = decodePoint(proof.b);
    const z = decodeScalar(proof.z);
    const c = decChallenge(ctx, bind, ct, trusteeKey, share, a, b);
    if (!mulPublic(BASE_POINT, z).equals(a.add(mulPublic(trusteeKey, c)))) return false;
    if (!mulPublic(ct.alpha, z).equals(b.add(mulPublic(share, c)))) return false;
    return true;
  } catch {
    return false;
  }
}
