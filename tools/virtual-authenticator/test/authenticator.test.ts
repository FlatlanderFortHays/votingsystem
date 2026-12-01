import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { p256 } from '@noble/curves/nist.js';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/server';
import {
  encodeCbor,
  PERSISTED_PASSKEY_FORMAT,
  VirtualAuthenticator,
  type PersistedCredential,
} from '../src/index.js';

const ORIGIN = 'http://localhost:5173';
const RP_ID = 'localhost';
const ALGS = [-8, -7, -257];

const fromB64u = (s: string): Uint8Array<ArrayBuffer> =>
  new Uint8Array(Buffer.from(s, 'base64url'));

async function regOptions(
  exclude: { id: string }[] = [],
  algs: number[] = ALGS,
): Promise<PublicKeyCredentialCreationOptionsJSON> {
  return generateRegistrationOptions({
    rpName: 'VotingSystem',
    rpID: RP_ID,
    userName: 'pine-voter-test0000',
    userID: new Uint8Array(32).fill(7),
    userDisplayName: 'Pine County voter',
    attestationType: 'none',
    excludeCredentials: exclude,
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    supportedAlgorithmIDs: algs,
  });
}

async function authOptions(): Promise<PublicKeyCredentialRequestOptionsJSON> {
  return generateAuthenticationOptions({
    rpID: RP_ID,
    userVerification: 'required',
    allowCredentials: [],
  });
}

async function register(va: VirtualAuthenticator) {
  const options = await regOptions();
  const response = va.createCredential(options);
  const result = await verifyRegistrationResponse({
    response,
    expectedChallenge: options.challenge,
    expectedOrigin: ORIGIN,
    expectedRPID: RP_ID,
    requireUserVerification: true,
    supportedAlgorithmIDs: ALGS,
  });
  assert.equal(result.verified, true);
  if (!result.verified) throw new Error('unreachable');
  return { options, response, info: result.registrationInfo };
}

describe('encodeCbor', () => {
  it('encodes the RFC 8949 appendix A examples it supports', () => {
    const hex = (v: Parameters<typeof encodeCbor>[0]): string =>
      Buffer.from(encodeCbor(v)).toString('hex');
    assert.equal(hex(0), '00');
    assert.equal(hex(23), '17');
    assert.equal(hex(24), '1818');
    assert.equal(hex(1000), '1903e8');
    assert.equal(hex(1000000), '1a000f4240');
    assert.equal(hex(-1), '20');
    assert.equal(hex(-1000), '3903e7');
    assert.equal(hex(''), '60');
    assert.equal(hex('IETF'), '6449455446');
    assert.equal(hex(new Uint8Array([1, 2, 3, 4])), '4401020304');
    assert.equal(hex([1, [2, 3], [4, 5]]), '8301820203820405');
    assert.equal(
      hex(
        new Map<string | number, string | number>([
          ['a', 1],
          [3, 'b'],
        ]),
      ),
      'a2616101036162',
    );
    assert.throws(() => encodeCbor(1.5), /only integers/);
  });
});

