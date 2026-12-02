// trustee:keygen (Phase 3 spec 13.2, 16.3; DESIGN 8.2): one trustee or all of config.trustees (one
// custodian in the demo, THREAT_MODEL R-11). Trustee ids come from config.trustees, never the tiers
// (Phase 4a): with a four-trustee config a tier id is refused. Share files parse, match their public key and are owner-only; the
// public files carry a valid proof of knowledge (S15); nothing is ever overwritten; and the secret
// scalar never reaches stdout or stderr.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { decodeScalar, encodePoint, mulBase, verifyTrusteePublicKey } from '@vs/crypto/ballot';
import {
  listTrustees,
  TrusteePublicKeySchema,
  TrusteeShareFileSchema,
  type TrusteeShareFile,
} from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import { runKeygen } from '../src/cli.js';

const ELECTION = 'demo-2026';
const FIXED = new Date('2026-12-01T12:00:00.000Z');
const FIXTURE = loadJurisdictionsConfig(TEST_CONFIG_PATH);
const TRUSTEES = listTrustees(FIXTURE).map((t) => t.id);
// The default config's four trustees (DESIGN 8.2): none of them is a tier id except federal.
const FOUR = [
  { id: 'federal', name: 'Federal election office' },
  { id: 'team-a-observer', name: 'Team A observer' },
  { id: 'team-b-observer', name: 'Team B observer' },
  { id: 'auditor', name: 'Independent auditor' },
];

interface Run {
  code: number;
  out: string[];
  err: string[];
}

/** Runs keygen against the fixture config unless argv names another --config. */
async function keygen(argv: string[]): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const args = argv.some((a) => a === '--config' || a.startsWith('--config='))
    ? argv
    : [...argv, '--config', TEST_CONFIG_PATH];
  const code = await runKeygen(
    args,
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
      // The public file is written with 0644, which the process umask can only narrow (a server
      // with umask 027 gives 0640): owner read/write, never more than 0644.
      const pubMode = (await stat(pubPath)).mode & 0o777;
      assert.equal(pubMode & 0o600, 0o600, pubMode.toString(8));
      assert.equal(pubMode & ~0o644, 0, pubMode.toString(8));
      assert.equal((await stat(dir)).mode & 0o777, 0o700);
    }
    assertNoSecret(r, [share.secretScalar]);
  });

  it('--all: the six fixture trustees in config order, distinct keys, no secret printed (R-11)', async () => {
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
        err: /"atlantis" is not a configured trustee/,
      },
      {
        argv: ['--election', ELECTION, '--trustee', 'pine', '--all'],
        err: /--trustee and --all cannot be combined/,
      },
      {
        argv: ['--election', ELECTION],
        err: /one of --trustee <trusteeId> or --all is required/,
      },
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
  it('trustees come from config.trustees: --all writes exactly the four, a tier id is refused', async () => {
    const cfgPath = join(tmp, 'four-trustees.json');
    await writeFile(cfgPath, JSON.stringify({ ...structuredClone(FIXTURE), trustees: FOUR }));
    const four = FOUR.map((t) => t.id);

    const dir = join(tmp, 'four');
    const r = await keygen(['--election', ELECTION, '--all', '--out', dir, '--config', cfgPath]);
    assert.equal(r.code, 0, r.err.join('\n'));
    assert.deepEqual(
      r.out.filter((l) => l.startsWith('Trustee ')),
      four.map((id) => `Trustee ${id}, election ${ELECTION}:`),
    );
    assert.deepEqual(
      await listDir(dir),
      four.flatMap((id) => [`${id}.pub.json`, `${id}.share.json`]).sort(),
    );
    for (const id of four) {
      const pub = TrusteePublicKeySchema.parse(
        JSON.parse(await readFile(join(dir, `${id}.pub.json`), 'utf8')),
      );
      assert.equal(pub.trusteeId, id);
      assert.equal(verifyTrusteePublicKey(ELECTION, pub), true);
    }
    assertNoSecret(r, await secretsIn(dir));

    // A tier id that is not a configured trustee is refused, and nothing is written.
    const other = join(tmp, 'four-tier');
    for (const id of ['aurora', 'pine', 'mallory']) {
      const bad = await keygen([
        '--election',
        ELECTION,
        '--trustee',
        id,
        '--out',
        other,
        '--config',
        cfgPath,
      ]);
      assert.equal(bad.code, 1);
      assert.deepEqual(bad.out, []);
      assert.match(bad.err.join('\n'), new RegExp(`"${id}" is not a configured trustee`));
      assert.match(
        bad.err.join('\n'),
        /one of: federal, team-a-observer, team-b-observer, auditor/,
      );
    }
    assert.deepEqual(await listDir(other), []);
    const one = await keygen([
      '--election',
      ELECTION,
      '--trustee',
      'auditor',
      '--out',
      other,
      '--config',
      cfgPath,
    ]);
    assert.equal(one.code, 0, one.err.join('\n'));
    assert.deepEqual(await listDir(other), ['auditor.pub.json', 'auditor.share.json']);
  });
});
