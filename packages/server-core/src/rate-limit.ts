// In-memory fixed-window rate limits for the public county endpoints (spec 1.5). Per process, so a
// restart resets them; good enough for a simulation, and the multiplier lets simulator and e2e
// runs lift them.
import { isIP } from 'node:net';
import type { FastifyRequest } from 'fastify';
import { HttpError } from './http.js';

export interface RateLimitRule {
  max: number;
  windowMs: number;
}

export const RATE_LIMITS = {
  apply: { max: 5, windowMs: 600_000 },
  applicationStatus: { max: 30, windowMs: 600_000 },
  enrollmentCode: { max: 10, windowMs: 600_000 },
  login: { max: 20, windowMs: 60_000 },
} as const satisfies Record<string, RateLimitRule>;

export function scaledRule(rule: RateLimitRule, multiplier: number): RateLimitRule {
  return { max: rule.max * multiplier, windowMs: rule.windowMs };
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

const CF_IP_RE = /^[0-9A-Fa-f:.]{2,45}$/;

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

/**
 * The client's rate-limit key: 'cf-connecting-ip' (if it is a valid address) when webMode is
 * 'production', else request.ip; then reduced by addressBucket (IPv6 /64, IPv4-mapped -> IPv4).
 */
export function clientKey(request: FastifyRequest, webMode: 'dev' | 'production'): string {
  if (webMode === 'production') {
    const cf = request.headers['cf-connecting-ip'];
    if (typeof cf === 'string' && CF_IP_RE.test(cf) && isIP(cf) !== 0) return addressBucket(cf);
  }
  return addressBucket(request.ip);
}

/** The 429 a denied hit answers with (retry-after in whole seconds, rounded up). */
export function rateLimitedError(retryAfterMs: number): HttpError {
  return new HttpError(429, 'rate_limited', 'too many requests', {
    'retry-after': String(Math.ceil(retryAfterMs / 1000)),
  });
}

/** Throws HttpError(429, 'rate_limited', …, { 'retry-after': seconds }) when denied. */
export function enforceRateLimit(limiter: RateLimiter, key: string): void {
  const { allowed, retryAfterMs } = limiter.hit(key);
  if (allowed) return;
  throw rateLimitedError(retryAfterMs);
}
