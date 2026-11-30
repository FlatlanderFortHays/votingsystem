import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import { b64uToBytes, bytesToHex, utf8Encode } from '@vs/crypto/ledger';
import {
  identityFromSecretKey,
  registerRawBody,
  ReplayCache,
  requestSigningPayload,
  requireTierSignature,
  signRequest,
  SIGNATURE_HEADER,
  TIER_HEADER,
  TIMESTAMP_HEADER,
  verifySignedRequest,
  type RequestVerification,
} from '../src/index.js';
import { randomIdentity, repoConfig, RFC_SECRET, withPublicKeys } from './helpers/fixtures.js';

const T = 1_764_547_200_000;
const BODY = utf8Encode('{"x":1}');
const pine = identityFromSecretKey('pine', 'county', RFC_SECRET);
const aurora = randomIdentity('aurora', 'state');
const KEYS: Record<string, Uint8Array> = { pine: pine.publicKey, aurora: aurora.publicKey };

function sign(
  overrides: Partial<{
    method: string;
    path: string;
    audience: string;
    body: Uint8Array;
    nowMs: number;
  }> = {},
  identity = pine,
) {
  return signRequest(identity, {
    method: 'POST',
    path: '/registry',
    audience: 'aurora',
    body: BODY,
    nowMs: T,
    ...overrides,
  });
}

function verify(
  headers: Record<string, string | string[] | undefined>,
  overrides: Partial<Parameters<typeof verifySignedRequest>[0]> = {},
): RequestVerification {
  return verifySignedRequest({
    method: 'POST',
    path: '/registry',
    headers,
    body: BODY,
    audience: 'aurora',
    nowMs: T,
    maxSkewMs: 60_000,
    resolvePublicKey: (id) => KEYS[id] ?? null,
    ...overrides,
  });
}

const fail = (reason: string) => ({ ok: false, reason });

