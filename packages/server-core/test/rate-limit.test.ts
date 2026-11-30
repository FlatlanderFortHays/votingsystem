import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify, { type FastifyRequest } from 'fastify';
import {
  clientKey,
  enforceRateLimit,
  HttpError,
  installErrorHandlers,
  RATE_LIMITS,
  RateLimiter,
  scaledRule,
} from '../src/index.js';

describe('RATE_LIMITS / scaledRule', () => {
  it('match spec 1.5', () => {
    assert.deepEqual(RATE_LIMITS, {
      apply: { max: 5, windowMs: 600_000 },
      applicationStatus: { max: 30, windowMs: 600_000 },
      enrollmentCode: { max: 10, windowMs: 600_000 },
      login: { max: 20, windowMs: 60_000 },
    });
  });

  it('multiplies max only', () => {
    assert.deepEqual(scaledRule(RATE_LIMITS.login, 1), { max: 20, windowMs: 60_000 });
    assert.deepEqual(scaledRule(RATE_LIMITS.apply, 1000), { max: 5000, windowMs: 600_000 });
  });
});

describe('RateLimiter', () => {
  it('fixed window per key; denied hits do not count', () => {
    let t = 1_000;
    const rl = new RateLimiter({ max: 2, windowMs: 10_000 }, { now: () => t });
    assert.deepEqual(rl.hit('a'), { allowed: true, retryAfterMs: 0 });
    t += 1_000;
    assert.deepEqual(rl.hit('a'), { allowed: true, retryAfterMs: 0 });
    t += 1_000;
    assert.deepEqual(rl.hit('a'), { allowed: false, retryAfterMs: 8_000 });
    assert.equal(rl.hit('b').allowed, true, 'keys are independent');
    t += 5_000;
    assert.deepEqual(rl.hit('a'), { allowed: false, retryAfterMs: 3_000 });
    t = 11_000; // window [1000, 11000) is over
    assert.deepEqual(rl.hit('a'), { allowed: true, retryAfterMs: 0 });
    assert.equal(rl.hit('a').allowed, true);
    assert.equal(rl.hit('a').allowed, false);
  });

  it('evicts expired windows first, then the oldest key, at maxKeys', () => {
    let t = 0;
    const rl = new RateLimiter({ max: 1, windowMs: 100 }, { now: () => t, maxKeys: 2 });
    assert.equal(rl.hit('a').allowed, true);
    t = 50;
    assert.equal(rl.hit('b').allowed, true);
    t = 60;
    // Full and nothing expired: 'a' (the oldest) goes.
    assert.equal(rl.hit('c').allowed, true);
    assert.equal(rl.hit('b').allowed, false, 'b kept its window');
    assert.equal(rl.hit('c').allowed, false, 'c kept its window');
    assert.equal(rl.hit('a').allowed, true, 'a was evicted, so it starts a fresh window');

    // Every expired window is dropped before any live one.
    let u = 0;
    const rl3 = new RateLimiter({ max: 1, windowMs: 100 }, { now: () => u, maxKeys: 3 });
    rl3.hit('a');
    u = 10;
    rl3.hit('b');
    u = 120;
    rl3.hit('c');
    u = 150; // a [0,100) and b [10,110) expired, c [120,220) live
    assert.equal(rl3.hit('d').allowed, true);
    assert.equal(rl3.hit('e').allowed, true, 'room for e without evicting c');
    assert.equal(rl3.hit('c').allowed, false, 'c kept its window');
    assert.equal(rl3.hit('d').allowed, false, 'd kept its window');
  });

  it('rejects nonsense rules', () => {
    assert.throws(() => new RateLimiter({ max: 0, windowMs: 1 }), RangeError);
    assert.throws(() => new RateLimiter({ max: 1, windowMs: 0 }), RangeError);
    assert.throws(() => new RateLimiter({ max: 1, windowMs: 1 }, { maxKeys: 0 }), RangeError);
  });
});

describe('enforceRateLimit', () => {
  it('throws 429 rate_limited with retry-after in whole seconds, rounded up', () => {
    let t = 0;
    const rl = new RateLimiter({ max: 1, windowMs: 60_000 }, { now: () => t });
    enforceRateLimit(rl, 'k');
    t = 500;
    assert.throws(
      () => enforceRateLimit(rl, 'k'),
      (e: unknown) => {
        assert.ok(e instanceof HttpError);
        assert.equal(e.statusCode, 429);
        assert.equal(e.code, 'rate_limited');
        assert.deepEqual(e.headers, { 'retry-after': '60' });
        return true;
      },
    );
  });

  it('the error handler sends the header and the error body', async () => {
    const app = Fastify({ logger: false });
    installErrorHandlers(app);
    const rl = new RateLimiter({ max: 1, windowMs: 1_500 });
    app.get('/x', async (request) => {
      enforceRateLimit(rl, clientKey(request, 'dev'));
      return { ok: true };
    });
    try {
      assert.equal((await app.inject({ method: 'GET', url: '/x' })).statusCode, 200);
      const res = await app.inject({ method: 'GET', url: '/x' });
      assert.equal(res.statusCode, 429);
      assert.deepEqual(res.json(), { error: 'rate_limited', message: 'too many requests' });
      assert.ok(['1', '2'].includes(String(res.headers['retry-after'])));
    } finally {
      await app.close();
    }
  });
});

