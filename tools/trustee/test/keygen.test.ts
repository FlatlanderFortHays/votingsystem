// trustee:keygen (Phase 3 spec 13.2, 16.3; DESIGN 8.2): one trustee or all six (one custodian in
// the demo, THREAT_MODEL R-11). Share files parse, match their public key and are owner-only; the
// public files carry a valid proof of knowledge (S15); nothing is ever overwritten; and the secret
// scalar never reaches stdout or stderr.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { decodeScalar, encodePoint, mulBase, verifyTrusteePublicKey } from '@vs/crypto/ballot';
import {
  listTiers,
  TrusteePublicKeySchema,
  TrusteeShareFileSchema,
  type TrusteeShareFile,
} from '@vs/shared';
import { DEFAULT_CONFIG_PATH, loadJurisdictionsConfig } from '@vs/shared/node';
import { runKeygen } from '../src/cli.js';

const ELECTION = 'demo-2026';
const FIXED = new Date('2026-12-01T12:00:00.000Z');
const TRUSTEES = listTiers(loadJurisdictionsConfig(DEFAULT_CONFIG_PATH)).map((t) => t.id);

interface Run {
  code: number;
  out: string[];
  err: string[];
}

async function keygen(argv: string[]): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runKeygen(
    argv,
    (l) => out.push(l),
    (l) => err.push(l),
    { now: () => FIXED },
  );
  return { code, out, err };
}

async function readShare(path: string): Promise<TrusteeShareFile> {
  return TrusteeShareFileSchema.parse(JSON.parse(await readFile(path, 'utf8')));
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** Every secret scalar in `dir`, so the outputs can be searched for them. */
async function secretsIn(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const name of await listDir(dir)) {
    if (name.endsWith('.share.json')) out.push((await readShare(join(dir, name))).secretScalar);
  }
  return out;
}

function assertNoSecret(run: Run, secrets: readonly string[]): void {
  const text = [...run.out, ...run.err].join('\n');
  for (const secret of secrets) {
    assert.ok(secret.length === 43);
    assert.ok(!text.includes(secret), 'a secret scalar was printed');
  }
  assert.ok(!/secretScalar/.test(text), 'the share JSON was printed');
}

