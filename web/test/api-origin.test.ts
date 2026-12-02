// web/src/lib/api-origin.ts (hosting spec 5.1): the build-time VITE_VS_API_ORIGIN must be an exact
// https origin (anything else fails the build), and the _headers CSP placeholder is rewritten to
// that origin, or to 'self' alone without one.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  API_ORIGIN_ENV,
  ApiOriginError,
  parseApiOrigin,
  rewriteConnectSrc,
} from '../src/lib/api-origin.js';

describe('parseApiOrigin', () => {
  it('treats unset and empty as "not deployed"', () => {
    assert.equal(API_ORIGIN_ENV, 'VITE_VS_API_ORIGIN');
    assert.equal(parseApiOrigin(undefined), null);
    assert.equal(parseApiOrigin(''), null);
  });

  it('accepts exact https origins, with or without a non-default port', () => {
    for (const ok of [
      'https://api.example.test',
      'https://api.example.test:8443',
      'https://demo-api.sub.example.test',
    ]) {
      assert.equal(parseApiOrigin(ok), ok);
    }
  });

  it('refuses anything that is not exactly an https origin, naming the variable and value', () => {
    for (const bad of [
      'http://api.example.test', // not https
      'https://api.example.test/', // trailing slash
      'https://api.example.test/api', // path
      'https://api.example.test?x=1', // query
      'https://api.example.test#x', // fragment
      ['https://user:pw', 'api.example.test'].join('@'), // credentials
      ['https://user', 'api.example.test'].join('@'), // a user name only
      'https://API.example.test', // upper case
      ' https://api.example.test', // whitespace
      'https://api.example.test ',
      'https://api.example.test:443', // default port spelled out
      'api.example.test', // no scheme
      'ftp://api.example.test',
      'javascript:alert(1)',
      ' ',
    ]) {
      assert.throws(
        () => parseApiOrigin(bad),
        (err: unknown) => {
          assert.ok(err instanceof ApiOriginError, bad);
          assert.ok(err.message.startsWith('VITE_VS_API_ORIGIN must be an https origin'), bad);
          assert.ok(err.message.includes(JSON.stringify(bad)), bad);
          return true;
        },
      );
    }
  });
});

describe('rewriteConnectSrc', () => {
  const headers = [
    '/*',
    "  Content-Security-Policy: default-src 'self'; connect-src 'self' https:; object-src 'none'",
    '  X-Frame-Options: DENY',
    '',
  ].join('\n');

  it('rewrites the placeholder to the API origin', () => {
    const out = rewriteConnectSrc(headers, 'https://api.example.test');
    assert.match(out, /connect-src 'self' https:\/\/api\.example\.test; object-src 'none'/);
    assert.ok(!out.includes("'self' https:;"));
    assert.equal(out.split('\n').length, headers.split('\n').length);
  });

  it("rewrites it to 'self' alone without an API origin", () => {
    const out = rewriteConnectSrc(headers, null);
    assert.match(out, /connect-src 'self'; object-src 'none'/);
    assert.ok(!out.includes('https:;'));
  });

  it('accepts the placeholder at the end of a line', () => {
    assert.equal(
      rewriteConnectSrc("csp: connect-src 'self' https:\n", null),
      "csp: connect-src 'self'\n",
    );
  });

  it('refuses zero or two placeholders', () => {
    for (const text of [
      'no csp here',
      "connect-src 'self' https://api.example.test;", // already rewritten
      `${headers}${headers}`,
    ]) {
      assert.throws(() => rewriteConnectSrc(text, null), ApiOriginError);
    }
  });
});