describe('RateLimiter.peek', () => {
  it('reports whether a hit would be allowed without counting one', () => {
    let now = 0;
    const rl = new RateLimiter({ max: 2, windowMs: 1000 }, { now: () => now });
    assert.deepEqual(rl.peek('a'), { allowed: true, retryAfterMs: 0 });
    for (let i = 0; i < 5; i++) rl.peek('a');
    assert.equal(rl.hit('a').allowed, true);
    assert.equal(rl.peek('a').allowed, true);
    assert.equal(rl.hit('a').allowed, true);
    now = 400;
    assert.deepEqual(rl.peek('a'), { allowed: false, retryAfterMs: 600 });
    assert.equal(rl.peek('b').allowed, true);
    now = 1000;
    assert.equal(rl.peek('a').allowed, true);
  });
});

describe('clientKey', () => {
  const req = (ip: string, headers: Record<string, string>): FastifyRequest =>
    ({ ip, headers }) as unknown as FastifyRequest;

  it('uses cf-connecting-ip only in production mode and only if it looks like an address', () => {
    assert.equal(
      clientKey(req('127.0.0.1', { 'cf-connecting-ip': '2001:db8::1' }), 'dev'),
      '127.0.0.1',
    );
    assert.equal(
      clientKey(req('127.0.0.1', { 'cf-connecting-ip': '2001:db8::1' }), 'production'),
      '2001:db8:0:0::/64',
    );
    assert.equal(
      clientKey(req('127.0.0.1', { 'cf-connecting-ip': 'evil, 127.0.0.1' }), 'production'),
      '127.0.0.1',
    );
    assert.equal(clientKey(req('127.0.0.1', {}), 'production'), '127.0.0.1');
    assert.equal(
      clientKey(req('127.0.0.1', { 'cf-connecting-ip': 'x'.repeat(46) }), 'production'),
      '127.0.0.1',
    );
    // Matches the character class but is not an address.
    assert.equal(
      clientKey(req('127.0.0.1', { 'cf-connecting-ip': ':::' }), 'production'),
      '127.0.0.1',
    );
  });

  it('keys IPv6 on its /64 (rotating addresses inside it shares one bucket)', () => {
    const key = (cf: string) =>
      clientKey(req('127.0.0.1', { 'cf-connecting-ip': cf }), 'production');
    assert.equal(key('2001:db8:1:2::1'), '2001:db8:1:2::/64');
    assert.equal(key('2001:0DB8:0001:0002:ffff:eeee:dddd:3c'), '2001:db8:1:2::/64');
    assert.equal(key('2001:db8:1:2:3:4:127.0.0.1'), '2001:db8:1:2::/64');
    assert.notEqual(key('2001:db8:1:3::1'), key('2001:db8:1:2::1'));
    assert.equal(key('::1'), '0:0:0:0::/64');
    assert.equal(clientKey(req('fe80::1%eth0', {}), 'dev'), 'fe80:0:0:0::/64');
    // IPv4-mapped IPv6 is the IPv4 address; IPv4 stays as it is.
    assert.equal(key('::ffff:127.0.0.1'), '127.0.0.1');
    assert.equal(key('::ffff:7f00:1'), '127.0.0.1');
    assert.equal(key('127.0.0.1'), '127.0.0.1');
    assert.equal(clientKey(req('::ffff:127.0.0.1', {}), 'dev'), '127.0.0.1');
  });

  it('a client rotating through its /64 is limited like a single address', () => {
    const rl = new RateLimiter(RATE_LIMITS.login, { now: () => 0 });
    let allowed = 0;
    for (let i = 1; i <= 60; i++) {
      const cf = `2001:db8:1:2::${i.toString(16)}`;
      if (rl.hit(clientKey(req('127.0.0.1', { 'cf-connecting-ip': cf }), 'production')).allowed) {
        allowed += 1;
      }
    }
    assert.equal(allowed, RATE_LIMITS.login.max);
  });
});
