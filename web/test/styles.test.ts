// web/src/styles.css accessibility checks that need no browser: the configured counties' edge on
// the map has at least 3:1 contrast (WCAG 1.4.11) against the fills on both sides of it, in the
// light and the dark theme, so the configured area never blends into its grey neighbours or the
// background (a 0-voter or 'no data' county is nearly white or grey); and a #fragment jump (the
// skip link) is not hidden under the fixed SIMULATION banner (WCAG 2.4.11).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
const mapView = readFileSync(new URL('../src/components/MapView.tsx', import.meta.url), 'utf8');

/** The custom properties of the first `:root { ... }` block at or after `from`. */
function tokens(from: number): Map<string, string> {
  const start = css.indexOf(':root {', from);
  assert.ok(start >= 0);
  const end = css.indexOf('}', start);
  const out = new Map<string, string>();
  for (const m of css.slice(start, end).matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)) {
    out.set(m[1] as string, (m[2] as string).trim());
  }
  return out;
}

function luminance(hex: string): number {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  assert.ok(m, `not a #rrggbb colour: ${hex}`);
  const n = Number.parseInt(m[1] as string, 16);
  const channel = (v: number): number => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(n >> 16) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const light = tokens(0);
const dark = new Map([...light, ...tokens(css.indexOf('@media (prefers-color-scheme: dark)'))]);

describe('styles.css', () => {
  for (const [theme, t] of [
    ['light', light],
    ['dark', dark],
  ] as const) {
    it(`the configured counties' edge stands out in the ${theme} theme (3:1)`, () => {
      const edge = t.get('--map-edge');
      assert.ok(edge);
      // Outside: the neighbours and the background. Inside: zero voters and no data.
      for (const other of ['--map-context', '--map-state-bg', '--map-n0', '--map-none']) {
        const value = t.get(other);
        assert.ok(value, other);
        const ratio = contrast(edge, value);
        assert.ok(ratio >= 3, `${theme}: --map-edge vs ${other} is ${ratio.toFixed(2)}:1`);
      }
    });
  }

  it('draws the edge under every configured county', () => {
    assert.match(css, /\.map-county-edge\s*\{[^}]*stroke:\s*var\(--map-edge\)/);
    const edge = mapView.indexOf('className="map-county-edge"');
    const county = mapView.indexOf('map-county${');
    assert.ok(edge > 0 && county > 0 && edge < county, 'the edge is drawn before the fills');
  });

  it('keeps #fragment targets clear of the fixed SIMULATION banner', () => {
    assert.match(css, /html\s*\{[^}]*scroll-padding-top:\s*var\(--banner-h\)/);
    assert.match(css, /\.sim-banner\s*\{[^}]*position:\s*fixed/);
  });
});
