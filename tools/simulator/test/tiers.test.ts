// The simulator's tier client (Phase 4a spec 7.1): parsed answers, retries with backoff on
// network errors, 429 (retry-after) and 503, at most 5 tries, refused redirects, errors that carry
// the tier id and error code but never a body, and the 401 re-login of an actor session.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { ActorSession } from '../src/actors.js';
import { createTierClient, MAX_TRIES, neverSent, NO_ANSWER, TierError } from '../src/tiers.js';
import { VirtualAuthenticator } from '@vs/virtual-authenticator';

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

function client(responses: (() => Response | Promise<Response>)[], seen: Request[] = []) {
  let i = 0;
  const fetchStub: typeof fetch = async (input, init) => {
    seen.push(new Request(input as string, init));
    const next = responses[Math.min(i, responses.length - 1)];
    i += 1;
    if (next === undefined) throw new Error('no response');
    return next();
  };
  return {
    client: createTierClient({
      baseUrl: (id) => `http://127.0.0.1:1/${id}`,
      timeoutMs: 1000,
      origin: 'http://localhost:5173',
      fetch: fetchStub,
      backoffBaseMs: 1,
    }),
    calls: () => i,
  };
}

const Ok = z.strictObject({ ok: z.literal(true) });
const signal = new AbortController().signal;

describe('tier client', () => {
  it('sends JSON with the website origin and parses the answer', async () => {
    const seen: Request[] = [];
    const { client: c } = client([() => json(200, { ok: true })], seen);
    const out = await c.call(
      'pine',
      { method: 'POST', path: '/x', body: { a: 1 }, token: 'tok', schema: Ok },
      signal,
    );
    assert.deepEqual(out, { ok: true });
    const req = seen[0] as Request;
    assert.equal(req.url, 'http://127.0.0.1:1/pine/x');
    assert.equal(req.headers.get('content-type'), 'application/json');
    assert.equal(req.headers.get('authorization'), 'Bearer tok');
    assert.equal(req.headers.get('origin'), 'http://localhost:5173');
    assert.equal(req.redirect, 'manual');
    assert.deepEqual(await req.json(), { a: 1 });
  });

  it('retries network errors, 429 and 503 and then succeeds', async () => {
    const { client: c, calls } = client([
      () => {
        throw new TypeError('fetch failed');
      },
      () => json(429, { error: 'rate_limited' }, { 'retry-after': '0' }),
      () => json(503, { error: 'state_unavailable' }),
      () => json(200, { ok: true }),
    ]);
    assert.deepEqual(await c.call('pine', { method: 'GET', path: '/x', schema: Ok }, signal), {
      ok: true,
    });
    assert.equal(calls(), 4);
  });

  it('gives up after 5 tries: unreachable, or the last status', async () => {
    const down = client([
      () => {
        throw new TypeError('fetch failed');
      },
    ]);
    await assert.rejects(
      down.client.call('pine', { method: 'GET', path: '/x', schema: Ok }, signal),
      (e: unknown) =>
        e instanceof TierError && e.code === 'tier_unreachable' && e.tierId === 'pine',
    );
    assert.equal(down.calls(), MAX_TRIES);
    const busy = client([() => json(503, { error: 'state_unavailable' })]);
    await assert.rejects(
      busy.client.call('pine', { method: 'GET', path: '/x', schema: Ok }, signal),
      (e: unknown) =>
        e instanceof TierError && e.status === 503 && e.errorCode === 'state_unavailable',
    );
    assert.equal(busy.calls(), MAX_TRIES);
  });

  it('fails other errors at once with the code only, never the body text', async () => {
    const { client: c, calls } = client([
      () => json(400, { error: 'bad_request', message: 'identity.ssn4: 1234 is secret' }),
    ]);
    await assert.rejects(
      c.call('pine', { method: 'POST', path: '/x', schema: Ok }, signal),
      (e: unknown) => {
        assert.ok(e instanceof TierError);
        assert.equal(e.code, 'tier_error');
        assert.equal(e.message, 'pine answered 400 bad_request');
        assert.equal(e.message.includes('1234'), false);
        return true;
      },
    );
    assert.equal(calls(), 1);
  });

  it('refuses redirects and answers that do not match the schema', async () => {
    const redirect = client([
      () => new Response(null, { status: 302, headers: { location: 'http://evil.example/' } }),
    ]);
    await assert.rejects(
      redirect.client.call('pine', { method: 'GET', path: '/x', schema: Ok }, signal),
      (e: unknown) => e instanceof TierError && e.errorCode === 'redirect_refused',
    );
    const odd = client([() => json(200, { ok: 'yes', secret: 'x' })]);
    await assert.rejects(
      odd.client.call('pine', { method: 'GET', path: '/x', schema: Ok }, signal),
      (e: unknown) => e instanceof TierError && e.errorCode === 'invalid_answer',
    );
  });

  it('stops at once when the job is aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const { client: c, calls } = client([() => json(200, { ok: true })]);
    await assert.rejects(
      c.call('pine', { method: 'GET', path: '/x', schema: Ok }, controller.signal),
      {
        name: 'InterruptedError',
      },
    );
    assert.equal(calls(), 0);
  });

  it('never repeats a creating request (once) that may have reached the tier', async () => {
    // A lost answer (no cause: the request may have been sent): one try, then no_answer.
    const lost = client([
      () => {
        throw new TypeError('fetch failed');
      },
    ]);
    await assert.rejects(
      lost.client.call('pine', { method: 'POST', path: '/x', schema: Ok, once: true }, signal),
      (e: unknown) =>
        e instanceof TierError &&
        e.code === 'tier_unreachable' &&
        e.errorCode === NO_ANSWER &&
        /may have applied/.test(e.message),
    );
    assert.equal(lost.calls(), 1);

    // A refused connection never sent it: retried as usual.
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const retried = client([
      () => {
        throw new TypeError('fetch failed', { cause: refused });
      },
      () => json(200, { ok: true }),
    ]);
    assert.deepEqual(
      await retried.client.call(
        'pine',
        { method: 'POST', path: '/x', schema: Ok, once: true },
        signal,
      ),
      { ok: true },
    );
    assert.equal(retried.calls(), 2);
    assert.equal(neverSent(new TypeError('fetch failed', { cause: refused })), true);
    assert.equal(
      neverSent(new TypeError('fetch failed', { cause: new AggregateError([refused, refused]) })),
      true,
    );
    assert.equal(neverSent(new TypeError('fetch failed')), false);
    assert.equal(neverSent(new DOMException('timed out', 'TimeoutError')), false);
  });

  it('a creating request (once) already sent is not cut off by the job abort', async () => {
    const controller = new AbortController();
    const seen: Request[] = [];
    const slow = client(
      [
        async () => {
          controller.abort(); // Ctrl+C while the tier is committing
          await new Promise((r) => setTimeout(r, 50));
          return json(201, { ok: true });
        },
      ],
      seen,
    );
    assert.deepEqual(
      await slow.client.call(
        'pine',
        { method: 'POST', path: '/x', schema: Ok, once: true },
        controller.signal,
      ),
      { ok: true },
    );
    assert.equal((seen[0] as Request).signal.aborted, false);
    // An ordinary request is cut off.
    const plain = client([() => json(200, { ok: true })], seen);
    await assert.rejects(
      plain.client.call('pine', { method: 'POST', path: '/x', schema: Ok }, controller.signal),
      { name: 'InterruptedError' },
    );
  });
});

