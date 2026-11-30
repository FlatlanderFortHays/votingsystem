import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { ApiError, createApiClient, type FetchLike } from '../src/lib/api.js';
import { describeError, isSessionEnded, passkeyErrorMessage } from '../src/lib/messages.js';
import { TierNotDeployedError } from '../src/lib/tiers.js';
import { cfg, deployedConfig } from './helpers.js';

const TOKEN = 'C'.repeat(42) + 'Q';

interface Recorded {
  url: string;
  init: RequestInit;
}

function mockFetch(respond: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Recorded[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return respond(url, init);
  };
  return { fetch, calls };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function headersOf(init: RequestInit): Record<string, string> {
  return init.headers as Record<string, string>;
}

async function rejectsWith(p: Promise<unknown>, check: (e: ApiError) => void): Promise<void> {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof ApiError, `expected ApiError, got ${String(err)}`);
    check(err);
    return true;
  });
}

const created = () => ({
  applicationId: randomUUID(),
  countyId: 'pine',
  status: 'submitted',
  statusToken: TOKEN,
  submittedAt: '2026-11-30T12:00:00.000Z',
});

const identity = {
  givenName: 'Test',
  familyName: 'Person',
  dateOfBirth: '1980-01-02',
  addressLine1: '1 Main St',
  city: 'Pine Falls',
  postalCode: '12345',
  licenceNumber: 'AU01000000',
  ssn4: '1234',
};

