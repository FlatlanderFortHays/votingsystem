// The simulator's side of the enrollment passphrase proof (DESIGN 5, 6, 20; passphrase spec 7),
// against a stub county: a voter's enrollWithCode first asks POST
// /passkeys/register/passphrase-challenge; a code with a passphrase key gets a proof signed with
// the voter's seed (simulation shortcut: a random seed instead of an Argon2id output), which the
// stub verifies with @vs/crypto's verifyEnrollProof against the registered public key; a code
// without one enrolls with no proof; staff enrollment (passphrase null) never asks for a challenge.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { b64uToBytes, bytesToB64u } from '@vs/crypto/ledger';
import { PASSPHRASE_KDF } from '@vs/shared';
import { enrollWithCode, newAuthenticator } from '../src/actors.js';
import { newPassphraseSeed, simPassphraseKey } from '../src/register.js';
import { createTierClient, TierError } from '../src/tiers.js';
import { WEB_ORIGIN } from './helpers.js';
import { PassphraseStub } from './passphrase-stub.js';

const NOW = new Date('2026-12-04T12:00:00.000Z');
const LONG = 'K7M2-QX9P-4RTV-H3N8';
const SHORT = 'K7M2-QX9P-4RTV';
const b64 = (n: number): string => Buffer.alloc(32, n).toString('base64url');
const WEB = { origin: WEB_ORIGIN, rpId: 'localhost' };

/** A stub county `pine` with the passphrase routes; `answerAs` overrides the challenge's county. */
function stubCounty(opts: { answerAs?: string; spendFirst?: number } = {}) {
  const stub = new PassphraseStub(() => NOW);
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  let spend = opts.spendFirst ?? 0;
  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchStub: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const [, tierId = '', ...rest] = url.pathname.split('/');
    const path = `/${rest.join('/')}`;
    const body =
      init?.body !== undefined ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ path, body });
    if (path === '/passkeys/register/passphrase-challenge') {
      const a = stub.challenge(opts.answerAs ?? tierId, body.enrollmentCode as string);
      return json(a.status, a.body);
    }
    if (path === '/passkeys/register/options') {
      if (spend > 0) {
        // The county spent this proof's challenge already (a retried request whose answer was lost).
        spend -= 1;
        return json(400, { error: 'passphrase_challenge_invalid' });
      }
      const refused = stub.check(tierId, body.enrollmentCode as string, body.passphraseProof);
      if (refused !== null) return json(refused.status, refused.body);
      return json(200, {
        challengeId: randomUUID(),
        role: 'voter',
        via: 'enrollment_code',
        options: {
          challenge: b64(1),
          rp: { name: 'VotingSystem', id: 'localhost' },
          user: { id: 'dXNlcg', name: 'voter', displayName: 'voter' },
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        },
      });
    }
    if (path === '/passkeys/register/verify') {
      const response = body.response as { id: string };
      return json(200, {
        credentialId: response.id,
        role: 'voter',
        via: 'enrollment_code',
        boardSeq: 1,
      });
    }
    return json(404, { error: 'not_found' });
  };
  const client = createTierClient({
    baseUrl: (id) => `http://stub.invalid/${id}`,
    timeoutMs: 2_000,
    origin: WEB_ORIGIN,
    fetch: fetchStub,
    backoffBaseMs: 1,
  });
  return { stub, calls, client };
}

const signal = new AbortController().signal;
const paths = (calls: { path: string }[]): string[] => calls.map((c) => c.path);

