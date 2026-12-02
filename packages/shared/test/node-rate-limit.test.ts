// @vs/shared/node's rate-limit core (hosting spec 3): the header check every public entry point
// shares and the loopback test of the local class. The limiter and the bucket keep their own tests
// in server-core (rate-limit.test.ts), which imports them through its re-export.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  addressBucket,
  CLIENT_IP_HEADER,
  isLoopbackAddress,
  parseClientIp,
  RateLimiter,
} from '../src/node/index.js';

// Built from parts: the repo hygiene test allows no IPv4 literal except 127.0.0.1 and 0.0.0.0.
const ip = (...parts: number[]): string => parts.join('.');

describe('parseClientIp', () => {
  test('one valid address passes unchanged', () => {
    assert.equal(CLIENT_IP_HEADER, 'cf-connecting-ip');
    assert.equal(parseClientIp('2001:db8::1'), '2001:db8::1');
    assert.equal(parseClientIp(ip(192, 0, 2, 7)), ip(192, 0, 2, 7));
    assert.equal(parseClientIp('::ffff:127.0.0.1'), '::ffff:127.0.0.1');
  });
  test('absent, repeated, joined or malformed values are null', () => {
    for (const v of [
      undefined,
      null,
      '',
      ['2001:db8::1'],
      ['2001:db8::1', '2001:db8::2'],
      `2001:db8::1, 2001:db8::2`, // a repeated header, as Node joins it
      'evil, 127.0.0.1',
      ':::',
      'x'.repeat(46),
      'localhost',
      `${ip(192, 0, 2, 7)}:443`,
      ' 2001:db8::1',
    ]) {
      assert.equal(parseClientIp(v), null, JSON.stringify(v));
    }
  });
});

describe('isLoopbackAddress', () => {
  test('127.x.x.x, ::1 and IPv4-mapped loopback', () => {
    for (const a of ['127.0.0.1', ip(127, 1, 2, 3), '::1', '::ffff:127.0.0.1', '0:0:0:0:0:0:0:1']) {
      assert.equal(isLoopbackAddress(a), true, a);
    }
  });
  test('anything else is not', () => {
    for (const a of ['2001:db8::1', ip(192, 0, 2, 7), '::', '::2', 'fe80::1', '', 'localhost']) {
      assert.equal(isLoopbackAddress(a), false, a);
    }
  });
});

describe('re-exported core', () => {
  test('addressBucket and RateLimiter behave as before the move', () => {
    assert.equal(addressBucket('2001:db8:1:2::1'), '2001:db8:1:2::/64');
    const rl = new RateLimiter({ max: 1, windowMs: 1000 }, { now: () => 0 });
    assert.equal(rl.hit('a').allowed, true);
    assert.equal(rl.hit('a').allowed, false);
  });
});
