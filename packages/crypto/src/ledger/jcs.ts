import { utf8Encode } from './bytes.js';
import { JcsError } from './errors.js';

// RFC 8785 restricted to the values we hash and sign: safe integers only (no floats, so the
// ECMAScript number serialization question never arises) and plain JSON containers.
export function canonicalize(value: unknown): string {
  return serialize(value, '$');
}

export function canonicalizeToBytes(value: unknown): Uint8Array {
  return utf8Encode(canonicalize(value));
}

function serialize(value: unknown, path: string): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isSafeInteger(value)) {
        throw new JcsError(`${path}: only safe integers are allowed`);
      }
      return Object.is(value, -0) ? '0' : String(value);
    case 'string':
      return serializeString(value, path);
    case 'object':
      break;
    default:
      throw new JcsError(`${path}: ${typeof value} is not a JSON value`);
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i++) {
      if (!Object.hasOwn(value, i)) throw new JcsError(`${path}[${i}]: array hole`);
      parts.push(serialize(value[i], `${path}[${i}]`));
    }
    return `[${parts.join(',')}]`;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new JcsError(`${path}: only plain objects are allowed`);
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new JcsError(`${path}: symbol keys are not allowed`);
  }
  const record = value as Record<string, unknown>;
  // Default sort compares UTF-16 code units, which is the order RFC 8785 requires.
  const keys = Object.keys(record).sort();
  const parts: string[] = [];
  for (const key of keys) {
    const childPath = `${path}.${key}`;
    const child = record[key];
    if (child === undefined) throw new JcsError(`${childPath}: undefined is not a JSON value`);
    parts.push(`${serializeString(key, childPath)}:${serialize(child, childPath)}`);
  }
  return `{${parts.join(',')}}`;
}

function serializeString(s: string, path: string): string {
  if (!s.isWellFormed()) throw new JcsError(`${path}: string has a lone surrogate`);
  // JSON.stringify string escaping is exactly RFC 8785's string serialization.
  return JSON.stringify(s);
}
