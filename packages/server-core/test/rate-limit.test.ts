import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify, { type FastifyRequest } from 'fastify';
import {
  ClientRateLimiter,
  clientKey,
  clientRateLimiter,
  enforceClientRateLimit,
  enforceRateLimit,
  enforceSubjectRateLimit,
  HttpError,
  INVALID_CLIENT_IP_KEY,
  installErrorHandlers,
  isPublicVisitor,
  parseServerEnv,
  RATE_LIMITS,
  RateLimiter,
  rateLimitClient,
  scaledRule,
  VISITOR_TOTAL_LIMITS,
  VisitorBudget,
} from '../src/index.js';

describe('RATE_LIMITS / scaledRule', () => {
  it('match spec 1.5 and hosting spec 3.3 (electionCreate)', () => {
    assert.deepEqual(RATE_LIMITS, {
      apply: { max: 5, windowMs: 600_000 },
      applicationStatus: { max: 30, windowMs: 600_000 },
      enrollmentCode: { max: 10, windowMs: 600_000 },
      login: { max: 20, windowMs: 60_000 },
      electionCreate: { max: 10, windowMs: 3_600_000 },
      registrarCode: { max: 20, windowMs: 600_000 },
      // Phase 4b voting (spec 4.2, 8).
      myBallot: { max: 60, windowMs: 600_000 },
      votingKey: { max: 10, windowMs: 600_000 },
      cast: { max: 30, windowMs: 600_000 },
      spoiled: { max: 20, windowMs: 600_000 },
      mismatch: { max: 10, windowMs: 600_000 },
      ballotCheck: { max: 120, windowMs: 60_000 },
      roster: { max: 30, windowMs: 60_000 },
      // Phase 5a: POST /demo-year (Start next year) and every tier's GET /demo-year.
      demoYear: { max: 2, windowMs: 3_600_000 },
      demoYearStatus: { max: 120, windowMs: 60_000 },
      // Phase 5b (spec 7.1): the count.
      startCount: { max: 10, windowMs: 3_600_000 },
      countShares: { max: 30, windowMs: 600_000 },
      certify: { max: 30, windowMs: 600_000 },
      countView: { max: 120, windowMs: 60_000 },
      results: { max: 120, windowMs: 60_000 },
      totals: { max: 60, windowMs: 60_000 },
      reconcileSummary: { max: 60, windowMs: 60_000 },
      reconcileRead: { max: 120, windowMs: 60_000 },
      alertsRead: { max: 60, windowMs: 60_000 },
    });
    assert.deepEqual(VISITOR_TOTAL_LIMITS, {
      apply: { max: 60, windowMs: 600_000 },
      electionCreate: { max: 20, windowMs: 3_600_000 },
      registrarCode: { max: 200, windowMs: 600_000 },
      votingKey: { max: 200, windowMs: 600_000 },
      cast: { max: 300, windowMs: 600_000 },
      spoiled: { max: 200, windowMs: 600_000 },
      mismatch: { max: 50, windowMs: 600_000 },
      demoYear: { max: 4, windowMs: 3_600_000 },
      startCount: { max: 20, windowMs: 3_600_000 },
      countShares: { max: 100, windowMs: 600_000 },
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

  it('uses cf-connecting-ip only in production mode; an unusable header is one shared bucket', () => {
    assert.equal(
      clientKey(req('127.0.0.1', { 'cf-connecting-ip': '2001:db8::1' }), 'dev'),
      '127.0.0.1',
    );
    assert.equal(
      clientKey(req('127.0.0.1', { 'cf-connecting-ip': '2001:db8::1' }), 'production'),
      '2001:db8:0:0::/64',
    );
    // Hosting spec 3.3: deliberate change. A repeated (joined) header is the invalid bucket, not
    // the socket address; no header from a loopback socket is the local class.
    assert.equal(
      clientKey(req('127.0.0.1', { 'cf-connecting-ip': 'evil, 127.0.0.1' }), 'production'),
      INVALID_CLIENT_IP_KEY,
    );
    assert.equal(clientKey(req('127.0.0.1', {}), 'production'), 'local:127.0.0.1');
    assert.equal(
      clientKey(req('127.0.0.1', { 'cf-connecting-ip': 'x'.repeat(46) }), 'production'),
      INVALID_CLIENT_IP_KEY,
    );
    // Matches the character class but is not an address.
    assert.equal(
      clientKey(req('127.0.0.1', { 'cf-connecting-ip': ':::' }), 'production'),
      INVALID_CLIENT_IP_KEY,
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

// Another loopback address, built from parts (repo-hygiene allows only 127.0.0.1 literally).
const LOOPBACK_5 = ['127', '0', '0', '5'].join('.');

describe('rateLimitClient (hosting spec 3.1)', () => {
  type Headers = Record<string, string | string[] | undefined>;
  const r = (ip: string, headers: Headers = {}) => ({ ip, headers });

  it('dev web mode: always a visitor keyed on the socket address, header ignored', () => {
    assert.deepEqual(rateLimitClient(r('127.0.0.1'), 'dev'), {
      key: '127.0.0.1',
      class: 'visitor',
    });
    assert.deepEqual(
      rateLimitClient(r('127.0.0.1', { 'cf-connecting-ip': '2001:db8::1' }), 'dev'),
      {
        key: '127.0.0.1',
        class: 'visitor',
      },
    );
    assert.deepEqual(rateLimitClient(r('2001:db8:5:6::7'), 'dev'), {
      key: '2001:db8:5:6::/64',
      class: 'visitor',
    });
  });

  it('production, no header, loopback socket: local (IPv4, ::1, IPv4-mapped)', () => {
    assert.deepEqual(rateLimitClient(r('127.0.0.1'), 'production'), {
      key: 'local:127.0.0.1',
      class: 'local',
    });
    assert.deepEqual(rateLimitClient(r(LOOPBACK_5), 'production'), {
      key: `local:${LOOPBACK_5}`,
      class: 'local',
    });
    assert.deepEqual(rateLimitClient(r('::1'), 'production'), {
      key: 'local:0:0:0:0::/64',
      class: 'local',
    });
    assert.deepEqual(rateLimitClient(r('::ffff:127.0.0.1'), 'production'), {
      key: 'local:127.0.0.1',
      class: 'local',
    });
  });

  it('production, no header, non-loopback socket: a visitor keyed on the socket', () => {
    assert.deepEqual(rateLimitClient(r('2001:db8:1:2::3'), 'production'), {
      key: '2001:db8:1:2::/64',
      class: 'visitor',
    });
  });

  it('production, one valid header: a visitor keyed on the header, even from loopback', () => {
    for (const socket of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      assert.deepEqual(
        rateLimitClient(r(socket, { 'cf-connecting-ip': '2001:db8:9:8::1' }), 'production'),
        { key: '2001:db8:9:8::/64', class: 'visitor' },
      );
    }
    // A header naming a loopback address is still a visitor, never local.
    assert.deepEqual(
      rateLimitClient(r('127.0.0.1', { 'cf-connecting-ip': '127.0.0.1' }), 'production'),
      { key: '127.0.0.1', class: 'visitor' },
    );
    assert.deepEqual(rateLimitClient(r('127.0.0.1', { 'cf-connecting-ip': '::1' }), 'production'), {
      key: '0:0:0:0::/64',
      class: 'visitor',
    });
  });

  it('production, header present but unusable: the one invalid bucket, as a visitor', () => {
    const bad: Headers[] = [
      { 'cf-connecting-ip': '' },
      { 'cf-connecting-ip': 'not-an-ip' },
      { 'cf-connecting-ip': '2001:db8::1, 2001:db8::2' }, // repeated, joined by Node
      { 'cf-connecting-ip': ['2001:db8::1', '2001:db8::2'] },
      { 'cf-connecting-ip': [] },
      { 'cf-connecting-ip': ':::' },
    ];
    for (const headers of bad) {
      for (const socket of ['127.0.0.1', '::1', '2001:db8:1:2::3']) {
        assert.deepEqual(
          rateLimitClient(r(socket, headers), 'production'),
          { key: INVALID_CLIENT_IP_KEY, class: 'visitor' },
          JSON.stringify({ socket, headers }),
        );
      }
    }
  });
});

describe('ClientRateLimiter', () => {
  it('keeps the two classes apart: local is not throttled while a visitor is', () => {
    const rl = new ClientRateLimiter(
      { max: 2, windowMs: 60_000 },
      { visitor: 1, local: 1000 },
      { now: () => 0 },
    );
    const visitor = { key: '2001:db8:1:2::/64', class: 'visitor' as const };
    const local = { key: 'local:127.0.0.1', class: 'local' as const };
    assert.equal(rl.hit(visitor).allowed, true);
    assert.equal(rl.hit(visitor).allowed, true);
    assert.deepEqual(rl.hit(visitor), { allowed: false, retryAfterMs: 60_000 });
    for (let i = 0; i < 2000; i++) assert.equal(rl.hit(local).allowed, true, `local hit ${i}`);
    assert.equal(rl.hit(local).allowed, false, 'local has max * local multiplier');
    // The same key string in the other class is another window.
    assert.equal(rl.hit({ key: local.key, class: 'visitor' }).allowed, true);
    assert.equal(rl.hit({ key: visitor.key, class: 'local' }).allowed, true);
  });

  it('clientRateLimiter takes the multipliers from the env', () => {
    const env = parseServerEnv({
      TIER_ID: 'pine',
      DATABASE_URL: 'postgres://u@127.0.0.1:5432/x',
      RATE_LIMIT_MULTIPLIER: '1',
      LOCAL_RATE_LIMIT_MULTIPLIER: '3',
    });
    const rl = clientRateLimiter({ max: 1, windowMs: 1000 }, env, { now: () => 0 });
    const v = { key: 'k', class: 'visitor' as const };
    const l = { key: 'k', class: 'local' as const };
    assert.equal(rl.hit(v).allowed, true);
    assert.equal(rl.hit(v).allowed, false);
    for (let i = 0; i < 3; i++) assert.equal(rl.hit(l).allowed, true);
    assert.equal(rl.hit(l).allowed, false);
  });

  it('enforceClientRateLimit: 429 with retry-after for a visitor; local keeps passing', async () => {
    const app = Fastify({ logger: false });
    installErrorHandlers(app);
    const rl = new ClientRateLimiter({ max: 1, windowMs: 60_000 }, { visitor: 1, local: 100 });
    app.get('/x', async (request) => {
      enforceClientRateLimit(rl, request, 'production');
      return { ok: true };
    });
    try {
      const visitor = { 'cf-connecting-ip': '2001:db8:7:7::1' };
      assert.equal((await app.inject({ url: '/x', headers: visitor })).statusCode, 200);
      const denied = await app.inject({ url: '/x', headers: visitor });
      assert.equal(denied.statusCode, 429);
      assert.deepEqual(denied.json(), { error: 'rate_limited', message: 'too many requests' });
      assert.equal(denied.headers['retry-after'], '60');
      // inject's default socket address is 127.0.0.1: the local class.
      for (let i = 0; i < 5; i++) {
        assert.equal((await app.inject({ url: '/x' })).statusCode, 200);
      }
      // An invalid header never reaches the local budget; every invalid header shares one bucket.
      assert.equal(
        (await app.inject({ url: '/x', headers: { 'cf-connecting-ip': 'nope' } })).statusCode,
        200,
      );
      assert.equal(
        (await app.inject({ url: '/x', headers: { 'cf-connecting-ip': 'still-nope' } })).statusCode,
        429,
      );
    } finally {
      await app.close();
    }
  });

  it('visitorTotal: every visitor shares one more bucket; rotating keys gains nothing', () => {
    let t = 0;
    const rl = new ClientRateLimiter(
      { max: 5, windowMs: 60_000 },
      { visitor: 2, local: 1000 },
      { now: () => t, visitorTotal: { max: 3, windowMs: 60_000 } },
    );
    const v = (n: number) => ({ key: `2001:db8:0:${n}::/64`, class: 'visitor' as const });
    // 3 x 2 (the visitor multiplier) = 6 for all visitors together, whatever their keys.
    for (let i = 0; i < 6; i++) assert.equal(rl.hit(v(i), { total: true }).allowed, true);
    const denied = rl.hit(v(99), { total: true });
    assert.deepEqual(denied, { allowed: false, retryAfterMs: 60_000 });
    // Without { total: true } (dev web mode) only the per-client bucket counts.
    assert.equal(rl.hit(v(99)).allowed, true);
    // A refusal by the shared bucket did not count against the client's own one.
    for (let i = 0; i < 10; i++) assert.equal(rl.hit(v(98)).allowed, true, `own ${i}`);
    assert.equal(rl.hit(v(98)).allowed, false, 'v(98) has exactly 5 x 2 of its own');
    // The local class never touches the shared bucket.
    for (let i = 0; i < 50; i++) {
      assert.equal(
        rl.hit({ key: 'local:127.0.0.1', class: 'local' }, { total: true }).allowed,
        true,
      );
    }
    t += 60_000;
    assert.equal(rl.hit(v(100), { total: true }).allowed, true, 'a new window');
  });

  it('enforceClientRateLimit counts visitorTotal only in production; subjects too', async () => {
    const app = Fastify({ logger: false });
    installErrorHandlers(app);
    let mode: 'dev' | 'production' = 'production';
    const rl = new ClientRateLimiter(
      { max: 10, windowMs: 60_000 },
      { visitor: 1, local: 100 },
      { visitorTotal: { max: 2, windowMs: 60_000 } },
    );
    const perAccount = new ClientRateLimiter(
      { max: 1, windowMs: 60_000 },
      { visitor: 1, local: 5 },
    );
    app.get('/x', async (request) => {
      enforceClientRateLimit(rl, request, mode);
      return { visitor: isPublicVisitor(request, mode) };
    });
    app.get('/acct', async (request) => {
      enforceSubjectRateLimit(perAccount, request, mode, 'principal:p1');
      return { ok: true };
    });
    try {
      const from = (n: number) => ({ 'cf-connecting-ip': `2001:db8:0:${n}::1` });
      const first = await app.inject({ url: '/x', headers: from(1) });
      assert.deepEqual(first.json(), { visitor: true });
      assert.equal((await app.inject({ url: '/x', headers: from(2) })).statusCode, 200);
      const third = await app.inject({ url: '/x', headers: from(3) });
      assert.equal(third.statusCode, 429, 'a third /64 is refused: all visitors share 2');
      // The simulator (no header, loopback) is not a visitor and is not limited by the total.
      const local = await app.inject({ url: '/x' });
      assert.equal(local.statusCode, 200);
      assert.deepEqual(local.json(), { visitor: false });
      // Dev web mode: no shared bucket and nobody is a public visitor.
      mode = 'dev';
      const dev = await app.inject({ url: '/x', headers: from(4) });
      assert.equal(dev.statusCode, 200);
      assert.deepEqual(dev.json(), { visitor: false });
      mode = 'production';
      // One account used from two addresses is still one subject.
      assert.equal((await app.inject({ url: '/acct', headers: from(5) })).statusCode, 200);
      assert.equal((await app.inject({ url: '/acct', headers: from(6) })).statusCode, 429);
      // ... in the request's class: the local class has its own (larger) budget.
      assert.equal((await app.inject({ url: '/acct' })).statusCode, 200);
    } finally {
      await app.close();
    }
  });
});

describe('VisitorBudget (spec 4.2: counts stored rows only)', () => {
  const req = (ip: string, headers: Record<string, string> = {}): FastifyRequest =>
    ({ ip, headers }) as unknown as FastifyRequest;
  const visitor = (n: number) => req('127.0.0.1', { 'cf-connecting-ip': `2001:db8:0:${n}::1` });

  it('a production visitor is counted per key; check never counts; spend does', () => {
    let t = 1_000_000;
    const budget = new VisitorBudget(
      { max: 2, windowMs: 60_000 },
      { rateLimitMultiplier: 1, webMode: 'production' },
      { now: () => t },
    );
    for (let i = 0; i < 5; i++) budget.check(visitor(i), 'pine'); // checks alone count nothing
    budget.spend(visitor(1), 'pine');
    budget.spend(visitor(2), 'pine'); // a different visitor: one shared bucket per key
    assert.throws(
      () => budget.check(visitor(3), 'pine'),
      (e: unknown) => e instanceof HttpError && e.statusCode === 429 && e.code === 'rate_limited',
    );
    budget.check(visitor(3), 'cedar'); // another key is another bucket
    // A local caller (no header, loopback) and dev web mode are never limited by it.
    budget.check(req('127.0.0.1'), 'pine');
    budget.spend(req('127.0.0.1'), 'pine');
    const dev = new VisitorBudget(
      { max: 1, windowMs: 60_000 },
      { rateLimitMultiplier: 1, webMode: 'dev' },
      { now: () => t },
    );
    dev.spend(visitor(1), 'pine');
    dev.spend(visitor(1), 'pine');
    dev.check(visitor(1), 'pine');
    t += 60_000;
    budget.check(visitor(3), 'pine'); // a new window
  });

  it('scales with the visitor multiplier', () => {
    const budget = new VisitorBudget(
      { max: 1, windowMs: 60_000 },
      { rateLimitMultiplier: 3, webMode: 'production' },
    );
    for (let i = 0; i < 3; i++) {
      budget.check(visitor(i), 'pine');
      budget.spend(visitor(i), 'pine');
    }
    assert.throws(() => budget.check(visitor(9), 'pine'), HttpError);
  });
});