describe('api client', () => {
  it('POSTs JSON to the dev proxy path and validates the response', async () => {
    const body = created();
    const { fetch, calls } = mockFetch(() => json(201, body));
    const api = createApiClient({ cfg, mode: 'dev', fetch });
    const result = await api.submitApplication('pine', identity);
    assert.deepEqual(result, body);
    assert.equal(calls.length, 1);
    const call = calls[0] as Recorded;
    assert.equal(call.url, '/api/county/pine/applications');
    assert.equal(call.init.method, 'POST');
    assert.equal(headersOf(call.init)['content-type'], 'application/json');
    assert.equal(headersOf(call.init).authorization, undefined);
    assert.deepEqual(JSON.parse(call.init.body as string), { countyId: 'pine', identity });
  });

  it('sends an empty JSON object for empty POSTs and the Bearer token', async () => {
    const { fetch, calls } = mockFetch(() => json(200, { ok: true }));
    const api = createApiClient({ cfg, mode: 'dev', fetch });
    assert.deepEqual(await api.logout('cedar', TOKEN), { ok: true });
    const call = calls[0] as Recorded;
    assert.equal(call.url, '/api/county/cedar/logout');
    assert.equal(call.init.body, '{}');
    assert.equal(headersOf(call.init)['content-type'], 'application/json');
    assert.equal(headersOf(call.init).authorization, `Bearer ${TOKEN}`);
  });

  it('sends the status token as a Bearer header, never in the URL', async () => {
    const applicationId = randomUUID();
    const view = {
      applicationId,
      countyId: 'pine',
      status: 'registered',
      reason: null,
      submittedAt: '2026-11-30T12:00:00.000Z',
      updatedAt: '2026-11-30T12:05:00.000Z',
    };
    const { fetch, calls } = mockFetch(() => json(200, view));
    const api = createApiClient({ cfg, mode: 'dev', fetch });
    assert.deepEqual(await api.applicationStatus('pine', applicationId, TOKEN), view);
    const call = calls[0] as Recorded;
    assert.equal(call.url, `/api/county/pine/applications/${applicationId}/status`);
    assert.equal(call.init.method, 'GET');
    assert.equal(call.init.body, undefined);
    assert.equal(headersOf(call.init).authorization, `Bearer ${TOKEN}`);
    assert.ok(!call.url.includes(TOKEN));
  });

  it('uses the enrollment code body or the session for register options', async () => {
    const { fetch, calls } = mockFetch(() => json(500, {}));
    const api = createApiClient({ cfg, mode: 'dev', fetch });
    await assert.rejects(api.passkeyRegisterOptions('pine', { enrollmentCode: 'ABCD-EFGH-JKMN' }));
    await assert.rejects(api.passkeyRegisterOptions('pine', { token: TOKEN }));
    const [byCode, bySession] = calls as [Recorded, Recorded];
    assert.deepEqual(JSON.parse(byCode.init.body as string), { enrollmentCode: 'ABCD-EFGH-JKMN' });
    assert.equal(headersOf(byCode.init).authorization, undefined);
    assert.deepEqual(JSON.parse(bySession.init.body as string), {});
    assert.equal(headersOf(bySession.init).authorization, `Bearer ${TOKEN}`);
  });

  it('maps { error, message } bodies to ApiError', async () => {
    const { fetch } = mockFetch(() => json(400, { error: 'invalid_code', message: 'bad code' }));
    const api = createApiClient({ cfg, mode: 'dev', fetch });
    await rejectsWith(api.passkeyRegisterOptions('pine', { enrollmentCode: 'x' }), (e) => {
      assert.equal(e.status, 400);
      assert.equal(e.code, 'invalid_code');
      assert.equal(e.message, 'bad code');
      assert.match(describeError(e), /enrollment code is not valid/);
    });
  });

  it('maps 429 with retry-after', async () => {
    const { fetch } = mockFetch(() =>
      json(429, { error: 'rate_limited' }, { 'retry-after': '42' }),
    );
    const api = createApiClient({ cfg, mode: 'dev', fetch });
    await rejectsWith(api.loginOptions('pine'), (e) => {
      assert.equal(e.status, 429);
      assert.equal(e.code, 'rate_limited');
      assert.equal(e.retryAfterSeconds, 42);
      assert.match(describeError(e), /42 seconds/);
    });
  });

  it('maps non-JSON error bodies to http_<status>', async () => {
    const { fetch } = mockFetch(() => new Response('<html>oops</html>', { status: 502 }));
    const api = createApiClient({ cfg, mode: 'dev', fetch });
    await rejectsWith(api.loginOptions('pine'), (e) => {
      assert.equal(e.status, 502);
      assert.equal(e.code, 'http_502');
      assert.equal(e.retryAfterSeconds, null);
    });
  });

  it('maps 401 to a session-ended error', async () => {
    const { fetch } = mockFetch(() => json(401, { error: 'session_expired' }));
    const api = createApiClient({ cfg, mode: 'dev', fetch });
    await rejectsWith(api.getSession('pine', TOKEN), (e) => {
      assert.equal(e.status, 401);
      assert.ok(isSessionEnded(e));
    });
  });

  it('maps a network failure to status 0', async () => {
    const fetch: FetchLike = () => Promise.reject(new TypeError('Failed to fetch'));
    const api = createApiClient({ cfg, mode: 'dev', fetch });
    await rejectsWith(api.loginOptions('pine'), (e) => {
      assert.equal(e.status, 0);
      assert.equal(e.code, 'network_error');
    });
  });

  it('rejects a 2xx response that does not match the schema', async () => {
    const { fetch } = mockFetch(() => json(200, { ok: true, extra: 1 }));
    const api = createApiClient({ cfg, mode: 'dev', fetch });
    await rejectsWith(api.logout('pine', TOKEN), (e) => {
      assert.equal(e.code, 'bad_response');
      assert.equal(e.status, 200);
    });
    const { fetch: notJson } = mockFetch(() => new Response('hello', { status: 200 }));
    const api2 = createApiClient({ cfg, mode: 'dev', fetch: notJson });
    await rejectsWith(api2.logout('pine', TOKEN), (e) => assert.equal(e.code, 'bad_response'));
  });

  it('uses publicUrl in production and refuses an undeployed tier without fetching', async () => {
    const { fetch, calls } = mockFetch(() => json(200, { ok: true }));
    const prod = createApiClient({ cfg: deployedConfig(), mode: 'production', fetch });
    await prod.logout('harbor', TOKEN);
    assert.equal(calls[0]?.url, 'https://harbor.tiers.example/logout');

    const notDeployed = createApiClient({ cfg, mode: 'production', fetch });
    await assert.rejects(notDeployed.logout('pine', TOKEN), TierNotDeployedError);
    assert.equal(calls.length, 1);
  });

  it('url-encodes application ids in paths', async () => {
    const { fetch, calls } = mockFetch(() => json(404, { error: 'not_found' }));
    const api = createApiClient({ cfg, mode: 'dev', fetch });
    await assert.rejects(api.approve('pine', TOKEN, '../session'));
    assert.equal(calls[0]?.url, '/api/county/pine/registrar/applications/..%2Fsession/approve');
  });
});

describe('passkey error messages', () => {
  it('explains cancelled and duplicate ceremonies', () => {
    const cancelled = Object.assign(new Error('x'), { name: 'NotAllowedError' });
    assert.match(passkeyErrorMessage(cancelled) ?? '', /cancelled or timed out/);
    const dup = Object.assign(new Error('x'), {
      name: 'InvalidStateError',
      code: 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED',
    });
    assert.match(passkeyErrorMessage(dup) ?? '', /already has a passkey/);
    assert.match(describeError(dup), /already has a passkey/);
    assert.equal(passkeyErrorMessage(new Error('other')), null);
  });
});
