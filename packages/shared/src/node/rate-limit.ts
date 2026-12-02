// The rate-limit core every public entry point shares (DESIGN 6; hosting spec 3): a fixed-window
// limiter per key, the client-address bucket (IPv6 /64, IPv4-mapped IPv6 as IPv4) and the check
// of the 'cf-connecting-ip' header that the front proxy sets. Node-only (node:net), no framework:
// server-core re-exports it for the tiers, the simulator and the front proxy import it from here
// (the simulator may not import server-core). Moved unchanged from server-core's rate-limit.ts.
import { isIP } from 'node:net';

export interface RateLimitRule {
  max: number;
  windowMs: number;
}

interface Window {
  start: number;
  count: number;
}

export class RateLimiter {
  private readonly rule: RateLimitRule;
  private readonly now: () => number;
  private readonly maxKeys: number;
  // Map iteration order is insertion order, so the first key is the oldest window.
  private readonly windows = new Map<string, Window>();

  constructor(rule: RateLimitRule, options: { now?: () => number; maxKeys?: number } = {}) {
    if (!Number.isInteger(rule.max) || rule.max < 1) throw new RangeError('max must be >= 1');
    if (!Number.isInteger(rule.windowMs) || rule.windowMs < 1) {
      throw new RangeError('windowMs must be >= 1');
    }
    this.rule = { max: rule.max, windowMs: rule.windowMs };
    this.now = options.now ?? Date.now;
    this.maxKeys = options.maxKeys ?? 10_000;
    if (!Number.isInteger(this.maxKeys) || this.maxKeys < 1) {
      throw new RangeError('maxKeys must be >= 1');
    }
  }

  /** Fixed window per key. Allowed hits count; denied hits do not. */
  hit(key: string): { allowed: boolean; retryAfterMs: number } {
    const now = this.now();
    let w = this.windows.get(key);
    if (w !== undefined && now - w.start >= this.rule.windowMs) {
      // Expired: start a fresh window, re-inserted so it is the newest key.
      this.windows.delete(key);
      w = undefined;
    }
    if (w === undefined) {
      this.makeRoom(now);
      w = { start: now, count: 0 };
      this.windows.set(key, w);
    }
    if (w.count >= this.rule.max) {
      return { allowed: false, retryAfterMs: Math.max(0, w.start + this.rule.windowMs - now) };
    }
    w.count += 1;
    return { allowed: true, retryAfterMs: 0 };
  }

  /** Whether a hit now would be allowed, without counting anything. */
  peek(key: string): { allowed: boolean; retryAfterMs: number } {
    const now = this.now();
    const w = this.windows.get(key);
    if (w === undefined || now - w.start >= this.rule.windowMs || w.count < this.rule.max) {
      return { allowed: true, retryAfterMs: 0 };
    }
    return { allowed: false, retryAfterMs: Math.max(0, w.start + this.rule.windowMs - now) };
  }

  private makeRoom(now: number): void {
    if (this.windows.size < this.maxKeys) return;
    for (const [k, w] of this.windows) {
      if (now - w.start >= this.rule.windowMs) this.windows.delete(k);
    }
    while (this.windows.size >= this.maxKeys) {
      const oldest = this.windows.keys().next();
      if (oldest.done === true) break;
      this.windows.delete(oldest.value);
    }
  }
}

/** The header the front proxy sets on every request it forwards (hosting spec 3.2). */
export const CLIENT_IP_HEADER = 'cf-connecting-ip';

const CF_IP_RE = /^[0-9A-Fa-f:.]{2,45}$/;

/**
 * A 'cf-connecting-ip' header value as an address, or null when it is absent, repeated (Node joins
 * a repeated header with ', ', and an array is refused too) or not a single valid IPv4 or IPv6
 * address. Never throws.
 */
export function parseClientIp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (!CF_IP_RE.test(value) || isIP(value) === 0) return null;
  return value;
}

/** The 8 hextets of a valid IPv6 address (zone id dropped, dotted IPv4 tail converted). */
function ipv6Hextets(address: string): number[] | null {
  let a = address.split('%')[0] ?? '';
  const lastColon = a.lastIndexOf(':');
  const tail = a.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = tail.split('.').map(Number);
    if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
      return null;
    }
    const [o0 = 0, o1 = 0, o2 = 0, o3 = 0] = octets;
    a = `${a.slice(0, lastColon + 1)}${((o0 << 8) | o1).toString(16)}:${((o2 << 8) | o3).toString(16)}`;
  }
  const halves = a.split('::');
  if (halves.length > 2) return null;
  const split = (part: string | undefined): string[] =>
    part === undefined || part === '' ? [] : part.split(':');
  const head = split(halves[0]);
  const rest = split(halves[1]);
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 1 ? 0 : missing).fill('0'), ...rest];
  const hextets = groups.map((g) => (/^[0-9A-Fa-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return hextets.some(Number.isNaN) ? null : hextets;
}

/**
 * The rate-limit bucket of a client address. One IPv6 client normally controls a whole /64 (2^64
 * addresses), so IPv6 is keyed on its /64 prefix: rotating addresses inside it gains nothing.
 * IPv4-mapped IPv6 (::ffff:a.b.c.d) is keyed as the IPv4 address; IPv4 as itself.
 */
export function addressBucket(address: string): string {
  const kind = isIP(address);
  if (kind === 4) return address;
  if (kind !== 6) return address;
  const h = ipv6Hextets(address);
  if (h === null) return address;
  if (h.slice(0, 5).every((x) => x === 0) && h[5] === 0xffff) {
    const [, , , , , , hi = 0, lo = 0] = h;
    return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  }
  return `${h
    .slice(0, 4)
    .map((x) => x.toString(16))
    .join(':')}::/64`;
}

/** True for a loopback socket address: 127.x.x.x, ::1, or IPv4-mapped 127.x.x.x. */
export function isLoopbackAddress(address: string): boolean {
  const bucket = addressBucket(address);
  if (isIP(bucket) === 4) return bucket.startsWith('127.');
  const h = ipv6Hextets(address);
  return h !== null && h.slice(0, 7).every((x) => x === 0) && h[7] === 1;
}
