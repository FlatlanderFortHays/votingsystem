// ristretto255 group helpers with canonical encodings (DESIGN 8). Every point and scalar has exactly
// one accepted byte string and one accepted base64url string, so hashes over ballot JSON cannot be
// malleated by re-encoding a field.
import { ristretto255 } from '@noble/curves/ed25519.js';
import { bytesToNumberLE, numberToBytesLE } from '@noble/curves/utils.js';
import { b64uToBytes, bytesToB64u, EncodingError, randomBytes } from '../ledger/index.js';
import type { B64u, Rng } from './types.js';

export type RistrettoPoint = InstanceType<typeof ristretto255.Point>;
export type Scalar = bigint;

export const GROUP_ORDER: bigint = ristretto255.Point.Fn.ORDER;
export const BASE_POINT: RistrettoPoint = ristretto255.Point.BASE;
export const IDENTITY_POINT: RistrettoPoint = ristretto255.Point.ZERO;

const POINT_BYTES = 32;
const SCALAR_BYTES = 32;
const WIDE_BYTES = 64;

function isScalar(s: unknown): s is bigint {
  return typeof s === 'bigint' && s >= 0n && s < GROUP_ORDER;
}

function assertScalar(s: Scalar, what: string): void {
  if (!isScalar(s)) throw new RangeError(`${what}: scalar must be a bigint in [0, l)`);
}

// Wide reduction: 512 random bits mod l has negligible bias. Zero is redrawn so secret scalars are
// never 0 (constant-time multiply rejects 0, and r = 0 would publish the vote).
export function randomScalar(rng: Rng = randomBytes): Scalar {
  for (;;) {
    const s = scalarFromWideBytes(rng(WIDE_BYTES));
    if (s !== 0n) return s;
  }
}

export function scalarFromWideBytes(wide: Uint8Array): Scalar {
  if (!(wide instanceof Uint8Array) || wide.length !== WIDE_BYTES) {
    throw new RangeError(`scalarFromWideBytes: expected ${WIDE_BYTES} bytes`);
  }
  return bytesToNumberLE(wide) % GROUP_ORDER;
}

export function scalarToBytes(s: Scalar): Uint8Array {
  assertScalar(s, 'scalarToBytes');
  return numberToBytesLE(s, SCALAR_BYTES);
}

// No silent reduction: a value >= l is a second spelling of a smaller scalar, so it is rejected.
export function scalarFromBytes(b: Uint8Array): Scalar {
  if (!(b instanceof Uint8Array) || b.length !== SCALAR_BYTES) {
    throw new EncodingError(`scalar must be ${SCALAR_BYTES} bytes`);
  }
  const s = bytesToNumberLE(b);
  if (s >= GROUP_ORDER) throw new EncodingError('non-canonical scalar (>= group order)');
  return s;
}

export function encodeScalar(s: Scalar): B64u {
  return bytesToB64u(scalarToBytes(s));
}

export function decodeScalar(s: string): Scalar {
  return scalarFromBytes(b64uToBytes(s, SCALAR_BYTES));
}

export function pointToBytes(p: RistrettoPoint): Uint8Array {
  return p.toBytes();
}

export function pointFromBytes(b: Uint8Array): RistrettoPoint {
  if (!(b instanceof Uint8Array) || b.length !== POINT_BYTES) {
    throw new EncodingError(`point must be ${POINT_BYTES} bytes`);
  }
  try {
    // RFC 9496 decode: rejects every non-canonical or invalid encoding; accepts the identity.
    return ristretto255.Point.fromBytes(b);
  } catch (e) {
    throw new EncodingError(`invalid ristretto255 encoding: ${e instanceof Error ? e.message : e}`);
  }
}

export function encodePoint(p: RistrettoPoint): B64u {
  return bytesToB64u(pointToBytes(p));
}

export function decodePoint(s: string): RistrettoPoint {
  return pointFromBytes(b64uToBytes(s, POINT_BYTES));
}

// Identity policy (spec 8.2): rejected for ballot alphas, trustee keys and the joint key.
export function decodeNonIdentityPoint(s: string): RistrettoPoint {
  const p = decodePoint(s);
  if (p.is0()) throw new EncodingError('identity point not allowed');
  return p;
}

// Constant-time multiply for secret scalars. noble's multiply rejects 0, which is mapped to the
// identity here; the branch only reveals that the scalar is 0, which secret scalars never are.
export function mul(p: RistrettoPoint, k: Scalar): RistrettoPoint {
  assertScalar(k, 'mul');
  if (k === 0n) return IDENTITY_POINT;
  return p.multiply(k);
}

export function mulBase(k: Scalar): RistrettoPoint {
  return mul(BASE_POINT, k);
}

// Variable-time; public data only (verification). Accepts 0 so an attacker-supplied zero scalar
// gives a failed equation, not an exception.
export function mulPublic(p: RistrettoPoint, k: Scalar): RistrettoPoint {
  assertScalar(k, 'mulPublic');
  return p.multiplyUnsafe(k);
}

export function scalarAdd(a: Scalar, b: Scalar): Scalar {
  return (((a + b) % GROUP_ORDER) + GROUP_ORDER) % GROUP_ORDER;
}

export function scalarSub(a: Scalar, b: Scalar): Scalar {
  return (((a - b) % GROUP_ORDER) + GROUP_ORDER) % GROUP_ORDER;
}

export function scalarMul(a: Scalar, b: Scalar): Scalar {
  return (((a * b) % GROUP_ORDER) + GROUP_ORDER) % GROUP_ORDER;
}
