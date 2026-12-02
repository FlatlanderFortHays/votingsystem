// web/vite.config.ts (review F9): the build validates and writes into the CSP exactly the API origin
// the bundle gets, which Vite reads from the shell AND from web/.env* files (a shell value wins).
// Reading only process.env let a value from .env.production reach the bundle unvalidated while
// dist/_headers said connect-src 'self', so the browser blocked every call.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { API_ORIGIN_ENV, ApiOriginError } from '../src/lib/api-origin.js';
import { buildApiOrigin } from '../vite.config.js';

async function withEnvDir(
  files: Record<string, string>,
  shell: string | undefined,
  fn: (dir: string) => void,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'vs-web-env-'));
  const saved = process.env[API_ORIGIN_ENV];
  try {
    for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text);
    if (shell === undefined) delete process.env[API_ORIGIN_ENV];
    else process.env[API_ORIGIN_ENV] = shell;
    fn(dir);
  } finally {
    if (saved === undefined) delete process.env[API_ORIGIN_ENV];
    else process.env[API_ORIGIN_ENV] = saved;
    await rm(dir, { recursive: true, force: true });
  }
}

describe('buildApiOrigin (the value the bundle and the CSP share)', () => {
  it('nothing set: no API origin', async () => {
    await withEnvDir({}, undefined, (dir) => {
      assert.equal(buildApiOrigin('production', dir), null);
    });
  });

  it('reads web/.env.production like the bundle does', async () => {
    await withEnvDir(
      { '.env.production': `${API_ORIGIN_ENV}=https://api.example.test\n` },
      undefined,
      (dir) => {
        assert.equal(buildApiOrigin('production', dir), 'https://api.example.test');
        // Another mode does not read that file.
        assert.equal(buildApiOrigin('staging', dir), null);
      },
    );
  });

  it('the shell (Cloudflare Pages) wins over a file', async () => {
    await withEnvDir(
      { '.env': `${API_ORIGIN_ENV}=https://file.example.test\n` },
      'https://shell.example.test',
      (dir) => {
        assert.equal(buildApiOrigin('production', dir), 'https://shell.example.test');
      },
    );
  });

  it('a bad value from a file fails the build too', async () => {
    await withEnvDir(
      { '.env.local': `${API_ORIGIN_ENV}=http://api.example.test\n` },
      undefined,
      (dir) => {
        assert.throws(() => buildApiOrigin('production', dir), ApiOriginError);
      },
    );
  });
});