describe('request signing', () => {
  it('matches the spec vector (payload and signature)', () => {
    const payload = requestSigningPayload({
      method: 'post',
      path: '/registry',
      sender: 'pine',
      audience: 'aurora',
      timestampMs: T,
      body: BODY,
    });
    assert.equal(
      bytesToHex(payload),
      '00000004504f5354000000092f72656769737472790000000470696e65000000066175726f72610000019ad73584005041bf1f713df204784353e82f6a4a535931cb64f1f4b4a5aeaffcb720918b22',
    );
    const headers = sign();
    assert.deepEqual(headers, {
      [TIER_HEADER]: 'pine',
      [TIMESTAMP_HEADER]: String(T),
      [SIGNATURE_HEADER]:
        'kxmlKuEcjIpsfP3nNXqoUPz3m8yrIyvbJ439d6hxXx4QtH49hdGVL7HB5ShIIjVfDfqQKiQ1fVE8ZOGRbbYbCQ',
    });
  });

  it('round-trips', () => {
    assert.deepEqual(verify(sign()), { ok: true, sender: 'pine' });
    assert.deepEqual(verify(sign({ path: '/registry?x=1' }), { path: '/registry?x=1' }), {
      ok: true,
      sender: 'pine',
    });
    assert.deepEqual(verify(sign({ nowMs: T - 60_000 })), { ok: true, sender: 'pine' });
  });

  it('rejects missing headers', () => {
    const h = sign();
    for (const name of [TIER_HEADER, TIMESTAMP_HEADER, SIGNATURE_HEADER]) {
      const copy: Record<string, string | undefined> = { ...h };
      delete copy[name];
      assert.deepEqual(verify(copy), fail('missing_headers'), name);
    }
  });

  it('rejects malformed headers', () => {
    const h = sign();
    const sig = h[SIGNATURE_HEADER] ?? '';
    const cases: Record<string, string | string[]>[] = [
      { [TIMESTAMP_HEADER]: '1.5e12' },
      { [TIMESTAMP_HEADER]: '-1' },
      { [TIMESTAMP_HEADER]: '1234567890123456' },
      { [TIMESTAMP_HEADER]: '' },
      { [SIGNATURE_HEADER]: sig.slice(1) },
      { [SIGNATURE_HEADER]: sig.slice(0, -1) + 'B' }, // non-canonical tail
      { [SIGNATURE_HEADER]: Buffer.from(b64uToBytes(sig)).toString('base64') },
      { [TIER_HEADER]: 'Pine' },
      { [TIER_HEADER]: ['pine', 'pine'] },
    ];
    for (const c of cases)
      assert.deepEqual(verify({ ...h, ...c }), fail('malformed_headers'), JSON.stringify(c));
  });

  it('rejects unknown and forbidden senders', () => {
    const stranger = randomIdentity('cedar', 'county');
    assert.deepEqual(verify(sign({}, stranger)), fail('unknown_sender'));
    assert.deepEqual(
      verify(sign({}, aurora), { isAllowedSender: (id) => id === 'pine' }),
      fail('forbidden_sender'),
    );
  });

  it('rejects stale and future timestamps', () => {
    assert.deepEqual(verify(sign({ nowMs: T - 60_001 })), fail('stale_timestamp'));
    assert.deepEqual(verify(sign({ nowMs: T + 60_001 })), fail('stale_timestamp'));
  });

  it('rejects a wrong audience and any change to method, path or body', () => {
    assert.deepEqual(verify(sign({ audience: 'federal' })), fail('bad_signature'));
    assert.deepEqual(verify(sign(), { method: 'PUT' }), fail('bad_signature'));
    assert.deepEqual(verify(sign(), { path: '/registry?x=1' }), fail('bad_signature'));
    assert.deepEqual(verify(sign(), { body: utf8Encode('{"x":2}') }), fail('bad_signature'));
    // Another tier's valid signature presented under pine's name.
    const forged = { ...sign({}, aurora), [TIER_HEADER]: 'pine' };
    assert.deepEqual(verify(forged), fail('bad_signature'));
  });

  it('rejects a replay, but only after the signature verified', () => {
    const cache = new ReplayCache(120_000);
    const h = sign();
    assert.deepEqual(verify(h, { replayCache: cache }), { ok: true, sender: 'pine' });
    assert.deepEqual(verify(h, { replayCache: cache }), fail('replayed'));
    // A bad signature never reaches the cache, so it cannot poison a later valid request.
    const cache2 = new ReplayCache(120_000);
    assert.deepEqual(
      verify(h, { replayCache: cache2, body: utf8Encode('x') }),
      fail('bad_signature'),
    );
    assert.deepEqual(verify(h, { replayCache: cache2 }), { ok: true, sender: 'pine' });
  });

  it('ReplayCache forgets keys after the window', () => {
    const cache = new ReplayCache(1000);
    assert.equal(cache.check('a', 0), true);
    assert.equal(cache.check('a', 1000), false);
    assert.equal(cache.check('b', 1500), true);
    assert.equal(cache.check('a', 2001), true);
  });

  it('protects a Fastify route', async () => {
    const cfg = withPublicKeys(repoConfig(), {
      pine: pine.publicKeyB64u,
      aurora: aurora.publicKeyB64u,
      cedar: null,
    });
    let now = T;
    const app = Fastify({ logger: false });
    registerRawBody(app);
    app.post(
      '/registry',
      {
        preHandler: requireTierSignature({
          audience: 'aurora',
          jurisdictions: cfg,
          allowedKinds: ['county'],
          maxSkewMs: 60_000,
          now: () => now,
        }),
      },
      async (request) => ({ got: request.body, raw: request.rawBody?.toString('utf8') }),
    );
    try {
      const body = '{"x":1}';
      const post = (headers: Record<string, string>, payload = body, url = '/registry') =>
        app.inject({
          method: 'POST',
          url,
          payload,
          headers: { 'content-type': 'application/json', ...headers },
        });

      const ok = await post(sign());
      assert.equal(ok.statusCode, 200);
      assert.deepEqual(ok.json(), { got: { x: 1 }, raw: body });

      const replay = await post(sign());
      assert.equal(replay.statusCode, 401);
      assert.deepEqual(replay.json(), { error: 'bad_tier_signature', message: 'replayed' });

      now = T + 1;
      const tampered = await post(sign({ nowMs: now }), '{"x": 1}');
      assert.equal(tampered.statusCode, 401);
      assert.equal(tampered.json().message, 'bad_signature');

      const withQuery = await post(
        sign({ nowMs: now, path: '/registry?a=1' }),
        body,
        '/registry?a=1',
      );
      assert.equal(withQuery.statusCode, 200);

      const state = await post(sign({ nowMs: now }, aurora));
      assert.equal(state.statusCode, 401);
      assert.equal(state.json().message, 'forbidden_sender');

      const cedar = await post(sign({ nowMs: now }, randomIdentity('cedar', 'county')));
      assert.equal(cedar.json().message, 'unknown_sender');

      const missing = await post({});
      assert.equal(missing.statusCode, 401);
      assert.equal(missing.json().message, 'missing_headers');

      now = T + 10 * 60_000;
      const stale = await post(sign());
      assert.equal(stale.json().message, 'stale_timestamp');

      // A signature made over an empty body, re-sent with a text/plain body of the attacker's
      // choosing: the body must never reach the handler unsigned.
      now = T + 20 * 60_000;
      const emptySig = sign({ nowMs: now, body: new Uint8Array(0) });
      const textPlain = await app.inject({
        method: 'POST',
        url: '/registry',
        payload: 'attacker-chosen body',
        headers: { 'content-type': 'text/plain', ...emptySig },
      });
      assert.equal(textPlain.statusCode, 415);
      const other = await app.inject({
        method: 'POST',
        url: '/registry',
        payload: 'x=1',
        headers: { 'content-type': 'application/x-www-form-urlencoded', ...emptySig },
      });
      assert.equal(other.statusCode, 415);
      // A body-less POST signed over the empty body still works.
      const bodiless = await app.inject({ method: 'POST', url: '/registry', headers: emptySig });
      assert.equal(bodiless.statusCode, 200);
    } finally {
      await app.close();
    }
  });

  it('refuses a body it holds no raw bytes for, even without registerRawBody', async () => {
    const cfg = withPublicKeys(repoConfig(), { pine: pine.publicKeyB64u });
    const app = Fastify({ logger: false }); // default parsers, text/plain included
    let reached = false;
    app.post(
      '/registry',
      {
        preHandler: requireTierSignature({
          audience: 'aurora',
          jurisdictions: cfg,
          allowedKinds: ['county'],
          maxSkewMs: 60_000,
          now: () => T,
        }),
      },
      async () => {
        reached = true;
        return { ok: true };
      },
    );
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/registry',
        payload: 'attacker-chosen body',
        headers: { 'content-type': 'text/plain', ...sign({ body: new Uint8Array(0) }) },
      });
      assert.equal(res.statusCode, 401);
      assert.deepEqual(res.json(), { error: 'bad_tier_signature', message: 'unsigned_body' });
      assert.equal(reached, false);
    } finally {
      await app.close();
    }
  });
});
