// The simulator has no back door (DESIGN 20; Phase 4a spec 7.1): its source imports no database
// code, no server internals, no test harness and no child processes, so after first-run setup the
// only way it can touch a tier is the tiers' public HTTP APIs. Its package.json must not depend on
// them either.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { REPO_ROOT } from '@vs/shared/node';

const SRC = join(REPO_ROOT, 'tools', 'simulator', 'src');
const FORBIDDEN = [
  'pg',
  '@vs/server-core',
  '@vs/db',
  '@vs/test-harness',
  'embedded-postgres',
  'node:child_process',
  'child_process',
  '@vs/county',
  '@vs/state',
  '@vs/federal',
  '@vs/launcher',
];

function specifiers(source: string): string[] {
  const out: string[] = [];
  const re =
    /(?:^|[\s;])(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\s*\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s*['"]([^'"]+)['"]/gm;
  for (const m of source.matchAll(re)) {
    const spec = m[1] ?? m[2] ?? m[3] ?? m[4];
    if (spec !== undefined) out.push(spec);
  }
  return out;
}

const forbidden = (spec: string): boolean =>
  FORBIDDEN.some((f) => spec === f || spec.startsWith(`${f}/`));

describe('simulator source scan', () => {
  it('the scanner finds imports and flags the forbidden ones', () => {
    const sample = [
      "import pg from 'pg';",
      "import { x } from '@vs/server-core/counts';",
      "export { y } from './local.js';",
      "const c = await import('node:child_process');",
      "import 'embedded-postgres';",
    ].join('\n');
    const found = specifiers(sample);
    assert.deepEqual(found, [
      'pg',
      '@vs/server-core/counts',
      './local.js',
      'node:child_process',
      'embedded-postgres',
    ]);
    assert.deepEqual(found.filter(forbidden), [
      'pg',
      '@vs/server-core/counts',
      'node:child_process',
      'embedded-postgres',
    ]);
    assert.equal(forbidden('pg-format'), false);
  });

  it('src imports no database, server, harness or process code', async () => {
    const files = (await readdir(SRC, { recursive: true }))
      .map((f) => f.split('\\').join('/'))
      .filter((f) => f.endsWith('.ts'));
    assert.ok(files.length >= 10, files.join(', '));
    const problems: string[] = [];
    for (const file of files) {
      const text = await readFile(join(SRC, file), 'utf8');
      for (const spec of specifiers(text)) if (forbidden(spec)) problems.push(`${file}: ${spec}`);
    }
    assert.deepEqual(problems, []);
  });

  it('package.json has none of them as a dependency', async () => {
    const pkg = JSON.parse(
      await readFile(join(REPO_ROOT, 'tools', 'simulator', 'package.json'), 'utf8'),
    ) as { dependencies?: Record<string, string> };
    const deps = Object.keys(pkg.dependencies ?? {});
    assert.deepEqual(deps.filter(forbidden), []);
  });
});
