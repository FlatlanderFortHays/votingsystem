// The GitHub repo is public: no hosting details, private keys, /etc paths, IP addresses or e-mail
// addresses may be committed. Only hashes of the forbidden words appear here, never the words.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { REPO_ROOT } from '@vs/shared/node';

const SELF = 'tools/test-harness/test/repo-hygiene.test.ts';
const MAX_BYTES = 2 * 1024 * 1024;

const FORBIDDEN_TOKEN_HASHES = new Set([
  '9790b8f4a5994bc873370e0d26fe4364543e14d155bd4e18e29a25a2478b665f',
  '803dde349322f1bce5a85eedcd2b862e0eb8c5df548d8b123e0080711e21b4ed',
  'f11c5dc8526696e8210000b0732560a85d253e2c397717410bfb8e04a54afeef',
  '8e32ba0b2c111a89e55cde28092585b58f67d09a18f24800ae11b06dfaab89eb',
  '556a71b43bb411e3b11b3d7a4c2c11fd7d402643757d371638a4c9c2dfa1b753',
  '022f07c091e6b7233b04ca69cd65840624b4f492652d8df5a03381b9468c405a',
]);

// Built from pieces so this file never contains the header itself.
const PEM_PRIVATE_KEY_RE = new RegExp(
  ['-----', 'BEGIN ', '([A-Z0-9]+ )*', 'PRIVATE ', 'KEY-----'].join(''),
);
const ETC_PATH_RE = /(^|[\s'"`(=])\/etc\//m;
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const ALLOWED_IPS = new Set(['127.0.0.1', '0.0.0.0']);
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;

function sha256Hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

function listRepoFiles(): string[] {
  const out = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  return out.split('\0').filter((f) => f.length > 0);
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

describe('repository hygiene', () => {
  test('no forbidden words, private keys, /etc paths, IP or e-mail addresses', () => {
    const problems: string[] = [];
    const files = listRepoFiles().filter((f) => f !== 'package-lock.json' && f !== SELF);
    assert.ok(files.length > 0);
    for (const file of files) {
      const path = join(REPO_ROOT, file);
      let size: number;
      try {
        size = statSync(path).size;
      } catch {
        continue; // deleted in the working tree
      }
      if (size > MAX_BYTES) continue;
      const buf = readFileSync(path);
      if (buf.subarray(0, 8192).includes(0)) continue; // binary
      const text = buf.toString('utf8');

      text.split('\n').forEach((lineText, i) => {
        for (const token of lineText.split(/[^A-Za-z0-9]+/)) {
          if (token.length === 0) continue;
          if (FORBIDDEN_TOKEN_HASHES.has(sha256Hex(token.toLowerCase()))) {
            problems.push(`${file}:${i + 1}: forbidden word`);
          }
        }
      });

      const pem = PEM_PRIVATE_KEY_RE.exec(text);
      if (pem) problems.push(`${file}:${lineOf(text, pem.index)}: private key`);
      const etc = ETC_PATH_RE.exec(text);
      if (etc) problems.push(`${file}:${lineOf(text, etc.index)}: /etc path`);
      for (const m of text.matchAll(IPV4_RE)) {
        if (!ALLOWED_IPS.has(m[0])) {
          problems.push(`${file}:${lineOf(text, m.index)}: IP address ${m[0]}`);
        }
      }
      const email = EMAIL_RE.exec(text);
      if (email) problems.push(`${file}:${lineOf(text, email.index)}: e-mail address`);
    }
    assert.deepEqual(problems, []);
  });
});
