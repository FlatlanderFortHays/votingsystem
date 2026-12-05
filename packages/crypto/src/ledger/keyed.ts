import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js';
import { TIER_ID_RE } from '@vs/shared';
import { concatBytes, lpUtf8, utf8Encode } from './bytes.js';

// Keys a tier derives from its own signing seed (DESIGN 9). Each tag is HKDF `info` (with the tier
// id), so a derived key is useless for any other purpose or tier, and the seed itself never signs
// or MACs anything but its own tagged messages. No new key file, env var or deploy step exists.
export const KEY_TAGS = {
  enrollmentCodeHash: 'vs/key/enrollment-code-hash/v1', // the tier's keyed enrollment-code hash
} as const;
export type KeyTag = (typeof KEY_TAGS)[keyof typeof KEY_TAGS];

/** HMAC input tag of a v2 (keyed) enrollment-code hash. The v1 hash is 'vs/enrollment-code/v1'. */
export const ENROLLMENT_CODE_V2_TAG = 'vs/enrollment-code/v2';

const KEY_TAG_VALUES: ReadonlySet<string> = new Set(Object.values(KEY_TAGS));
const CANONICAL_CODE_RE = /^(?:[0-9A-HJKMNP-TV-Z]{12}|[0-9A-HJKMNP-TV-Z]{16})$/;

export function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array {
  if (!(key instanceof Uint8Array) || !(data instanceof Uint8Array)) {
    throw new RangeError('hmacSha256: key and data must be bytes');
  }
  return hmac(nobleSha256, key, data);
}

/**
 * HKDF-SHA256(ikm = seed, salt = none (RFC 5869 zero salt), info = lpUtf8(tag) || lpUtf8(tierId),
 * 32 bytes). RangeError unless seed is 32 bytes, tag is a KEY_TAGS value and tierId a tier id.
 */
export function deriveTierSubkey(seed: Uint8Array, tag: KeyTag, tierId: string): Uint8Array {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) {
    throw new RangeError('deriveTierSubkey: seed must be 32 bytes');
  }
  if (typeof tag !== 'string' || !KEY_TAG_VALUES.has(tag)) {
    throw new RangeError('deriveTierSubkey: unknown key tag');
  }
  if (typeof tierId !== 'string' || !TIER_ID_RE.test(tierId)) {
    throw new RangeError('deriveTierSubkey: tierId is not a well-formed tier id');
  }
  return hkdf(nobleSha256, seed, undefined, concatBytes(lpUtf8(tag), lpUtf8(tierId)), 32);
}

/**
 * The v2 stored hash of an enrollment code: HMAC-SHA256(key, lpUtf8(ENROLLMENT_CODE_V2_TAG) ||
 * utf8(canonical)). RangeError unless key is 32 bytes and canonical is 12 or 16 Crockford chars.
 */
export function keyedEnrollmentCodeHash(key: Uint8Array, canonical: string): Uint8Array {
  if (!(key instanceof Uint8Array) || key.length !== 32) {
    throw new RangeError('keyedEnrollmentCodeHash: key must be 32 bytes');
  }
  if (typeof canonical !== 'string' || !CANONICAL_CODE_RE.test(canonical)) {
    throw new RangeError('keyedEnrollmentCodeHash: not a canonical 12- or 16-character code');
  }
  return hmacSha256(key, concatBytes(lpUtf8(ENROLLMENT_CODE_V2_TAG), utf8Encode(canonical)));
}
