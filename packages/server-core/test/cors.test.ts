import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { getTier } from '@vs/shared';
import {
  buildTierApp,
  corsOriginsFor,
  createBoardStore,
  createPool,
  installCors,
  installErrorHandlers,
  type Pool,
} from '../src/index.js';
import { randomIdentity, repoConfig } from './helpers/fixtures.js';

const ORIGIN = 'http://localhost:5173';

describe('corsOriginsFor', () => {
  it('is exactly the configured web origin for the mode', () => {
    const cfg = repoConfig();
    assert.deepEqual(corsOriginsFor(cfg, 'dev'), [cfg.web.dev.origin]);
    assert.deepEqual(corsOriginsFor(cfg, 'production'), [cfg.web.production.origin]);
  });
});

describe('installCors', () => {
  let app: FastifyInstance;
  before(async () => {
    app = Fastify({ logger: false });
    installErrorHandlers(app);
    installCors(app, [ORIGIN]);
    app.get('/thing', async () => ({ ok: true }));
    app.post('/thing', async () => ({ posted: true }));
    await app.ready();
  });
  after(async () => {
    await app.close();
  });

  it('tags responses for the allowed origin only', async () => {
    const res = await app.inject({ method: 'GET', url: '/thing', headers: { origin: ORIGIN } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['access-control-allow-origin'], ORIGIN);
    assert.equal(res.headers.vary, 'Origin');
    assert.equal(res.headers['access-control-expose-headers'], 'retry-after');
    assert.equal(res.headers['access-control-allow-credentials'], undefined);

    for (const origin of ['http://evil.example', 'http://localhost:5174', 'null']) {
      const other = await app.inject({ method: 'GET', url: '/thing', headers: { origin } });
      assert.equal(other.statusCode, 200, 'still served; the browser blocks the read');
      assert.equal(other.headers['access-control-allow-origin'], undefined);
    }
    const none = await app.inject({ method: 'GET', url: '/thing' });
    assert.equal(none.headers['access-control-allow-origin'], undefined);
  });

  it('answers an allowed preflight with 204', async () => {
    for (const method of ['GET', 'POST']) {
      const res = await app.inject({
        method: 'OPTIONS',
        url: '/thing',
        headers: {
          origin: ORIGIN,
          'access-control-request-method': method,
          'access-control-request-headers': 'authorization, content-type',
        },
      });
      assert.equal(res.statusCode, 204);
      assert.equal(res.headers['access-control-allow-origin'], ORIGIN);
      assert.equal(res.headers['access-control-allow-methods'], 'GET, POST');
      assert.equal(res.headers['access-control-allow-headers'], 'authorization, content-type');
      assert.equal(res.headers['access-control-max-age'], '600');
      assert.match(String(res.headers.vary), /Origin/);
      assert.equal(res.headers['access-control-allow-credentials'], undefined);
    }
  });

  it('refuses any other preflight with 403 cors_forbidden', async () => {
    const cases: Record<string, string>[] = [
      { origin: 'http://evil.example', 'access-control-request-method': 'POST' },
      { origin: ORIGIN, 'access-control-request-method': 'DELETE' },
      { origin: ORIGIN, 'access-control-request-method': 'PUT' },
      { origin: ORIGIN },
      { 'access-control-request-method': 'GET' },
    ];
    for (const headers of cases) {
      const res = await app.inject({ method: 'OPTIONS', url: '/a/b/c', headers });
      assert.equal(res.statusCode, 403, JSON.stringify(headers));
      assert.deepEqual(res.json(), { error: 'cors_forbidden' });
    }
  });
});

describe('buildTierApp installs CORS for its web mode', () => {
  const cfg = repoConfig();
  const identity = randomIdentity('pine', 'county');
  let pool: Pool;
  before(() => {
    pool = createPool('postgres://app:pw@127.0.0.1:1/vote_test_county', 1);
  });
  after(async () => {
    await pool.end();
  });

  for (const mode of ['dev', 'production'] as const) {
    it(mode, async () => {
      const app = buildTierApp({
        tier: getTier(cfg, 'pine'),
        jurisdictions: cfg,
        identity,
        pool,
        board: createBoardStore(identity),
        reconciler: null,
        logger: false,
        ...(mode === 'production' ? { webMode: mode } : {}),
      });
      try {
        const origin = cfg.web[mode].origin;
        const wrong = cfg.web[mode === 'dev' ? 'production' : 'dev'].origin;
        const ok = await app.inject({
          method: 'OPTIONS',
          url: '/board',
          headers: { origin, 'access-control-request-method': 'GET' },
        });
        assert.equal(ok.statusCode, 204);
        const no = await app.inject({
          method: 'OPTIONS',
          url: '/board',
          headers: { origin: wrong, 'access-control-request-method': 'GET' },
        });
        assert.equal(no.statusCode, 403);
      } finally {
        await app.close();
      }
    });
  }
});