describe('VirtualAuthenticator', () => {
  it('produces a registration response that simplewebauthn verifies', async () => {
    const va = new VirtualAuthenticator({ origin: ORIGIN });
    const { response, info } = await register(va);
    assert.equal(info.credential.id, response.id);
    assert.equal(info.fmt, 'none');
    assert.equal(info.userVerified, true);
    assert.equal(info.credentialDeviceType, 'multiDevice');
    assert.equal(info.credentialBackedUp, true);
    assert.equal(info.aaguid, '00000000-0000-0000-0000-000000000000');
    assert.equal(fromB64u(response.id).length, 32);
    assert.equal(va.credentials.length, 1);
    assert.equal(va.credentials[0]?.rpId, RP_ID);
    // The public credential list never exposes a secret key.
    assert.deepEqual(Object.keys(va.credentials[0] ?? {}).sort(), [
      'credentialId',
      'publicKeyCose',
      'rpId',
      'signCount',
      'userHandle',
    ]);
  });

  it('produces assertions that verify (discoverable, signChallenge, counters)', async () => {
    const va = new VirtualAuthenticator({ origin: ORIGIN, signCount: 'increment' });
    const { info, options: reg } = await register(va);
    const options = await authOptions();
    const assertion = va.getAssertion(options);
    assert.equal(assertion.id, info.credential.id);
    assert.equal(assertion.response.userHandle, reg.user.id);
    const result = await verifyAuthenticationResponse({
      response: assertion,
      expectedChallenge: options.challenge,
      expectedOrigin: ORIGIN,
      expectedRPID: RP_ID,
      credential: info.credential,
      requireUserVerification: true,
    });
    assert.equal(result.verified, true);
    assert.equal(result.authenticationInfo.newCounter, 1);

    // The signature is DER, over authData || sha256(clientDataJSON).
    const sig = fromB64u(assertion.response.signature);
    assert.doesNotThrow(() => p256.Signature.fromBytes(sig, 'der'));

    const challenge = new Uint8Array(32).fill(9);
    const signed = va.signChallenge(challenge, { rpId: RP_ID });
    const r2 = await verifyAuthenticationResponse({
      response: signed,
      expectedChallenge: Buffer.from(challenge).toString('base64url'),
      expectedOrigin: ORIGIN,
      expectedRPID: RP_ID,
      credential: { ...info.credential, counter: 0 },
      requireUserVerification: true,
    });
    assert.equal(r2.verified, true);
    assert.equal(r2.authenticationInfo.newCounter, 2);
  });

  it('reports counter 0 by default', async () => {
    const va = new VirtualAuthenticator({ origin: ORIGIN });
    const { info } = await register(va);
    for (let i = 0; i < 2; i++) {
      const options = await authOptions();
      const result = await verifyAuthenticationResponse({
        response: va.getAssertion(options),
        expectedChallenge: options.challenge,
        expectedOrigin: ORIGIN,
        expectedRPID: RP_ID,
        credential: info.credential,
        requireUserVerification: true,
      });
      assert.equal(result.authenticationInfo.newCounter, 0);
    }
  });

  it('flag, origin, RP ID and challenge overrides make verification fail', async () => {
    const va = new VirtualAuthenticator({ origin: ORIGIN });
    const verifyReg = async (
      overrides: Parameters<VirtualAuthenticator['createCredential']>[1],
    ): Promise<void> => {
      const options = await regOptions();
      const response = va.createCredential(options, overrides);
      await verifyRegistrationResponse({
        response,
        expectedChallenge: options.challenge,
        expectedOrigin: ORIGIN,
        expectedRPID: RP_ID,
        requireUserVerification: true,
        supportedAlgorithmIDs: ALGS,
      });
    };
    await assert.rejects(verifyReg({ flags: { uv: false } }), /user could not be verified/i);
    await assert.rejects(verifyReg({ flags: { up: false } }), /user was not present/i);
    await assert.rejects(verifyReg({ origin: 'https://evil.example' }), /origin/i);
    await assert.rejects(verifyReg({ rpId: 'evil.example' }), /RP ID/i);
    await assert.rejects(verifyReg({ type: 'webauthn.get' }), /type/i);
    await assert.rejects(verifyReg({ challenge: 'A'.repeat(43) }), /challenge/i);

    const { info } = await register(va);
    const verifyAuth = async (
      overrides: Parameters<VirtualAuthenticator['getAssertion']>[1],
    ): Promise<void> => {
      const options = await authOptions();
      await verifyAuthenticationResponse({
        response: va.getAssertion(options, overrides),
        expectedChallenge: options.challenge,
        expectedOrigin: ORIGIN,
        expectedRPID: RP_ID,
        credential: info.credential,
        requireUserVerification: true,
      });
    };
    await assert.rejects(verifyAuth({ flags: { uv: false } }), /user could not be verified/i);
    await assert.rejects(verifyAuth({ origin: 'https://evil.example' }), /origin/i);
    await assert.rejects(verifyAuth({ rpId: 'evil.example' }), /RP ID/i);
    await assert.rejects(verifyAuth({ challenge: 'B'.repeat(43) }), /challenge/i);
  });

  it('refuses excludeCredentials matches, missing ES256 and unknown credentials', async () => {
    const va = new VirtualAuthenticator({ origin: ORIGIN });
    const { response } = await register(va);
    const excluded = await regOptions([{ id: response.id }]);
    assert.throws(
      () => va.createCredential(excluded),
      (e: unknown) => e instanceof DOMException && e.name === 'InvalidStateError',
    );
    // reuseCredentialId re-sends the stored credential (to provoke credential_exists).
    const reused = va.createCredential(excluded, { reuseCredentialId: response.id });
    assert.equal(reused.id, response.id);
    assert.equal(va.credentials.length, 1);

    const noEs256 = await regOptions([], [-8]);
    assert.throws(
      () => va.createCredential(noEs256),
      (e: unknown) => e instanceof DOMException && e.name === 'NotSupportedError',
    );

    const other = new VirtualAuthenticator({ origin: ORIGIN });
    assert.throws(
      () => other.getAssertion({ challenge: 'C'.repeat(43), rpId: RP_ID }),
      (e: unknown) => e instanceof DOMException && e.name === 'NotAllowedError',
    );
    assert.throws(
      () =>
        va.getAssertion({
          challenge: 'C'.repeat(43),
          rpId: RP_ID,
          allowCredentials: [{ id: 'A'.repeat(43), type: 'public-key' }],
        }),
      (e: unknown) => e instanceof DOMException && e.name === 'NotAllowedError',
    );
  });

  it('selects the requested or the most recent credential', async () => {
    const va = new VirtualAuthenticator({ origin: ORIGIN });
    const first = (await register(va)).response.id;
    const second = (await register(va)).response.id;
    const options = await authOptions();
    assert.equal(va.getAssertion(options).id, second);
    assert.equal(va.getAssertion(options, { credentialId: first }).id, first);
    assert.equal(
      va.getAssertion({ ...options, allowCredentials: [{ id: first, type: 'public-key' }] }).id,
      first,
    );
  });
});

