import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { bytesToB64u } from '@vs/crypto/ledger';
import {
  createPeerClient,
  installErrorHandlers,
  registerRawBody,
  requireTierSignature,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  type PeerClient,
} from '../src/index.js';
import { randomIdentity, repoConfig, withPublicKeys } from './helpers/fixtures.js';

const pine = randomIdentity('pine', 'county');
const cfg = withPublicKeys(repoConfig(), { pine: bytesToB64u(pine.publicKey) });
const EchoSchema = z.strictObject({ got: z.unknown(), method: z.string(), url: z.string() });

describe('createPeerClient', () => {
  let app: FastifyInstance;
  let base: string;
  const seen: { headers: Record<string, unknown>; raw: string | undefined }[] = [];

  before(async () => {
    app = Fastify({ logger: false });
    registerRawBody(app);
    installErrorHandlers(app);
    const signed = {
      preHandler: requireTierSignature({
        audience: 'aurora',
        jurisdictions: cfg,
        allowedKinds: ['county'],
        maxSkewMs: 60_000,
      }),
    };
    const echo = async (request: {
      body: unknown;
      method: string;
      url: string;
      headers: Record<string, unknown>;
      rawBody?: Buffer;
    }) => {
      seen.push({ headers: request.headers, raw: request.rawBody?.toString('utf8') });
      return { got: request.body ?? null, method: request.method, url: request.url };
    };
    app.post('/echo', signed, echo);
    app.get('/items', signed, echo);
    app.post('/created', signed, async (_request, reply) => reply.code(201).send({ id: 1 }));
    app.get('/conflict', async (_request, reply) =>
      reply.code(409).send({ error: 'invalid_status', message: 'secret detail' }),
    );
    app.get('/plain-error', async (_request, reply) => reply.code(502).send('upstream broke'));
    app.get('/not-json', async (_request, reply) =>
      reply.header('content-type', 'application/json').send('{nope'),
    );
    app.get('/wrong-shape', async () => ({ unexpected: true }));
    app.get('/big', async () => ({ data: 'x'.repeat(5_000) }));
    app.get('/slow', async () => {
      await new Promise((r) => setTimeout(r, 1_000));
      return { got: null, method: 'GET', url: '/slow' };
    });
    app.get('/redirect', async (_request, reply) => reply.redirect('/items'));
    await app.listen({ host: '127.0.0.1', port: 0 });
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await app.close();
  });

  const client = (over: Partial<Parameters<typeof createPeerClient>[0]> = {}): PeerClient =>
    createPeerClient({
      identity: pine,
      peerBaseUrl: (id) => {
        if (id !== 'aurora') throw new Error(`no URL for peer ${id}`);
        return `${base}/`;
      },
      timeoutMs: 2_000,
      ...over,
    });

  it('signs a POST over the exact body bytes; the receiver verifies it', async () => {
    const r = await client().call('aurora', {
      method: 'POST',
      path: '/echo',
      body: { b: 2, a: 'ü' },
      schema: EchoSchema,
    });
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { got: { b: 2, a: 'ü' }, method: 'POST', url: '/echo' });
    const last = seen.at(-1);
    assert.equal(last?.raw, JSON.stringify({ b: 2, a: 'ü' }));
    assert.equal(last?.headers['content-type'], 'application/json');
    assert.equal(last?.headers.accept, 'application/json');
  });

  it('POST without a body sends {}; GET with a query string is signed as sent', async () => {
    const p = await client().call('aurora', { method: 'POST', path: '/echo', schema: EchoSchema });
    assert.ok(p.ok);
    assert.deepEqual(p.body.got, {});
    const g = await client().call('aurora', {
      method: 'GET',
      path: '/items?after=5&limit=10',
      schema: EchoSchema,
    });
    assert.ok(g.ok, JSON.stringify(g));
    assert.equal(g.body.url, '/items?after=5&limit=10');
    assert.equal(seen.at(-1)?.headers['content-type'], undefined);
  });

  it('two identical calls in one millisecond get distinct timestamps (no replay rejection)', async () => {
    // A clock frozen at one millisecond (within the receiver's allowed skew).
    const frozen = Date.now();
    const c2 = client({ now: () => frozen });
    const [a, b] = await Promise.all([
      c2.call('aurora', { method: 'POST', path: '/echo', body: { same: 1 }, schema: EchoSchema }),
      c2.call('aurora', { method: 'POST', path: '/echo', body: { same: 1 }, schema: EchoSchema }),
    ]);
    assert.ok(a.ok && b.ok, JSON.stringify([a, b]));
    const stamps = seen.slice(-2).map((s) => Number(s.headers[TIMESTAMP_HEADER]));
    assert.equal(new Set(stamps).size, 2);
    assert.notEqual(seen.at(-1)?.headers[SIGNATURE_HEADER], seen.at(-2)?.headers[SIGNATURE_HEADER]);
  });

  it('okStatuses', async () => {
    const r = await client().call('aurora', {
      method: 'POST',
      path: '/created',
      schema: z.object({ id: z.number() }),
    });
    assert.ok(r.ok);
    assert.equal(r.status, 201);
    const strict = await client().call('aurora', {
      method: 'POST',
      path: '/created',
      schema: z.object({ id: z.number() }),
      okStatuses: [200],
    });
    assert.deepEqual(strict, {
      ok: false,
      kind: 'http',
      status: 201,
      errorCode: null,
      message: 'aurora: HTTP 201',
    });
  });

  it('http errors carry the status and error code, never the body text', async () => {
    const r = await client().call('aurora', {
      method: 'GET',
      path: '/conflict',
      schema: z.unknown(),
    });
    assert.deepEqual(r, {
      ok: false,
      kind: 'http',
      status: 409,
      errorCode: 'invalid_status',
      message: 'aurora: HTTP 409',
    });
    const plain = await client().call('aurora', {
      method: 'GET',
      path: '/plain-error',
      schema: z.unknown(),
    });
    assert.ok(!plain.ok);
    assert.equal(plain.kind, 'http');
    assert.equal(plain.errorCode, null);
    assert.ok(!plain.message.includes('upstream'));
  });

  it('a wrong signature target is an http 401 from the receiver', async () => {
    // Signed for 'aurora' but addressed as 'federal' (audience mismatch at the receiver).
    const c = client({ peerBaseUrl: () => base });
    const r = await c.call('federal', { method: 'POST', path: '/echo', schema: EchoSchema });
    assert.ok(!r.ok);
    assert.equal(r.kind, 'http');
    assert.equal(r.status, 401);
    assert.equal(r.errorCode, 'bad_tier_signature');
  });

  it('bad_response: not JSON, wrong shape, too large', async () => {
    for (const path of ['/not-json', '/wrong-shape']) {
      const r = await client().call('aurora', { method: 'GET', path, schema: EchoSchema });
      assert.ok(!r.ok);
      assert.equal(r.kind, 'bad_response', path);
      assert.equal(r.status, 200);
    }
    const big = await client({ maxBodyBytes: 1_000 }).call('aurora', {
      method: 'GET',
      path: '/big',
      schema: z.unknown(),
    });
    assert.ok(!big.ok);
    assert.equal(big.kind, 'bad_response');
  });

  it('timeout, network, redirect and unknown peer never throw', async () => {
    const slow = await client({ timeoutMs: 100 }).call('aurora', {
      method: 'GET',
      path: '/slow',
      schema: EchoSchema,
    });
    assert.ok(!slow.ok);
    assert.equal(slow.kind, 'timeout');
    assert.equal(slow.status, null);

    const redirect = await client().call('aurora', {
      method: 'GET',
      path: '/redirect',
      schema: z.unknown(),
    });
    assert.ok(!redirect.ok);
    assert.equal(redirect.kind, 'network');

    const unknown = await client().call('nowhere', {
      method: 'GET',
      path: '/x',
      schema: z.unknown(),
    });
    assert.ok(!unknown.ok);
    assert.equal(unknown.kind, 'network');

    const refused = await client({ peerBaseUrl: () => 'http://127.0.0.1:1' }).call('aurora', {
      method: 'GET',
      path: '/x',
      schema: z.unknown(),
    });
    assert.ok(!refused.ok);
    assert.equal(refused.kind, 'network');

    const throwingFetch = (async () => {
      throw new TypeError('boom');
    }) as unknown as typeof fetch;
    const r = await client({ fetch: throwingFetch }).call('aurora', {
      method: 'GET',
      path: '/items',
      schema: z.unknown(),
    });
    assert.ok(!r.ok);
    assert.equal(r.kind, 'network');
  });
});
