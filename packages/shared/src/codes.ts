import { z } from 'zod';

// Crockford base32 (no I, L, O, U), the same alphabet as the tracking code.
export const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const C = '[0-9A-HJKMNP-TV-Z]';
// 60 bits: staff codes, and voter codes for a registration without a passphrase key.
export const ENROLLMENT_CODE_CHARS = 12;
// 80 bits: voter codes for a registration with a passphrase key (a mailed letter, 14 days).
export const LONG_ENROLLMENT_CODE_CHARS = 16;
export const STATEWIDE_ID_CHARS = 16; // 80 bits
// XXXX-XXXX-XXXX or XXXX-XXXX-XXXX-XXXX. The deployed old site keeps its bundled 12-only copy, so a
// 16-character code is only ever put in an answer to a request that opts in (acceptLongCodes).
export const EnrollmentCodeSchema = z
  .string()
  .regex(new RegExp(`^${C}{4}-${C}{4}-${C}{4}(-${C}{4})?$`));
export const StatewideIdSchema = z.string().regex(new RegExp(`^${C}{4}(-${C}{4}){3}$`));

const CANONICAL_CODE_RE = new RegExp(
  `^(?:${C}{${ENROLLMENT_CODE_CHARS}}|${C}{${LONG_ENROLLMENT_CODE_CHARS}})$`,
);

/** One character per byte: alphabet[b & 31] (uniform, 256 % 32 === 0). Bytes must be random. */
export function crockfordFromRandomBytes(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += CROCKFORD_ALPHABET[b & 31];
  return out;
}

/** 'ABCDEFGH…' -> 'ABCD-EFGH-…' (groups of `size`, default 4). */
export function groupChars(chars: string, size = 4): string {
  if (!Number.isInteger(size) || size < 1) throw new RangeError('group size must be >= 1');
  const groups: string[] = [];
  for (let i = 0; i < chars.length; i += size) groups.push(chars.slice(i, i + size));
  return groups.join('-');
}

/** NFKC, upper-case, drop whitespace and '-', then O->0 and I/L->1. Never throws. */
export function normalizeCodeInput(input: string): string {
  if (typeof input !== 'string') return '';
  return input
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[\s-]+/gu, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
}

/** Canonical 12- or 16-char code (no hyphens) if the input normalises to exactly 12 or 16 alphabet
 *  chars, else null (13-15 and 17+ characters are refused). */
export function parseEnrollmentCode(input: string): string | null {
  const normalized = normalizeCodeInput(input);
  return CANONICAL_CODE_RE.test(normalized) ? normalized : null;
}

/** Canonical 12 or 16 chars -> 'XXXX-XXXX-XXXX' or 'XXXX-XXXX-XXXX-XXXX'; RangeError otherwise. */
export function formatEnrollmentCode(canonical: string): string {
  if (!CANONICAL_CODE_RE.test(canonical)) throw new RangeError('not a canonical enrollment code');
  return groupChars(canonical, 4);
}

/** True for a canonical 16-character code (a voter code bound to a passphrase key). */
export function isLongEnrollmentCode(canonical: string): boolean {
  return CANONICAL_CODE_RE.test(canonical) && canonical.length === LONG_ENROLLMENT_CODE_CHARS;
}
