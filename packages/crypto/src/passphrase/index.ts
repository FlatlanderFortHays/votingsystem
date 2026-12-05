// The enrollment passphrase (DESIGN 5, 6). Browser-safe: built only on @noble/hashes (Argon2id)
// and the ledger's Ed25519 helpers; no Buffer, TextEncoder or WebCrypto.
//
// Registration: seed = Argon2id(lpUtf8(PASSPHRASE_KDF_TAG) || lpUtf8(normalize(P)), salt, params),
// used directly as an Ed25519 seed; only its public key, the salt and the params leave the device.
// Enrollment: the same seed signs (SIG_TAGS.enrollProof) a payload binding the county, the purpose,
// the county's one-time challenge (id, bytes, expiry) and the code. The county verifies it against
// the public key stored with the application before any WebAuthn ceremony for that code exists.
import { argon2id, argon2idAsync } from '@noble/hashes/argon2.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  normalizePassphrase,
  PASSPHRASE_KDF_BOUNDS,
  PASSPHRASE_SALT_BYTES,
  TIER_ID_RE,
  type PassphraseKdf,
} from '@vs/shared';
import { concatBytes, lpUtf8, u64be, utf8Encode } from '../ledger/bytes.js';
import { ed25519PublicKey, SIG_TAGS, signTagged, verifyTagged } from '../ledger/ed25519.js';
import { sha256 } from '../ledger/hash.js';

export const PASSPHRASE_KDF_TAG = 'vs/passphrase-kdf/v1';
export const ENROLL_PROOF_CODE_TAG = 'vs/enroll-proof-code/v1';
export const ENROLL_PROOF_PURPOSE = 'passkey-enrollment';

export type PassphraseKdfParams = Omit<PassphraseKdf, 'salt'>;

const CANONICAL_CODE_RE = /^(?:[0-9A-HJKMNP-TV-Z]{12}|[0-9A-HJKMNP-TV-Z]{16})$/;
const CHALLENGE_ID_RE = /^[\x21-\x7e]{1,64}$/; // printable ASCII, no spaces (a UUID in practice)
const SEED_BYTES = 32;
const CHALLENGE_BYTES = 32;

function inRange(v: unknown, min: number, max: number): boolean {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
}

/** The county's bounds (PASSPHRASE_KDF_BOUNDS). Never throws. */
export function kdfParamsInBounds(p: PassphraseKdfParams): boolean {
  if (typeof p !== 'object' || p === null) return false;
  const b = PASSPHRASE_KDF_BOUNDS;
  return (
    p.algorithm === b.algorithm &&
    p.version === b.version &&
    inRange(p.memoryKiB, b.memoryKiB.min, b.memoryKiB.max) &&
    inRange(p.iterations, b.iterations.min, b.iterations.max) &&
    p.parallelism === b.parallelism
  );
}

/** lpUtf8(PASSPHRASE_KDF_TAG) || lpUtf8(normalizePassphrase(passphrase)): the Argon2id password. */
export function passphraseKdfInput(passphrase: string): Uint8Array {
  return concatBytes(lpUtf8(PASSPHRASE_KDF_TAG), lpUtf8(normalizePassphrase(passphrase)));
}

// Every check runs before any Argon2 work, so a bad call costs nothing.
function kdfArgs(
  passphrase: string,
  salt: Uint8Array,
  params: PassphraseKdfParams,
): {
  password: Uint8Array;
  opts: { t: number; m: number; p: number; dkLen: number; version: number };
} {
  if (!kdfParamsInBounds(params)) throw new RangeError('passphrase KDF parameters out of bounds');
  if (!(salt instanceof Uint8Array) || salt.length !== PASSPHRASE_SALT_BYTES) {
    throw new RangeError(`passphrase salt must be ${PASSPHRASE_SALT_BYTES} bytes`);
  }
  if (typeof passphrase !== 'string' || normalizePassphrase(passphrase) === '') {
    throw new RangeError('passphrase is empty');
  }
  return {
    password: passphraseKdfInput(passphrase),
    opts: {
      t: params.iterations,
      m: params.memoryKiB,
      p: params.parallelism,
      dkLen: SEED_BYTES,
      version: params.version,
    },
  };
}

/**
 * Sync (a Web Worker or Node). RangeError for params out of bounds, a salt that is not 16 bytes,
 * or an empty normalized passphrase, before any Argon2 work. onProgress gets 0..1. The caller owns
 * (and must zero) the returned seed.
 */
export function derivePassphraseSeed(
  passphrase: string,
  salt: Uint8Array,
  params: PassphraseKdfParams,
  opts?: { onProgress?: (fraction: number) => void },
): Uint8Array {
  const { password, opts: argonOpts } = kdfArgs(passphrase, salt, params);
  try {
    return argon2id(password, salt, {
      ...argonOpts,
      ...(opts?.onProgress ? { onProgress: opts.onProgress } : {}),
    });
  } finally {
    password.fill(0);
  }
}

/** The same with argon2idAsync: yields to the event loop every asyncTick ms (default 10). */
export async function derivePassphraseSeedAsync(
  passphrase: string,
  salt: Uint8Array,
  params: PassphraseKdfParams,
  opts?: { onProgress?: (f: number) => void; asyncTick?: number },
): Promise<Uint8Array> {
  const { password, opts: argonOpts } = kdfArgs(passphrase, salt, params);
  try {
    return await argon2idAsync(password, salt, {
      ...argonOpts,
      asyncTick: opts?.asyncTick ?? 10,
      ...(opts?.onProgress ? { onProgress: opts.onProgress } : {}),
    });
  } finally {
    password.fill(0);
  }
}

