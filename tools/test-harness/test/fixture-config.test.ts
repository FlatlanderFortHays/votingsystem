// Every test runs against the six-tier fixture (config/jurisdictions.test.json, DESIGN 3), never
// the 19-tier default config: npm test sets VS_CONFIG_PATH to the fixture for its child process,
// and no test source may name the default config except the few whose subject it is.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { REPO_ROOT, TEST_CONFIG_PATH } from '@vs/shared/node';
import { underHarness } from '../src/env.js';

const SELF = 'tools/test-harness/test/fixture-config.test.ts';
// Tests whose subject is the default config itself.
const ALLOWED = new Set([
  'db/test/default-config.test.ts',
  'web/test/map-data.test.ts',
  'packages/server-core/test/env.test.ts',
  // Phase 5a: the live ballot's team names and title must fit the label bounds, and the election
  // form is drawn from the live ballot's headline contest (spec 3.2, 3.9).
  'packages/shared/test/labels.test.ts',
  'packages/shared/test/sim-form.test.ts',
  SELF,
]);
const TEST_SOURCE_RE = /(^|\/)test\/.*\.ts$/;
const EXTRA_SOURCES = ['tools/e2e/src/harness.ts'];
// Built from pieces so this file's own text is not what the scan looks for.
const FORBIDDEN = ['DEFAULT_CONFIG' + '_PATH', 'loadJurisdictionsConfig' + '()'];

function listRepoFiles(): string[] {
  const out = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  return out.split('\0').filter((f) => f.length > 0);
}

describe('tests load the fixture config', () => {
  test(
    'npm test points VS_CONFIG_PATH at the fixture',
    { skip: underHarness() ? false : 'run through npm test' },
    () => {
      assert.equal(process.env.VS_CONFIG_PATH, TEST_CONFIG_PATH);
    },
  );

  test('no test source names the default config (except the allowlist)', () => {
    const files = listRepoFiles().filter(
      (f) =>
        !f.split('/').includes('node_modules') &&
        (TEST_SOURCE_RE.test(f) || EXTRA_SOURCES.includes(f)),
    );
    assert.ok(files.length > 0);
    for (const extra of EXTRA_SOURCES) assert.ok(files.includes(extra), extra);
    const problems: string[] = [];
    for (const file of files) {
      if (ALLOWED.has(file)) continue;
      let text: string;
      try {
        text = readFileSync(join(REPO_ROOT, file), 'utf8');
      } catch {
        continue; // deleted in the working tree
      }
      for (const needle of FORBIDDEN) {
        if (text.includes(needle)) problems.push(`${file}: ${needle}`);
      }
    }
    assert.deepEqual(problems, [], 'load TEST_CONFIG_PATH instead');
  });
});
