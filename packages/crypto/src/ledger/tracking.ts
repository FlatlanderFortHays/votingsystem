import { EncodingError } from './errors.js';
import { sha256 } from './hash.js';
import { canonicalizeToBytes } from './jcs.js';

// DESIGN 8.4: tc = SHA-256(JCS(encrypted ballot)).
export function computeTrackingCode(ballot: unknown): Uint8Array {
  return sha256(canonicalizeToBytes(ballot));
}

// Crockford base32: no I, L, O, U, so codes read aloud or retyped are hard to confuse.
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TC_CHARS = 52; // ceil(256 / 5)
const GROUP = 4;
const MAX_GROUPS = TC_CHARS / GROUP;

export function formatTrackingCode(tc: Uint8Array, groups: number = MAX_GROUPS): string {
  if (!(tc instanceof Uint8Array) || tc.length !== 32) {
    throw new EncodingError('tracking code must be 32 bytes');
  }
  if (!Number.isInteger(groups) || groups < 1 || groups > MAX_GROUPS) {
    throw new RangeError(`groups must be an integer in 1..${MAX_GROUPS}`);
  }
  let chars = '';
  let acc = 0;
  let bits = 0;
  for (const byte of tc) {
    acc = ((acc << 8) | byte) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      chars += CROCKFORD[(acc >> bits) & 31];
    }
  }
  if (bits > 0) chars += CROCKFORD[(acc << (5 - bits)) & 31];
  const out: string[] = [];
  for (let g = 0; g < groups; g++) out.push(chars.slice(g * GROUP, (g + 1) * GROUP));
  return out.join('-');
}

export function parseTrackingCode(display: string): Uint8Array {
  if (typeof display !== 'string') throw new EncodingError('tracking code is not a string');
  const s = display
    .replace(/[\s-]+/g, '')
    .toUpperCase()
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
  if (s.length !== TC_CHARS) {
    throw new EncodingError(`tracking code must have ${TC_CHARS} characters`);
  }
  const out = new Uint8Array(32);
  let acc = 0;
  let bits = 0;
  let pos = 0;
  for (let i = 0; i < s.length; i++) {
    const v = CROCKFORD.indexOf(s[i] as string);
    if (v < 0) throw new EncodingError('invalid tracking code character');
    acc = ((acc << 5) | v) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out[pos++] = (acc >> bits) & 0xff;
    }
  }
  // 52 * 5 = 260 bits: the last 4 are padding and must be zero (one spelling per code).
  if ((acc & ((1 << bits) - 1)) !== 0) {
    throw new EncodingError('tracking code padding bits are not zero');
  }
  return out;
}
