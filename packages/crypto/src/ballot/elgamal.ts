// Exponential ElGamal over ristretto255 (DESIGN 8.3): α = r·G, β = m·G + r·K. Additively
// homomorphic, so sealed running totals are sums of ballot ciphertexts (DESIGN 11.1).
import { smallDiscreteLog } from './dlog.js';
import {
  BASE_POINT,
  decodePoint,
  encodePoint,
  GROUP_ORDER,
  IDENTITY_POINT,
  mul,
  mulBase,
  pointFromBytes,
  pointToBytes,
  type RistrettoPoint,
  type Scalar,
} from './group.js';
import type { CiphertextJson } from './types.js';

export type Ciphertext = { alpha: RistrettoPoint; beta: RistrettoPoint };

// The empty running total: (identity, identity).
export const ZERO_CIPHERTEXT: Ciphertext = Object.freeze({
  alpha: IDENTITY_POINT,
  beta: IDENTITY_POINT,
});

export function encryptExp(jointKey: RistrettoPoint, m: number, r: Scalar): Ciphertext {
  if (!Number.isSafeInteger(m) || m < 0 || BigInt(m) + 1n >= GROUP_ORDER) {
    throw new RangeError('encryptExp: m must be a safe integer >= 0');
  }
  // m·G computed as (m+1)·G − G so the constant-time multiply never sees 0: no branch on the vote.
  const mG = mulBase(BigInt(m) + 1n).subtract(BASE_POINT);
  return { alpha: mulBase(r), beta: mG.add(mul(jointKey, r)) };
}

export function addCiphertexts(a: Ciphertext, b: Ciphertext): Ciphertext {
  return { alpha: a.alpha.add(b.alpha), beta: a.beta.add(b.beta) };
}

// Re-vote: remove the superseded ballot from the running total (DESIGN 11.1).
export function subtractCiphertexts(a: Ciphertext, b: Ciphertext): Ciphertext {
  return { alpha: a.alpha.subtract(b.alpha), beta: a.beta.subtract(b.beta) };
}

// Point addition is commutative and encodings canonical: any order gives identical bytes.
export function sumCiphertexts(list: Iterable<Ciphertext>): Ciphertext {
  let acc: Ciphertext = ZERO_CIPHERTEXT;
  for (const c of list) acc = addCiphertexts(acc, c);
  return acc;
}

export function ciphertextToJson(c: Ciphertext): CiphertextJson {
  return { alpha: encodePoint(c.alpha), beta: encodePoint(c.beta) };
}

// Identity allowed: totals of an empty set are (identity, identity).
export function ciphertextFromJson(j: CiphertextJson): Ciphertext {
  return { alpha: decodePoint(j.alpha), beta: decodePoint(j.beta) };
}

export function ciphertextToBytes(c: Ciphertext): { alpha: Uint8Array; beta: Uint8Array } {
  return { alpha: pointToBytes(c.alpha), beta: pointToBytes(c.beta) };
}

export function ciphertextFromBytes(b: { alpha: Uint8Array; beta: Uint8Array }): Ciphertext {
  return { alpha: pointFromBytes(b.alpha), beta: pointFromBytes(b.beta) };
}

// Test helper (single key holder): recoverCount(β − s·α).
export function decryptWithSecret(c: Ciphertext, secret: Scalar, maxCount: number): number {
  return smallDiscreteLog(c.beta.subtract(mul(c.alpha, secret)), maxCount);
}
