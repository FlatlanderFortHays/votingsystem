// The enrollment passphrase's browser code (DESIGN 15), checked from its source: the passphrase
// modules and components never touch browser storage, cookies or the console; the worker is
// created only from a same-origin module URL (new URL(..., import.meta.url)), never a blob or data
// URL (the CSP forbids them); the worker closes after its one task and the runner terminates it;
// the Vite build emits workers as ES modules; and no component sets an inline style (CSP
// style-src 'self').
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

/** The source without comments, so a comment that names a forbidden API does not count. */
function code(path: string): string {
  return read(path)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

const PASSPHRASE_FILES = [
  'src/lib/passphrase.ts',
  'src/lib/passphrase.worker.ts',
  'src/lib/passphrase-runner.ts',
  'src/lib/enroll.ts',
  'src/components/PassphraseFields.tsx',
  'src/components/PassphraseEntry.tsx',
];

describe('passphrase source rules', () => {
  for (const file of PASSPHRASE_FILES) {
    it(`${file}: no storage, cookies, console, network or inline styles`, () => {
      const src = code(file);
      for (const banned of [
        /\blocalStorage\b/,
        /\bsessionStorage\b/,
        /\bindexedDB\b/,
        /document\.cookie/,
        /\bconsole\./,
        /\bfetch\(/,
        /\bstyle=\{/,
        /\bBlob\b/,
        /createObjectURL/,
      ]) {
        assert.ok(!banned.test(src), `${file} matches ${String(banned)}`);
      }
    });
  }

  it('the worker is created only from a module URL next to the runner', () => {
    const src = code('src/lib/passphrase-runner.ts');
    const creations = src.match(/new Worker\(/g) ?? [];
    assert.equal(creations.length, 1);
    assert.match(
      src,
      /new Worker\(new URL\('\.\/passphrase\.worker\.ts', import\.meta\.url\), \{ type: 'module' \}\)/,
    );
    assert.match(src, /\.terminate\(\)/);
    assert.match(src, /mode: 'async'/, 'the main-thread fallback yields (argon2idAsync)');
    for (const file of PASSPHRASE_FILES.filter((f) => f !== 'src/lib/passphrase-runner.ts')) {
      assert.ok(!/new Worker\(/.test(code(file)), file);
    }
  });

  it('the worker runs one task in sync mode, then closes', () => {
    const src = code('src/lib/passphrase.worker.ts');
    assert.match(src, /mode: 'sync'/);
    assert.match(src, /\.close\(\)/);
    assert.match(src, /scope\.onmessage = null/);
  });

  it('the build emits workers as ES modules (dev and build configs)', () => {
    const src = code('vite.config.ts');
    assert.equal((src.match(/worker: \{ format: 'es' \}/g) ?? []).length, 2);
    assert.ok(!/\?worker&inline|\?inline/.test(src));
  });

  it('the pages hand the passphrase only to the worker tasks and the enroll helper', () => {
    // The wizard and the code pages never put the passphrase into an API body: apply sends the
    // key, options send the proof.
    const api = code('src/lib/api.ts');
    assert.ok(!/passphrase:/.test(api), 'no passphrase field in any request body');
    const enroll = code('src/lib/enroll.ts');
    assert.ok(!/passkeyRegisterOptions\([^)]*passphrase\b(?!Proof)/.test(enroll));
  });

  it("the details form checks the passphrase even when the identity has errors (web writer's note)", () => {
    const form = code('src/components/ApplicationForm.tsx');
    const check = form.indexOf('beforeSubmit(');
    const identityErrors = form.indexOf('if (!parsed.success) {');
    assert.ok(check > 0 && identityErrors > 0);
    assert.ok(
      check < identityErrors,
      'the extra fields are checked before the identity can return',
    );
  });

  it('the passphrase field takes the focus only once it is enabled again (walkthrough)', () => {
    // An empty passphrase is refused in the render that disables the busy form: focusing then
    // does nothing, so the effect waits for a render where the field is enabled.
    const entry = code('src/components/PassphraseEntry.tsx');
    assert.match(entry, /if \(!wantFocus\.current \|\| el === null \|\| el\.disabled\) return;/);
    assert.match(entry, /wantFocus\.current = true;/);
  });

  it('the code-entry hook clears a used passphrase after any failure (review PP-9)', () => {
    const entry = code('src/components/PassphraseEntry.tsx');
    assert.match(entry, /if \(s === 'passphrase'\) reachedProof = true;/);
    assert.match(
      entry,
      /if \(!keepPassphraseAfterFailure\(reachedProof, err\)\) setPassphraseRaw\(''\);/,
    );
  });
});
