import {
  bytesToHex as nobleBytesToHex,
  concatBytes as nobleConcatBytes,
  randomBytes as nobleRandomBytes,
  utf8ToBytes,
} from '@noble/hashes/utils.js';
import { equalBytes as nobleEqualBytes } from '@noble/curves/utils.js';
import { EncodingError } from './errors.js';

const U32_MAX = 0xffff_ffff;
const U64_MAX = (1n << 64n) - 1n;

export function u32be(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 0 || n > U32_MAX) {
    throw new RangeError(`u32be: ${n} is not an integer in 0..2^32-1`);
  }
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n, false);
  return out;
}

export function u64be(n: number | bigint): Uint8Array {
  let value: bigint;
  if (typeof n === 'number') {
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new RangeError(`u64be: ${n} is not a safe integer >= 0`);
    }
    value = BigInt(n);
  } else {
    if (n < 0n || n > U64_MAX) {
      throw new RangeError(`u64be: ${n} is not in 0..2^64-1`);
    }
    value = n;
  }
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, value, false);
  return out;
}

export function utf8Encode(s: string): Uint8Array {
  return utf8ToBytes(s);
}

// Length prefix makes every concatenation unambiguous (no "ab"+"c" == "a"+"bc").
export function lp(data: Uint8Array): Uint8Array {
  return concatBytes(u32be(data.length), data);
}

export function lpUtf8(s: string): Uint8Array {
  return lp(utf8Encode(s));
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  return nobleConcatBytes(...parts);
}

// Constant-time for equal lengths (noble).
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return nobleEqualBytes(a, b);
}

export function compareBytes(a: Uint8Array, b: Uint8Array): -1 | 0 | 1 {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i] as number;
    const y = b[i] as number;
    if (x !== y) return x < y ? -1 : 1;
  }
  if (a.length === b.length) return 0;
  return a.length < b.length ? -1 : 1;
}

export function bytesToHex(b: Uint8Array): string {
  return nobleBytesToHex(b);
}

export function hexToBytes(hex: string): Uint8Array {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new EncodingError('invalid hex string');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function randomBytes(n: number): Uint8Array {
  return nobleRandomBytes(n);
}
