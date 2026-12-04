// web/src/styles.css accessibility checks that need no browser: the configured counties' edge on
// the map has at least 3:1 contrast (WCAG 1.4.11) against the fills on both sides of it, in the
// light and the dark theme, so the configured area never blends into its grey neighbours or the
// background (a 0-voter or 'no data' county is nearly white or grey); and a #fragment jump (the
// skip link) is not hidden under the fixed SIMULATION banner (WCAG 2.4.11). Phase 5b: the cheating
// flag's outline (or its halo) stands out at 3:1 on every fill in both themes, the team, tie
// and withheld fills stand out from the configured counties' edge and from each other, and the
// election list's Winner column is shown at phone width. The election wizard (2026-12-04): its
// bar marks the step shown by a thick underline bar, not by colour alone.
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

  for (const [theme, t] of [
    ['light', light],
    ['dark', dark],
  ] as const) {
    it(`the cheating flag stands out on every fill in the ${theme} theme (3:1)`, () => {
      const flag = t.get('--map-flag');
      const halo = t.get('--map-flag-halo');
      assert.ok(flag && halo);
      const own = contrast(flag, halo);
      assert.ok(own >= 3, `${theme}: --map-flag vs --map-flag-halo is ${own.toFixed(2)}:1`);
      const fills = [
        '--map-n0',
        '--map-n1',
        '--map-n2',
        '--map-n3',
        '--map-n4',
        '--map-n5',
        '--map-none',
        '--map-team-1',
        '--map-team-2',
        '--map-team-3',
        '--map-team-4',
        '--map-tie',
        '--map-withheld',
        '--map-state-bg',
      ];
      for (const name of fills) {
        const fill = t.get(name);
        assert.ok(fill, name);
        const best = Math.max(contrast(flag, fill), contrast(halo, fill));
        assert.ok(best >= 3, `${theme}: the flag on ${name} is only ${best.toFixed(2)}:1`);
      }
    });

    it(`the winner fills stand out from the edge and each other in the ${theme} theme`, () => {
      const edge = t.get('--map-edge');
      assert.ok(edge);
      const names = [
        '--map-team-1',
        '--map-team-2',
        '--map-team-3',
        '--map-team-4',
        '--map-tie',
        '--map-withheld',
      ];
      for (const name of names) {
        const fill = t.get(name);
        assert.ok(fill, name);
        const ratio = contrast(edge, fill);
        assert.ok(ratio >= 3, `${theme}: --map-edge vs ${name} is ${ratio.toFixed(2)}:1`);
      }
      const distinct = names.slice(0, 5).map((n) => t.get(n)?.toLowerCase());
      assert.equal(new Set(distinct).size, 5, `${theme}: team and tie fills must differ`);
    });
  }

  it('has a class for every winner fill and the flag outline', () => {
    for (const cls of ['team-1', 'team-2', 'team-3', 'team-4', 'tie', 'withheld']) {
      const rule = new RegExp(String.raw`\.map-fill-${cls}\s*\{[^}]*fill:\s*var\(--map-${cls}\)`);
      assert.match(css, rule, cls);
    }
    assert.match(css, /\.map-flag-line\s*\{[^}]*stroke:\s*var\(--map-flag\)[^}]*stroke-dasharray/);
    assert.match(css, /\.map-flag-halo\s*\{[^}]*stroke:\s*var\(--map-flag-halo\)/);
    const halo = mapView.indexOf('className="map-flag-halo"');
    const line = mapView.indexOf('className="map-flag-line"');
    const fills = mapView.indexOf('map-fill map-fill-${cell.key}');
    const labels = mapView.indexOf('className="map-overlay"');
    assert.ok(fills > 0 && halo > fills && line > halo && labels > line, 'flags above the fills');
    assert.ok(!/style=\{/.test(mapView), 'no inline styles (CSP style-src self)');
  });

  it('shows the Winner column at phone width (no rule hides it)', () => {
    assert.doesNotMatch(css, /\.election-table\s+\.winner\s*\{[^}]*display:\s*none/);
  });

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

  it('marks the shown step of the election wizard by a bar, not colour alone', () => {
    assert.match(
      css,
      /\.step-bar-nav \.progress-step\[aria-current='step'\]\s*\{[^}]*border-bottom-color:\s*var\(--accent\)/,
    );
    assert.match(
      css,
      /\.step-bar-nav \.progress-step\s*\{[^}]*border-bottom:\s*3px solid transparent/,
    );
  });
});
