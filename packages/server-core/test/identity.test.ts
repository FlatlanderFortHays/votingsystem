import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  bytesToB64u,
  bytesToHex,
  deriveTierSubkey,
  ed25519Keygen,
  KEY_TAGS,
  SIG_TAGS,
  utf8Encode,
  verifyTagged,
} from '@vs/crypto/ledger';
import { identityFromSecretKey, loadTierIdentity } from '../src/index.js';
import { RFC_PUBLIC_B64U, RFC_SECRET } from './helpers/fixtures.js';

interface KeyFileFields {
  tierId?: string;
  secretKey?: string;
  publicKey?: string;
}

describe('tier identity', () => {
  let keysDir: string;
  const pine = ed25519Keygen();
  const pineSecret = bytesToB64u(pine.secretKey);
  const pinePublic = bytesToB64u(pine.publicKey);

  const writeKeyFile = async (fileTier: string, fields: KeyFileFields = {}): Promise<void> => {
    const content = {
      format: 'vs-tier-key/v1',
      tierId: fields.tierId ?? fileTier,
      algorithm: 'Ed25519',
      secretKey: fields.secretKey ?? pineSecret,
      publicKey: fields.publicKey ?? pinePublic,
      createdAt: '2026-11-30T00:00:00.000Z',
    };
    await writeFile(join(keysDir, `${fileTier}.key`), JSON.stringify(content, null, 2) + '\n', {
      mode: 0o600,
    });
  };

  before(async () => {
    keysDir = await mkdtemp(join(tmpdir(), 'vs-keys-'));
    await writeKeyFile('pine');
  });
  after(async () => {
    await rm(keysDir, { recursive: true, force: true });
  });

  const load = (overrides: Partial<Parameters<typeof loadTierIdentity>[0]> = {}) =>
    loadTierIdentity({
      tierId: 'pine',
      kind: 'county',
      keysDir,
      envSecretKey: null,
      expectedPublicKey: pinePublic,
      ...overrides,
    });

  it('loads the key file', async () => {
    const warnings: string[] = [];
    const id = await load({ warn: (m) => warnings.push(m) });
    assert.equal(id.tierId, 'pine');
    assert.equal(id.kind, 'county');
    assert.equal(id.publicKeyB64u, pinePublic);
    assert.deepEqual(id.publicKey, pine.publicKey);
    assert.deepEqual(warnings, []);
  });

  it('warns when the config has no public key yet', async () => {
    const warnings: string[] = [];
    await load({ expectedPublicKey: null, warn: (m) => warnings.push(m) });
    assert.deepEqual(warnings, ['config has no publicKey for pine; run npm run keys:generate']);
  });

  it('lets an env key override the file', async () => {
    const id = await load({
      envSecretKey: bytesToB64u(RFC_SECRET),
      expectedPublicKey: RFC_PUBLIC_B64U,
    });
    assert.equal(id.publicKeyB64u, RFC_PUBLIC_B64U);
    await assert.rejects(load({ envSecretKey: 'not-base64url!' }), /TIER_SIGNING_KEY/);
  });

  it('throws when the config key differs', async () => {
    await assert.rejects(
      load({ expectedPublicKey: RFC_PUBLIC_B64U }),
      /does not match the publicKey in the config/,
    );
    await assert.rejects(load({ envSecretKey: bytesToB64u(RFC_SECRET) }), /does not match/);
  });

  it('throws when the file belongs to another tier', async () => {
    await writeKeyFile('cedar', { tierId: 'harbor' });
    await assert.rejects(load({ tierId: 'cedar' }), /belongs to tier "harbor"/);
  });

  it('throws when the file public key does not match its secret', async () => {
    await writeKeyFile('harbor', { publicKey: RFC_PUBLIC_B64U });
    await assert.rejects(
      load({ tierId: 'harbor', expectedPublicKey: null }),
      /does not match its secretKey/,
    );
  });

  it('throws on a malformed or missing file, without echoing the secret', async () => {
    await writeFile(join(keysDir, 'aurora.key'), '{not json');
    await assert.rejects(load({ tierId: 'aurora' }), /not valid JSON/);
    await writeFile(
      join(keysDir, 'borealis.key'),
      JSON.stringify({ format: 'vs-tier-key/v1', tierId: 'borealis', secretKey: pineSecret }),
    );
    await assert.rejects(load({ tierId: 'borealis' }), (e: Error) => {
      assert.match(e.message, /invalid/);
      assert.ok(!e.message.includes(pineSecret));
      return true;
    });
    await assert.rejects(load({ tierId: 'federal' }), /cannot read/);
  });

  it(
    'warns on a group/other-readable key file (POSIX only)',
    { skip: process.platform === 'win32' },
    async () => {
      await writeKeyFile('pine');
      await chmod(join(keysDir, 'pine.key'), 0o644);
      const warnings: string[] = [];
      await load({ warn: (m) => warnings.push(m) });
      assert.equal(warnings.length, 1);
      assert.match(warnings[0] ?? '', /readable by group\/other/);
      await chmod(join(keysDir, 'pine.key'), 0o600);
    },
  );

  it('identityFromSecretKey signs verifiable, domain-separated messages', () => {
    const id = identityFromSecretKey('federal', 'federal', RFC_SECRET);
    assert.equal(id.publicKeyB64u, RFC_PUBLIC_B64U);
    const payload = utf8Encode('payload');
    const sig = id.sign(SIG_TAGS.confirmation, payload);
    assert.equal(sig.length, 64);
    assert.equal(verifyTagged(SIG_TAGS.confirmation, payload, sig, id.publicKey), true);
    assert.equal(verifyTagged(SIG_TAGS.request, payload, sig, id.publicKey), false);
  });

  it('never exposes the secret key', async () => {
    const id = await load();
    const json = JSON.stringify(id);
    for (const secret of [pineSecret, bytesToHex(pine.secretKey)])
      assert.ok(!json.includes(secret));
    assert.deepEqual(Object.keys(id).sort(), [
      'enrollmentCodeHash',
      'kind',
      'publicKey',
      'publicKeyB64u',
      'sign',
      'tierId',
    ]);
    const rfc = identityFromSecretKey('pine', 'county', RFC_SECRET);
    assert.ok(!JSON.stringify(rfc).includes(bytesToB64u(RFC_SECRET)));
    assert.ok(Object.isFrozen(rfc));
  });

  it('enrollmentCodeHash: the keyed (v2) code hash under the derived code-hash key (spec 2.8)', async () => {
    const rfc = identityFromSecretKey('pine', 'county', RFC_SECRET);
    assert.equal(
      bytesToHex(rfc.enrollmentCodeHash('ABCDEFGHJKMNPQRS')),
      'b05d50b95ebd07e0de6061df8bfb8df23404ffb287e8819118a4a909abbcfa77',
    );
    assert.equal(
      bytesToHex(rfc.enrollmentCodeHash('ABCDEFGHJKMN')),
      '39618cce73ae57d0f574ad1f3a6c3b92b27e9865f3a41e8af4c91a904a2c979f',
    );
    // The same seed at another tier gives another key, so another hash.
    const federal = identityFromSecretKey('federal', 'federal', RFC_SECRET);
    assert.notEqual(
      bytesToHex(federal.enrollmentCodeHash('ABCDEFGHJKMN')),
      bytesToHex(rfc.enrollmentCodeHash('ABCDEFGHJKMN')),
    );
    // Neither the code-hash key nor the seed is reachable from the object.
    const key = deriveTierSubkey(RFC_SECRET, KEY_TAGS.enrollmentCodeHash, 'pine');
    assert.equal(
      bytesToHex(key),
      'd9e5f107910d9b14825052b6ec1823d9a2618e20d09777c3a3bf2f7239995793',
    );
    const json = JSON.stringify(rfc);
    for (const hidden of [bytesToHex(key), bytesToB64u(key), bytesToB64u(RFC_SECRET)]) {
      assert.ok(!json.includes(hidden));
    }
    assert.ok(!Object.keys(rfc).some((k) => /key$/i.test(k) && k !== 'publicKey'));
    assert.throws(() => rfc.enrollmentCodeHash('ABCDEFGHJKMNP'), RangeError);
    // loadTierIdentity derives the key before it zeroes the seed it read.
    const loaded = await load();
    const direct = identityFromSecretKey('pine', 'county', pine.secretKey);
    assert.equal(
      bytesToHex(loaded.enrollmentCodeHash('ABCDEFGHJKMN')),
      bytesToHex(direct.enrollmentCodeHash('ABCDEFGHJKMN')),
    );
    assert.notEqual(
      bytesToHex(loaded.enrollmentCodeHash('ABCDEFGHJKMN')),
      bytesToHex(
        identityFromSecretKey('pine', 'county', new Uint8Array(32)).enrollmentCodeHash(
          'ABCDEFGHJKMN',
        ),
      ),
    );
  });
});
