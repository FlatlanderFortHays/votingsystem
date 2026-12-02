// Site restructure A1.3: Cloudflare Pages serves index.html for every unknown path (nested ones such
// as /vote/register and /manage/dev included) only while the site has no _redirects and no
// 404.html, and the page's assets load from nested paths only while they are absolute ('/...'),
// i.e. while Vite's `base` stays the default '/'. This pins all three.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const web = (path: string) => new URL(`../${path}`, import.meta.url);

describe('SPA fallback', () => {
  it('ships no _redirects and no 404.html (Pages then serves index.html for every path)', () => {
    assert.equal(existsSync(web('public/_redirects')), false);
    assert.equal(existsSync(web('public/404.html')), false);
  });

  it('loads the module script from an absolute path, so nested pages find it', () => {
    const html = readFileSync(web('index.html'), 'utf8');
    const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(scripts.length > 0);
    for (const src of scripts) assert.ok(src?.startsWith('/'), src);
  });

  it('keeps the default Vite base', () => {
    const config = readFileSync(web('vite.config.ts'), 'utf8');
    assert.doesNotMatch(config, /\bbase\s*:/);
  });
});