export function passphrasePublicKey(seed: Uint8Array): Uint8Array {
  return ed25519PublicKey(seed);
}

/**
 * 32 bytes, a canonical point encoding (strict RFC 8032 decoding) and not of small order. What the
 * county checks before it stores a key with an application. Never throws.
 */
export function isValidPassphrasePublicKey(pk: Uint8Array): boolean {
  try {
    if (!(pk instanceof Uint8Array) || pk.length !== 32) return false;
    const point = ed25519.Point.fromBytes(pk, false);
    return !point.isSmallOrder();
  } catch {
    return false;
  }
}

export interface EnrollProofInput {
  countyId: string; // TIER_ID_RE: the tier that issued the challenge
  challengeId: string; // as the county sent it (a UUID), 1..64 printable ASCII chars
  challenge: Uint8Array; // 32 bytes
  expiresAtMs: number; // Date.parse(expiresAt), a safe integer >= 0
  canonicalCode: string; // parseEnrollmentCode output: 12 or 16 Crockford chars
}

/** SHA-256(lpUtf8(ENROLL_PROOF_CODE_TAG) || utf8(canonicalCode)). RangeError on a bad code. */
export function enrollProofCodeBinding(canonicalCode: string): Uint8Array {
  if (typeof canonicalCode !== 'string' || !CANONICAL_CODE_RE.test(canonicalCode)) {
    throw new RangeError('not a canonical 12- or 16-character enrollment code');
  }
  return sha256(concatBytes(lpUtf8(ENROLL_PROOF_CODE_TAG), utf8Encode(canonicalCode)));
}

/**
 * lpUtf8(countyId) || lpUtf8(ENROLL_PROOF_PURPOSE) || lpUtf8(challengeId) || challenge (32 raw)
 * || u64be(expiresAtMs) || codeBinding (32 raw). RangeError on bad input.
 */
export function enrollProofPayload(input: EnrollProofInput): Uint8Array {
  if (typeof input !== 'object' || input === null) throw new RangeError('no proof input');
  const { countyId, challengeId, challenge, expiresAtMs, canonicalCode } = input;
  if (typeof countyId !== 'string' || !TIER_ID_RE.test(countyId)) {
    throw new RangeError('countyId is not a well-formed tier id');
  }
  if (typeof challengeId !== 'string' || !CHALLENGE_ID_RE.test(challengeId)) {
    throw new RangeError('challengeId is not well-formed');
  }
  if (!(challenge instanceof Uint8Array) || challenge.length !== CHALLENGE_BYTES) {
    throw new RangeError(`challenge must be ${CHALLENGE_BYTES} bytes`);
  }
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs < 0) {
    throw new RangeError('expiresAtMs must be a safe integer >= 0');
  }
  return concatBytes(
    lpUtf8(countyId),
    lpUtf8(ENROLL_PROOF_PURPOSE),
    lpUtf8(challengeId),
    challenge,
    u64be(expiresAtMs),
    enrollProofCodeBinding(canonicalCode),
  );
}

export function signEnrollProof(seed: Uint8Array, input: EnrollProofInput): Uint8Array {
  return signTagged(SIG_TAGS.enrollProof, enrollProofPayload(input), seed);
}

/** Strict RFC 8032 verification under SIG_TAGS.enrollProof. Never throws. */
export function verifyEnrollProof(
  publicKey: Uint8Array,
  input: EnrollProofInput,
  signature: Uint8Array,
): boolean {
  try {
    return verifyTagged(SIG_TAGS.enrollProof, enrollProofPayload(input), signature, publicKey);
  } catch {
    return false;
  }
}

type DeriveOpts = { mode?: 'sync' | 'async'; onProgress?: (f: number) => void };

function deriveWith(
  passphrase: string,
  salt: Uint8Array,
  params: PassphraseKdfParams,
  opts: DeriveOpts | undefined,
): Promise<Uint8Array> {
  const progress = opts?.onProgress ? { onProgress: opts.onProgress } : {};
  if (opts?.mode === 'async') return derivePassphraseSeedAsync(passphrase, salt, params, progress);
  try {
    return Promise.resolve(derivePassphraseSeed(passphrase, salt, params, progress));
  } catch (err) {
    return Promise.reject(err);
  }
}

/** Derive, take the public key, zero the seed. mode 'sync' (default) or 'async'. */
export async function passphraseKeyFor(
  passphrase: string,
  salt: Uint8Array,
  params: PassphraseKdfParams,
  opts?: DeriveOpts,
): Promise<Uint8Array> {
  const seed = await deriveWith(passphrase, salt, params, opts);
  try {
    return passphrasePublicKey(seed);
  } finally {
    seed.fill(0);
  }
}

/** Derive, sign the proof payload, zero the seed. The input is checked before any Argon2 work. */
export async function provePassphrase(
  passphrase: string,
  salt: Uint8Array,
  params: PassphraseKdfParams,
  input: EnrollProofInput,
  opts?: DeriveOpts,
): Promise<Uint8Array> {
  enrollProofPayload(input); // RangeError early, before the KDF
  const seed = await deriveWith(passphrase, salt, params, opts);
  try {
    return signEnrollProof(seed, input);
  } finally {
    seed.fill(0);
  }
}
