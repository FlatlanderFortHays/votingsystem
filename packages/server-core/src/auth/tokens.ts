// Random secrets the auth layer hands out, and the tagged hashes it stores instead of them
// (spec 10.2). Session tokens and enrollment codes exist in clear only in the response that
// issues them; the database holds sha256(lp(tag) || secret).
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
import { crockfordFromRandomBytes, ENROLLMENT_CODE_CHARS, formatEnrollmentCode } from '@vs/shared';
import type { PrincipalRole } from '@vs/shared';

export const HASH_TAGS = {
  session: 'vs/session/v1',
  enrollmentCode: 'vs/enrollment-code/v1',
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

/** canonical = 12 Crockford chars, no hyphens (parseEnrollmentCode output). */
export function hashEnrollmentCode(canonical: string): Uint8Array {
  return sha256(concatBytes(lpUtf8(HASH_TAGS.enrollmentCode), utf8Encode(canonical)));
}

export interface NewEnrollmentCode {
  display: string; // XXXX-XXXX-XXXX
  codeHash: Uint8Array;
}

export function newEnrollmentCode(): NewEnrollmentCode {
  const canonical = crockfordFromRandomBytes(randomBytes(ENROLLMENT_CODE_CHARS));
  return { display: formatEnrollmentCode(canonical), codeHash: hashEnrollmentCode(canonical) };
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
