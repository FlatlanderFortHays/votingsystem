// Minimal CBOR encoder (RFC 8949) for what an authenticator emits: unsigned and negative integers,
// byte strings, text strings, arrays and maps. Maps keep insertion order; callers insert keys in
// canonical order (COSE keys, attestation objects).

export type CborValue =
  number | Uint8Array | string | readonly CborValue[] | Map<CborValue, CborValue>;

const MAX_LENGTH = 0xffff_ffff;

function head(major: number, value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_LENGTH) {
    throw new RangeError(`CBOR argument out of range: ${value}`);
  }
  const m = major << 5;
  if (value < 24) return Uint8Array.of(m | value);
  if (value <= 0xff) return Uint8Array.of(m | 24, value);
  if (value <= 0xffff) return Uint8Array.of(m | 25, value >> 8, value & 0xff);
  return Uint8Array.of(
    m | 26,
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  );
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  let length = 0;
  for (const p of parts) length += p.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function encodeInto(value: CborValue, out: Uint8Array[]): void {
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) throw new TypeError('CBOR: only integers are supported');
    if (value >= 0) out.push(head(0, value));
    else out.push(head(1, -1 - value));
    return;
  }
  if (value instanceof Uint8Array) {
    out.push(head(2, value.length), value);
    return;
  }
  if (typeof value === 'string') {
    const bytes = new TextEncoder().encode(value);
    out.push(head(3, bytes.length), bytes);
    return;
  }
  if (value instanceof Map) {
    out.push(head(5, value.size));
    for (const [k, v] of value) {
      encodeInto(k, out);
      encodeInto(v, out);
    }
    return;
  }
  if (Array.isArray(value)) {
    const list = value as readonly CborValue[];
    out.push(head(4, list.length));
    for (const item of list) encodeInto(item, out);
    return;
  }
  throw new TypeError('CBOR: unsupported value');
}

export function encodeCbor(value: CborValue): Uint8Array {
  const parts: Uint8Array[] = [];
  encodeInto(value, parts);
  return concat(parts);
}
