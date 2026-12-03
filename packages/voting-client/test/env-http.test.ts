// Topology, pinned keys, tierRequest and the retry schedule.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { OkSchema } from '@vs/shared';
import {
  AbortedError,
  BROWSER_RETRY,
  pinnedTierKey,
  retryDelayMs,
  SIMULATOR_RETRY,
  TierCallError,
  tierIdFor,
  tierRequest,
  tiersForCounty,
  TIER_ROLES,
  type VotingClientEnv,
} from '../src/index.js';
import { CFG, json, tierUrl } from './fixtures.js';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

describe('env and topology', () => {
  test('tiersForCounty / tierIdFor', () => {
    assert.deepEqual(TIER_ROLES, ['county', 'state', 'federal']);
    assert.deepEqual(tiersForCounty(CFG, 'pine'), {
      county: 'pine',
      state: 'aurora',
      federal: 'federal',
    });
    assert.deepEqual(tiersForCounty(CFG, 'harbor'), {
      county: 'harbor',
      state: 'borealis',
      federal: 'federal',
    });
    assert.equal(tierIdFor(CFG, 'cedar', 'state'), 'aurora');
    assert.throws(() => tiersForCounty(CFG, 'nowhere'));
    assert.throws(() => tiersForCounty(CFG, 'aurora')); // a state is not a county
  });

  test('pinnedTierKey comes from config; null throws', () => {
    assert.equal(pinnedTierKey(CFG, 'aurora'), CFG.states[0]!.publicKey);
    const cfg = structuredClone(CFG);
    cfg.states[0]!.counties[0]!.publicKey = null;
    assert.throws(() => pinnedTierKey(cfg, 'pine'), /no public key/);
    assert.throws(() => pinnedTierKey(CFG, 'nowhere'));
  });

  test('the library is browser-safe: no Node API, no storage, no AbortSignal.any/.timeout', () => {
    for (const file of readdirSync(SRC)) {
      const text = readFileSync(join(SRC, file), 'utf8');
      assert.doesNotMatch(text, /from 'node:|require\(/, file);
      assert.doesNotMatch(
        text,
        /localStorage|sessionStorage|indexedDB|document\.cookie|caches\./,
        file,
      );
      assert.doesNotMatch(text, /AbortSignal\.(any|timeout)/, file);
      assert.doesNotMatch(text, /console\./, file);
      assert.doesNotMatch(text, /Math\.random/, file);
    }
  });
});

type Seen = { url: string; init: RequestInit };
function envWith(handler: (s: Seen) => Promise<Response>): { env: VotingClientEnv; seen: Seen[] } {
  const seen: Seen[] = [];
  return {
    seen,
    env: {
      cfg: CFG,
      tierUrl,
      headers: { origin: 'http://localhost:5173' },
      fetch: async (url, init) => {
        const s = { url, init };
        seen.push(s);
        return handler(s);
      },
    },
  };
}
const Schema = OkSchema;

describe('tierRequest', () => {
  test('2xx: parsed with the schema; headers, no-store, no redirects', async () => {
    const { env, seen } = envWith(async () => json(200, { ok: true }));
    const got = await tierRequest(env, 'pine', {
      method: 'POST',
      path: '/x',
      body: { a: 1 },
      token: 'tok',
      schema: Schema,
    });
    assert.deepEqual(got, { ok: true });
    const s = seen[0]!;
    assert.equal(s.url, 'http://tiers.test/api/county/pine/x');
    assert.equal(s.init.method, 'POST');
    assert.equal(s.init.body, '{"a":1}');
    assert.equal(s.init.cache, 'no-store');
    assert.equal(s.init.redirect, 'error');
    const h = s.init.headers as Record<string, string>;
    assert.equal(h.accept, 'application/json');
    assert.equal(h['content-type'], 'application/json');
    assert.equal(h.authorization, 'Bearer tok');
    assert.equal(h.origin, 'http://localhost:5173');
  });

  test('GET has no body and no content-type; rawBody is sent as is', async () => {
    const { env, seen } = envWith(async () => json(200, { ok: true }));
    await tierRequest(env, 'federal', { method: 'GET', path: '/y', schema: Schema });
    assert.equal(seen[0]!.url, 'http://tiers.test/api/federal/y');
    assert.equal(seen[0]!.init.body, undefined);
    assert.equal((seen[0]!.init.headers as Record<string, string>)['content-type'], undefined);
    await tierRequest(env, 'aurora', {
      method: 'POST',
      path: '/z',
      rawBody: '{"b":2}',
      schema: Schema,
    });
    assert.equal(seen[1]!.init.body, '{"b":2}');
    assert.equal(seen[1]!.url, 'http://tiers.test/api/state/aurora/z');
  });

  test('2xx that fails the schema or is not JSON: bad_response', async () => {
    for (const res of [json(200, { ok: false }), new Response('not json', { status: 200 })]) {
      const { env } = envWith(async () => res);
      await assert.rejects(
        tierRequest(env, 'pine', { method: 'GET', path: '/', schema: Schema }),
        (e: unknown) =>
          e instanceof TierCallError && e.kind === 'bad_response' && e.code === 'bad_response',
      );
    }
  });

  test("4xx: the tier's error code; a body without one gives http_<status>", async () => {
    const { env } = envWith(async () =>
      json(409, { error: 'out_of_order', message: 'secret detail' }),
    );
    await assert.rejects(
      tierRequest(env, 'pine', { method: 'GET', path: '/', schema: Schema }),
      (e: unknown) =>
        e instanceof TierCallError &&
        e.kind === 'http' &&
        e.status === 409 &&
        e.code === 'out_of_order' &&
        !e.retryable &&
        e.retryAfterMs === null &&
        !e.message.includes('secret detail'),
    );
    const { env: env2 } = envWith(async () => new Response('<html>', { status: 502 }));
    await assert.rejects(
      tierRequest(env2, 'pine', { method: 'GET', path: '/', schema: Schema }),
      (e: unknown) => e instanceof TierCallError && e.code === 'http_502' && e.retryable,
    );
  });

  test('429 carries retry-after in milliseconds and is retryable', async () => {
    const { env } = envWith(async () =>
      json(429, { error: 'rate_limited' }, { 'retry-after': '7' }),
    );
    await assert.rejects(
      tierRequest(env, 'pine', { method: 'GET', path: '/', schema: Schema }),
      (e: unknown) =>
        e instanceof TierCallError &&
        e.status === 429 &&
        e.code === 'rate_limited' &&
        e.retryAfterMs === 7000 &&
        e.retryable,
    );
  });

  test('network failure', async () => {
    const { env } = envWith(async () => {
      throw new TypeError('fetch failed');
    });
    await assert.rejects(
      tierRequest(env, 'pine', { method: 'GET', path: '/', schema: Schema }),
      (e: unknown) =>
        e instanceof TierCallError &&
        e.kind === 'network' &&
        e.code === 'network_error' &&
        e.status === null &&
        e.retryable,
    );
  });

  const hang = (s: Seen): Promise<Response> =>
    new Promise((_resolve, reject) => {
      s.init.signal!.addEventListener('abort', () => reject(new DOMException('x', 'AbortError')));
    });

  test('timeout', async () => {
    const { env } = envWith(hang);
    await assert.rejects(
      tierRequest(env, 'pine', { method: 'GET', path: '/', schema: Schema, timeoutMs: 20 }),
      (e: unknown) => e instanceof TierCallError && e.kind === 'timeout' && e.retryable,
    );
  });

  test("the caller's abort gives AbortedError", async () => {
    const { env } = envWith(hang);
    const ac = new AbortController();
    const p = tierRequest(env, 'pine', {
      method: 'GET',
      path: '/',
      schema: Schema,
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 5);
    await assert.rejects(p, (e: unknown) => e instanceof AbortedError && e.name === 'AbortError');
    const done = new AbortController();
    done.abort();
    await assert.rejects(
      tierRequest(env, 'pine', { method: 'GET', path: '/', schema: Schema, signal: done.signal }),
      AbortedError,
    );
  });
});

describe('retryDelayMs', () => {
  test('the schedules', () => {
    assert.deepEqual(BROWSER_RETRY.delaysMs, [1000, 2000, 4000, 8000, 15000, 30000]);
    assert.equal(BROWSER_RETRY.maxAttempts, null);
    assert.equal(SIMULATOR_RETRY.maxAttempts, 8);
  });
  test('delay per retry, capped at the last; retry-after honoured up to the max', () => {
    assert.equal(retryDelayMs(BROWSER_RETRY, 1, null), 1000);
    assert.equal(retryDelayMs(BROWSER_RETRY, 3, null), 4000);
    assert.equal(retryDelayMs(BROWSER_RETRY, 6, null), 30000);
    assert.equal(retryDelayMs(BROWSER_RETRY, 60, null), 30000);
    assert.equal(retryDelayMs(BROWSER_RETRY, 1, 7000), 7000);
    assert.equal(retryDelayMs(BROWSER_RETRY, 3, 1000), 4000);
    assert.equal(retryDelayMs(BROWSER_RETRY, 1, 600_000), 60000);
    assert.equal(retryDelayMs(SIMULATOR_RETRY, 1, 600_000), 10000);
    assert.equal(retryDelayMs(SIMULATOR_RETRY, 2, null), 1000);
  });
});