describe('VirtualAuthenticator credential export and restore (sim-data, DESIGN 20)', () => {
  it('exports every credential and a restored instance logs in with it', async () => {
    const va = new VirtualAuthenticator({ origin: ORIGIN, rpId: RP_ID });
    const { info } = await register(va);
    const exported = va.exportCredentials();
    assert.equal(exported.length, 1);
    const [cred] = exported;
    assert.ok(cred);
    assert.equal(cred.format, PERSISTED_PASSKEY_FORMAT);
    assert.equal(cred.rpId, RP_ID);
    assert.equal(cred.credentialId, info.credential.id);
    assert.equal(fromB64u(cred.secretKey).length, 32);
    assert.deepEqual(fromB64u(cred.publicKeyCose), new Uint8Array(info.credential.publicKey));
    // The public view still carries no secret.
    assert.equal('secretKey' in (va.credentials[0] as object), false);

    const restored = new VirtualAuthenticator({
      origin: ORIGIN,
      rpId: RP_ID,
      credentials: JSON.parse(JSON.stringify(exported)) as PersistedCredential[],
    });
    assert.deepEqual(restored.exportCredentials(), exported);
    const options = await authOptions();
    const assertion = restored.getAssertion(options);
    assert.equal(assertion.id, cred.credentialId);
    const result = await verifyAuthenticationResponse({
      response: assertion,
      expectedChallenge: options.challenge,
      expectedOrigin: ORIGIN,
      expectedRPID: RP_ID,
      credential: info.credential,
      requireUserVerification: true,
    });
    assert.equal(result.verified, true);
  });

  it('keeps the order of several credentials (the newest is the discoverable default)', async () => {
    const va = new VirtualAuthenticator({ origin: ORIGIN, rpId: RP_ID });
    await register(va);
    await register(va);
    const exported = va.exportCredentials();
    assert.equal(exported.length, 2);
    const restored = new VirtualAuthenticator({ origin: ORIGIN, credentials: exported });
    assert.deepEqual(
      restored.credentials.map((c) => c.credentialId),
      exported.map((c) => c.credentialId),
    );
    assert.equal(restored.getAssertion(await authOptions()).id, exported[1]?.credentialId);
  });

  it('refuses a tampered secret key, COSE key or field without echoing values', async () => {
    const va = new VirtualAuthenticator({ origin: ORIGIN, rpId: RP_ID });
    await register(va);
    const [cred] = va.exportCredentials();
    assert.ok(cred);
    const other = new VirtualAuthenticator({ origin: ORIGIN, rpId: RP_ID });
    await register(other);
    const [otherCred] = other.exportCredentials();
    assert.ok(otherCred);

    const flip = (s: string): string => {
      const bytes = fromB64u(s);
      bytes[5] = (bytes[5] ?? 0) ^ 0xff;
      return Buffer.from(bytes).toString('base64url');
    };
    const variants: Record<string, unknown>[] = [
      { ...cred, secretKey: otherCred.secretKey }, // derives another public key
      { ...cred, secretKey: flip(cred.secretKey) },
      { ...cred, secretKey: Buffer.alloc(32).toString('base64url') }, // zero scalar
      { ...cred, secretKey: cred.secretKey.slice(0, 20) },
      { ...cred, publicKeyCose: otherCred.publicKeyCose },
      { ...cred, publicKeyCose: flip(cred.publicKeyCose) },
      { ...cred, credentialId: 'AAAA' }, // too short
      { ...cred, credentialId: `${cred.credentialId}=` }, // not canonical
      { ...cred, userHandle: '' },
      { ...cred, rpId: '' },
      { ...cred, signCount: -1 },
      { ...cred, signCount: 1.5 },
      { ...cred, format: 'vs-virtual-passkey/v2' },
    ];
    for (const bad of variants) {
      assert.throws(
        () =>
          new VirtualAuthenticator({
            origin: ORIGIN,
            credentials: [cred, bad as unknown as PersistedCredential],
          }),
        (error: unknown) => {
          assert.ok(error instanceof TypeError);
          assert.equal(error.message, 'invalid persisted credential');
          for (const value of [cred.secretKey, otherCred.secretKey, cred.publicKeyCose]) {
            assert.equal(error.message.includes(value), false);
            assert.equal(String(error.stack).includes(value), false);
          }
          return true;
        },
      );
    }
  });
});