describe('trustee:keygen', () => {
  let tmp: string;

  before(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'vs-trustee-keygen-'));
  });
  after(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  it('one trustee: a valid share and public key, owner-only, secret never printed', async () => {
    const dir = join(tmp, 'one', ELECTION);
    const r = await keygen(['--election', ELECTION, '--trustee', 'pine', '--out', dir]);
    assert.equal(r.code, 0, r.err.join('\n'));
    assert.deepEqual(r.err, []);
    assert.deepEqual(await listDir(dir), ['pine.pub.json', 'pine.share.json']);

    const sharePath = join(dir, 'pine.share.json');
    const pubPath = join(dir, 'pine.pub.json');
    assert.deepEqual(r.out, [
      `Trustee pine, election ${ELECTION}:`,
      `  secret share: ${sharePath} (keep it offline; never upload or share it)`,
      `  public key:   ${pubPath} (upload this file on the website's /admin page)`,
    ]);

    const shareText = await readFile(sharePath, 'utf8');
    assert.ok(shareText.endsWith('\n'));
    const share = await readShare(sharePath);
    assert.equal(share.format, 'vs-trustee-share/v1');
    assert.equal(share.electionId, ELECTION);
    assert.equal(share.trusteeId, 'pine');
    assert.equal(share.createdAt, FIXED.toISOString());
    // The secret matches the public key.
    assert.equal(encodePoint(mulBase(decodeScalar(share.secretScalar))), share.publicKey);

    const pubText = await readFile(pubPath, 'utf8');
    const pub = TrusteePublicKeySchema.parse(JSON.parse(pubText));
    assert.deepEqual(Object.keys(JSON.parse(pubText) as object).sort(), [
      'pok',
      'publicKey',
      'trusteeId',
    ]);
    assert.equal(pub.trusteeId, 'pine');
    assert.equal(pub.publicKey, share.publicKey);
    assert.ok(!pubText.includes(share.secretScalar), 'the public file holds the secret');
    // The PoK binds the key to this election and this trustee id (THREAT_MODEL S15).
    assert.equal(verifyTrusteePublicKey(ELECTION, pub), true);
    assert.equal(verifyTrusteePublicKey('other-election', pub), false);
    assert.equal(verifyTrusteePublicKey(ELECTION, { ...pub, trusteeId: 'cedar' }), false);

    if (process.platform !== 'win32') {
      assert.equal((await stat(sharePath)).mode & 0o777, 0o600);
      assert.equal((await stat(pubPath)).mode & 0o777, 0o644);
      assert.equal((await stat(dir)).mode & 0o777, 0o700);
    }
    assertNoSecret(r, [share.secretScalar]);
  });

  it('--all: six trustees in config order, distinct keys, no secret printed (R-11)', async () => {
    const dir = join(tmp, 'all');
    const r = await keygen(['--election', ELECTION, '--all', '--out', dir]);
    assert.equal(r.code, 0, r.err.join('\n'));
    assert.equal(TRUSTEES.length, 6);
    assert.equal(r.out.length, 3 * TRUSTEES.length);
    assert.deepEqual(
      r.out.filter((l) => l.startsWith('Trustee ')),
      TRUSTEES.map((id) => `Trustee ${id}, election ${ELECTION}:`),
    );
    assert.deepEqual(
      await listDir(dir),
      TRUSTEES.flatMap((id) => [`${id}.pub.json`, `${id}.share.json`]).sort(),
    );
    const keys = new Set<string>();
    for (const id of TRUSTEES) {
      const share = await readShare(join(dir, `${id}.share.json`));
      const pub = TrusteePublicKeySchema.parse(
        JSON.parse(await readFile(join(dir, `${id}.pub.json`), 'utf8')),
      );
      assert.equal(share.trusteeId, id);
      assert.equal(pub.publicKey, share.publicKey);
      assert.equal(encodePoint(mulBase(decodeScalar(share.secretScalar))), share.publicKey);
      assert.equal(verifyTrusteePublicKey(ELECTION, pub), true);
      keys.add(share.publicKey);
      if (process.platform !== 'win32') {
        assert.equal((await stat(join(dir, `${id}.share.json`))).mode & 0o777, 0o600);
      }
    }
    assert.equal(keys.size, TRUSTEES.length);
    const secrets = await secretsIn(dir);
    assert.equal(secrets.length, 6);
    assertNoSecret(r, secrets);
  });

  it('refuses to overwrite: exit 1, the existing file byte-identical, nothing else written', async () => {
    const dir = join(tmp, 'overwrite');
    const first = await keygen(['--election', ELECTION, '--trustee', 'cedar', '--out', dir]);
    assert.equal(first.code, 0, first.err.join('\n'));
    const before = await readFile(join(dir, 'cedar.share.json'));
    const pubBefore = await readFile(join(dir, 'cedar.pub.json'));
    const secrets = await secretsIn(dir);

    const again = await keygen(['--election', ELECTION, '--trustee', 'cedar', '--out', dir]);
    assert.equal(again.code, 1);
    assert.deepEqual(again.out, []);
    assert.deepEqual(again.err, [
      `trustee:keygen: refusing to overwrite ${join(dir, 'cedar.share.json')}`,
    ]);
    assert.deepEqual(await readFile(join(dir, 'cedar.share.json')), before);
    assert.deepEqual(await readFile(join(dir, 'cedar.pub.json')), pubBefore);

    // --all with one trustee already present writes nothing at all.
    const all = await keygen(['--election', ELECTION, '--all', '--out', dir]);
    assert.equal(all.code, 1);
    assert.match(all.err[0] ?? '', /^trustee:keygen: refusing to overwrite .*cedar\.share\.json$/);
    assert.deepEqual(await listDir(dir), ['cedar.pub.json', 'cedar.share.json']);
    assert.deepEqual(await readFile(join(dir, 'cedar.share.json')), before);

    // A lone public file is protected too (and nothing is written next to it).
    const lone = join(tmp, 'lone');
    await mkdir(lone);
    await writeFile(join(lone, 'harbor.pub.json'), '{}\n');
    const r = await keygen(['--election', ELECTION, '--trustee', 'harbor', '--out', lone]);
    assert.equal(r.code, 1);
    assert.deepEqual(r.err, [
      `trustee:keygen: refusing to overwrite ${join(lone, 'harbor.pub.json')}`,
    ]);
    assert.deepEqual(await listDir(lone), ['harbor.pub.json']);
    assertNoSecret(again, secrets);
    assertNoSecret(all, secrets);
  });

  it('argument errors exit 1 and write nothing', async () => {
    const dir = join(tmp, 'bad');
    const cases: { argv: string[]; err: RegExp }[] = [
      { argv: ['--trustee', 'pine'], err: /--election <id> is required/ },
      { argv: ['--election', 'Demo 2026', '--trustee', 'pine'], err: /invalid election id/ },
      { argv: ['--election=-x', '--trustee', 'pine'], err: /invalid election id/ },
      { argv: ['--election', 'a'.repeat(65), '--trustee', 'pine'], err: /invalid election id/ },
      {
        argv: ['--election', ELECTION, '--trustee', 'atlantis'],
        err: /unknown trustee "atlantis"/,
      },
      {
        argv: ['--election', ELECTION, '--trustee', 'pine', '--all'],
        err: /--trustee and --all cannot be combined/,
      },
      { argv: ['--election', ELECTION], err: /one of --trustee <tierId> or --all is required/ },
      { argv: ['--election', ELECTION, '--all', '--bogus'], err: /usage: npm run trustee:keygen/ },
      { argv: ['--election', ELECTION, '--all', 'extra'], err: /usage: npm run trustee:keygen/ },
      {
        argv: ['--election', ELECTION, '--all', '--config', join(tmp, 'no-such-config.json')],
        err: /cannot read jurisdictions config/,
      },
    ];
    for (const c of cases) {
      const r = await keygen([...c.argv, '--out', dir]);
      assert.equal(r.code, 1, `${c.argv.join(' ')}: ${r.err.join('\n')}`);
      assert.deepEqual(r.out, []);
      assert.match(r.err.join('\n'), c.err);
      assert.ok(r.err.every((l) => l.startsWith('trustee:keygen:') || l.startsWith('usage:')));
    }
    assert.deepEqual(await listDir(dir), []);
  });
});
