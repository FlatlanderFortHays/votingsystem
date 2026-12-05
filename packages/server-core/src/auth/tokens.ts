// Random secrets the auth layer hands out, and the tagged hashes it stores instead of them
// (spec 10.2). Session tokens and enrollment codes exist in clear only in the response that
// issues them; the database holds sha256(lp(tag) || secret), or for an enrollment code issued since
// the enrollment passphrase, a keyed hash (TierIdentity.enrollmentCodeHash, code_hash_version 2).
import { randomUUID } from 'node:crypto';
import {
  b64uToBytes,
  bytesToB64u,
  concatBytes,
  EncodingError,
  lpUtf8,
  randomBytes,
  sha256,
  utf8Encode,
} from '@vs/crypto/ledger';
import {
  crockfordFromRandomBytes,
  ENROLLMENT_CODE_CHARS,
  formatEnrollmentCode,
  LONG_ENROLLMENT_CODE_CHARS,
} from '@vs/shared';
import type { PrincipalRole } from '@vs/shared';
import type { EnrollmentCodeHasher } from './contract.js';

export const HASH_TAGS = {
  session: 'vs/session/v1',
  enrollmentCode: 'vs/enrollment-code/v1', // the legacy (v1) unkeyed code hash
  proofChallenge: 'vs/enroll-proof-challenge/v1', // the stored hash of a passphrase proof challenge
} as const satisfies Record<string, string>;

const SESSION_TOKEN_BYTES = 32;
const USER_HANDLE_BYTES = 32;
const CHALLENGE_BYTES = 32;
const LABEL_RANDOM_CHARS = 8;

export interface NewSessionToken {
  token: string; // base64url, 43 chars: the only time it exists in clear
  tokenHash: Uint8Array;
}

export function hashSessionTokenBytes(tokenBytes: Uint8Array): Uint8Array {
  return sha256(concatBytes(lpUtf8(HASH_TAGS.session), tokenBytes));
}

export function newSessionToken(): NewSessionToken {
  const bytes = randomBytes(SESSION_TOKEN_BYTES);
  return { token: bytesToB64u(bytes), tokenHash: hashSessionTokenBytes(bytes) };
}

const BEARER_RE = /^Bearer ([A-Za-z0-9_-]{43})$/;

/** The hash of a well-formed `Authorization: Bearer <43 b64u chars>` header, else null. */
export function sessionTokenHashFromHeader(
  header: string | string[] | undefined,
): Uint8Array | null {
  if (typeof header !== 'string') return null;
  const m = BEARER_RE.exec(header);
  if (m === null) return null;
  let bytes: Uint8Array;
  try {
    bytes = b64uToBytes(m[1] as string, SESSION_TOKEN_BYTES);
  } catch (error) {
    if (error instanceof EncodingError) return null;
    throw error;
  }
  return hashSessionTokenBytes(bytes);
}

/**
 * The legacy v1 hash (code_hash_version 1, every code issued before the enrollment passphrase).
 * canonical = 12 Crockford chars, no hyphens (parseEnrollmentCode output): a 16-character code was
 * never stored this way, so it is never looked up as v1.
 */
export function hashEnrollmentCode(canonical: string): Uint8Array {
  return sha256(concatBytes(lpUtf8(HASH_TAGS.enrollmentCode), utf8Encode(canonical)));
}

/** The stored hash of a passphrase proof challenge (32 random bytes). */
export function hashProofChallenge(challenge: Uint8Array): Uint8Array {
  return sha256(concatBytes(lpUtf8(HASH_TAGS.proofChallenge), challenge));
}

export interface NewEnrollmentCode {
  display: string; // XXXX-XXXX-XXXX or XXXX-XXXX-XXXX-XXXX
  codeHash: Uint8Array; // v2: keyed with the tier's code-hash key
}

/** A fresh random code of `chars` characters and its v2 (keyed) hash. */
export function newEnrollmentCode(
  hasher: EnrollmentCodeHasher,
  chars: typeof ENROLLMENT_CODE_CHARS | typeof LONG_ENROLLMENT_CODE_CHARS,
): NewEnrollmentCode {
  const canonical = crockfordFromRandomBytes(randomBytes(chars));
  return {
    display: formatEnrollmentCode(canonical),
    codeHash: hasher.enrollmentCodeHash(canonical),
  };
}

export function newUserHandle(): Uint8Array {
  return randomBytes(USER_HANDLE_BYTES);
}

export function newChallenge(): Uint8Array {
  return randomBytes(CHALLENGE_BYTES);
}

export function newId(): string {
  return randomUUID();
}

/** e.g. `pine-voter-7kq2m9xd`: random, not PII. */
export function newPrincipalLabel(countyId: string, role: PrincipalRole): string {
  const suffix = crockfordFromRandomBytes(randomBytes(LABEL_RANDOM_CHARS)).toLowerCase();
  return `${countyId}-${role}-${suffix}`;
}