describe('enrollWithCode and the passphrase proof (stub county)', () => {
  it('signs the challenge with the seed; the stub verifies it against the registered key', async () => {
    const { stub, calls, client } = stubCounty();
    const seed = newPassphraseSeed();
    const key = simPassphraseKey(seed);
    // The registered key: the seed's public key, the website's KDF parameters, a 16-byte salt.
    assert.deepEqual({ ...key.kdf, salt: undefined }, { ...PASSPHRASE_KDF, salt: undefined });
    assert.equal(b64uToBytes(key.kdf.salt).length, 16);
    assert.notEqual(simPassphraseKey(seed).kdf.salt, key.kdf.salt, 'a fresh salt each time');
    assert.equal(simPassphraseKey(seed).publicKey, key.publicKey, 'one seed, one key');
    stub.bind(LONG, key);

    const va = newAuthenticator(WEB);
    const enrolled = await enrollWithCode(client, 'pine', va, LONG, signal, {
      seed: b64uToBytes(seed),
    });
    assert.equal(enrolled.role, 'voter');
    assert.equal(stub.proofsVerified, 1);
    assert.deepEqual(paths(calls), [
      '/passkeys/register/passphrase-challenge',
      '/passkeys/register/options',
      '/passkeys/register/verify',
    ]);
    assert.deepEqual(calls[0]?.body, { enrollmentCode: LONG });
    const proof = calls[1]?.body.passphraseProof as Record<string, string>;
    assert.deepEqual(Object.keys(proof).sort(), ['challenge', 'challengeId', 'signature']);
    assert.equal(va.exportCredentials().length, 1);
  });

  it('a seed whose key is not the registered one is refused (passphrase_mismatch), not retried', async () => {
    const { stub, calls, client } = stubCounty();
    stub.bind(LONG, simPassphraseKey(newPassphraseSeed()));
    const other = b64uToBytes(newPassphraseSeed());
    await assert.rejects(
      enrollWithCode(client, 'pine', newAuthenticator(WEB), LONG, signal, { seed: other }),
      (error: unknown) =>
        error instanceof TierError &&
        error.status === 400 &&
        error.errorCode === 'passphrase_mismatch',
    );
    assert.equal(stub.proofsRefused, 1);
    assert.equal(paths(calls).filter((p) => p.endsWith('/options')).length, 1);
  });

  it('a code without a key (passphraseRequired false) enrolls with no proof', async () => {
    const { stub, calls, client } = stubCounty();
    for (const seed of [b64uToBytes(newPassphraseSeed()), null]) {
      calls.length = 0;
      await enrollWithCode(client, 'pine', newAuthenticator(WEB), SHORT, signal, { seed });
      assert.deepEqual(paths(calls), [
        '/passkeys/register/passphrase-challenge',
        '/passkeys/register/options',
        '/passkeys/register/verify',
      ]);
      assert.deepEqual(calls[1]?.body, { enrollmentCode: SHORT });
    }
    assert.equal(stub.challengeCalls, 2);
    assert.equal(stub.proofsVerified, 0);
  });

  it('staff enrollment (no passphrase argument) makes no challenge call', async () => {
    const { stub, calls, client } = stubCounty();
    await enrollWithCode(client, 'pine', newAuthenticator(WEB), SHORT, signal);
    assert.deepEqual(paths(calls), ['/passkeys/register/options', '/passkeys/register/verify']);
    assert.deepEqual(calls[0]?.body, { enrollmentCode: SHORT });
    assert.equal(stub.challengeCalls, 0);
  });

  it('a required proof without a seed is passphrase_required, before any options request', async () => {
    const { stub, calls, client } = stubCounty();
    stub.bind(LONG, simPassphraseKey(newPassphraseSeed()));
    await assert.rejects(
      enrollWithCode(client, 'pine', newAuthenticator(WEB), LONG, signal, { seed: null }),
      (error: unknown) =>
        error instanceof TierError &&
        error.status === 400 &&
        error.errorCode === 'passphrase_required',
    );
    assert.deepEqual(paths(calls), ['/passkeys/register/passphrase-challenge']);
  });

  it('a challenge answered for another county is refused (the proof is bound to the tier)', async () => {
    const { stub, calls, client } = stubCounty({ answerAs: 'cedar' });
    const seed = newPassphraseSeed();
    stub.bind(LONG, simPassphraseKey(seed));
    await assert.rejects(
      enrollWithCode(client, 'pine', newAuthenticator(WEB), LONG, signal, {
        seed: b64uToBytes(seed),
      }),
      (error: unknown) => error instanceof TierError && error.errorCode === 'invalid_answer',
    );
    assert.deepEqual(paths(calls), ['/passkeys/register/passphrase-challenge']);
  });

  it('a spent challenge is replaced once with a fresh one; twice in a row fails', async () => {
    const once = stubCounty({ spendFirst: 1 });
    const seed = newPassphraseSeed();
    once.stub.bind(LONG, simPassphraseKey(seed));
    await enrollWithCode(once.client, 'pine', newAuthenticator(WEB), LONG, signal, {
      seed: b64uToBytes(seed),
    });
    assert.equal(once.stub.challengeCalls, 2);
    assert.equal(once.stub.proofsVerified, 1);

    const twice = stubCounty({ spendFirst: 2 });
    twice.stub.bind(LONG, simPassphraseKey(seed));
    await assert.rejects(
      enrollWithCode(twice.client, 'pine', newAuthenticator(WEB), LONG, signal, {
        seed: b64uToBytes(seed),
      }),
      (error: unknown) =>
        error instanceof TierError && error.errorCode === 'passphrase_challenge_invalid',
    );
    assert.equal(twice.stub.challengeCalls, 2);
  });

  it('the seed is 32 random bytes, base64url', () => {
    const a = newPassphraseSeed();
    assert.equal(b64uToBytes(a).length, 32);
    assert.notEqual(a, newPassphraseSeed());
    assert.equal(bytesToB64u(b64uToBytes(a)), a);
  });
});