describe('ActorSession', () => {
  it('logs in once, re-logs in once on a 401 and checks the session role', async () => {
    const va = new VirtualAuthenticator({ origin: 'http://localhost:5173', rpId: 'localhost' });
    // A registered credential is needed for getAssertion: create one against fake options.
    va.createCredential({
      challenge: 'c'.repeat(43),
      rp: { name: 'VotingSystem', id: 'localhost' },
      user: { id: 'dXNlcg', name: 'pine-registrar-x', displayName: 'Pine' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
    });
    const session = (role: string, countyId: string, token: string) =>
      json(200, {
        token,
        session: {
          role,
          countyId,
          label: 'pine-registrar-abc',
          createdAt: '2026-12-01T00:00:00.000Z',
          expiresAt: '2026-12-01T08:00:00.000Z',
          idleExpiresAt: '2026-12-01T00:30:00.000Z',
        },
      });
    const loginOptions = () =>
      json(200, {
        challengeId: '00000000-0000-4000-8000-000000000001',
        options: { challenge: 'c'.repeat(43), rpId: 'localhost' },
      });
    const t1 = 'A'.repeat(42) + 'A';
    const t2 = 'B'.repeat(42) + 'A';
    const seen: Request[] = [];
    const { client: c } = client(
      [
        loginOptions,
        () => session('registrar', 'pine', t1),
        () => json(401, { error: 'unauthenticated' }),
        loginOptions,
        () => session('registrar', 'pine', t2),
        () => json(200, { ok: true }),
      ],
      seen,
    );
    const actor = new ActorSession(c, 'pine', va, { role: 'registrar', countyId: 'pine' });
    assert.deepEqual(
      await actor.call({ method: 'GET', path: '/registrar/queue', schema: Ok }, signal),
      {
        ok: true,
      },
    );
    const auth = seen.map((r) => r.headers.get('authorization'));
    assert.deepEqual(auth, [null, null, `Bearer ${t1}`, null, null, `Bearer ${t2}`]);

    const wrong = client([loginOptions, () => session('voter', 'pine', t1)]);
    const voterActor = new ActorSession(wrong.client, 'pine', va, {
      role: 'registrar',
      countyId: 'pine',
    });
    await assert.rejects(voterActor.login(signal), { name: 'WrongSessionError' });
    assert.equal(voterActor.loggedIn, false);
  });
});
