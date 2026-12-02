// The Cloudflare Pages headers file (web/public/_headers, copied into dist by Vite): the site must
// refuse to be framed (UI redressing of the registrar console and the passkey ceremonies).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { rewriteConnectSrc } from '../src/lib/api-origin.js';

const headers = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8');

function headerOf(name: string): string | undefined {
  const re = new RegExp(`^\\s+${name}:\\s*(.+)$`, 'mi');
  return re.exec(headers)?.[1]?.trim();
}

describe('web/public/_headers', () => {
  it('applies to every path', () => {
    assert.match(headers, /^\/\*$/m);
  });

  it('forbids framing (CSP frame-ancestors and X-Frame-Options)', () => {
    const csp = headerOf('Content-Security-Policy');
    assert.ok(csp !== undefined, 'no Content-Security-Policy');
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /script-src 'self'(;|$)/);
    assert.match(csp, /object-src 'none'/);
    assert.equal(headerOf('X-Frame-Options'), 'DENY');
    assert.equal(headerOf('X-Content-Type-Options'), 'nosniff');
  });

  it("keeps the build-time placeholder connect-src 'self' https: exactly once", () => {
    // The build rewrites it in dist/_headers (hosting spec 5.1); the source keeps the placeholder.
    assert.equal(headers.split("connect-src 'self' https:;").length - 1, 1);
    assert.doesNotThrow(() => rewriteConnectSrc(headers, null));
    assert.doesNotThrow(() => rewriteConnectSrc(headers, 'https://api.example.test'));
  });
});
