import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { ApiError, createApiClient, type FetchLike } from '../src/lib/api.js';
import { describeError, isSessionEnded, passkeyErrorMessage } from '../src/lib/messages.js';
import { TierNotDeployedError, type ApiTarget } from '../src/lib/tiers.js';
import { RECONCILE_SUMMARY_FORMAT } from '@vs/shared';
import { countWorld, ELECTION } from './count-fixtures.js';
import { cfg, deployedConfig } from './helpers.js';

const DEV: ApiTarget = { mode: 'dev', apiOrigin: null };
const PROD: ApiTarget = { mode: 'production', apiOrigin: null };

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
    const api = createApiClient({ cfg, target: DEV, fetch });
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
    const api = createApiClient({ cfg, target: DEV, fetch });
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
    const api = createApiClient({ cfg, target: DEV, fetch });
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
    const api = createApiClient({ cfg, target: DEV, fetch });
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
    const api = createApiClient({ cfg, target: DEV, fetch });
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
    const api = createApiClient({ cfg, target: DEV, fetch });
    await rejectsWith(api.loginOptions('pine'), (e) => {
      assert.equal(e.status, 429);
      assert.equal(e.code, 'rate_limited');
      assert.equal(e.retryAfterSeconds, 42);
      assert.match(describeError(e), /42 seconds/);
    });
  });

  it('maps non-JSON error bodies to http_<status>', async () => {
    const { fetch } = mockFetch(() => new Response('<html>oops</html>', { status: 502 }));
    const api = createApiClient({ cfg, target: DEV, fetch });
    await rejectsWith(api.loginOptions('pine'), (e) => {
      assert.equal(e.status, 502);
      assert.equal(e.code, 'http_502');
      assert.equal(e.retryAfterSeconds, null);
    });
  });

  it('maps 401 to a session-ended error', async () => {
    const { fetch } = mockFetch(() => json(401, { error: 'session_expired' }));
    const api = createApiClient({ cfg, target: DEV, fetch });
    await rejectsWith(api.getSession('pine', TOKEN), (e) => {
      assert.equal(e.status, 401);
      assert.ok(isSessionEnded(e));
    });
  });

  it('maps a network failure to status 0', async () => {
    const fetch: FetchLike = () => Promise.reject(new TypeError('Failed to fetch'));
    const api = createApiClient({ cfg, target: DEV, fetch });
    await rejectsWith(api.loginOptions('pine'), (e) => {
      assert.equal(e.status, 0);
      assert.equal(e.code, 'network_error');
    });
  });

  it('rejects a 2xx response that does not match the schema', async () => {
    const { fetch } = mockFetch(() => json(200, { ok: true, extra: 1 }));
    const api = createApiClient({ cfg, target: DEV, fetch });
    await rejectsWith(api.logout('pine', TOKEN), (e) => {
      assert.equal(e.code, 'bad_response');
      assert.equal(e.status, 200);
    });
    const { fetch: notJson } = mockFetch(() => new Response('hello', { status: 200 }));
    const api2 = createApiClient({ cfg, target: DEV, fetch: notJson });
    await rejectsWith(api2.logout('pine', TOKEN), (e) => assert.equal(e.code, 'bad_response'));
  });

  it('uses publicUrl in production and refuses an undeployed tier without fetching', async () => {
    const { fetch, calls } = mockFetch(() => json(200, { ok: true }));
    const prod = createApiClient({ cfg: deployedConfig(), target: PROD, fetch });
    await prod.logout('harbor', TOKEN);
    assert.equal(calls[0]?.url, 'https://harbor.tiers.example/logout');

    const notDeployed = createApiClient({ cfg, target: PROD, fetch });
    await assert.rejects(notDeployed.logout('pine', TOKEN), TierNotDeployedError);
    assert.equal(calls.length, 1);
  });

  it('sends every tier request under the API origin when the build has one', async () => {
    const { fetch, calls } = mockFetch(() => json(200, { ok: true }));
    const hosted = createApiClient({
      cfg,
      target: { mode: 'production', apiOrigin: 'https://api.example.test' },
      fetch,
    });
    await hosted.logout('pine', TOKEN);
    await hosted.logout('aurora', TOKEN);
    assert.deepEqual(
      calls.map((c) => c.url),
      [
        'https://api.example.test/api/county/pine/logout',
        'https://api.example.test/api/state/aurora/logout',
      ],
    );
  });

  it('url-encodes application ids in paths', async () => {
    const { fetch, calls } = mockFetch(() => json(404, { error: 'not_found' }));
    const api = createApiClient({ cfg, target: DEV, fetch });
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

describe('election api client', () => {
  const ELECTION = 'demo-2026';
  const AT = '2026-12-01T00:00:00.000Z';
  const SIG = 'A'.repeat(85) + 'A';
  const HASH = 'B'.repeat(42) + 'A';

  // Shape-valid (not cryptographically valid) answers: the client only checks the schema.
  const record = {
    record: {
      version: 1,
      electionId: ELECTION,
      seq: 1,
      from: null,
      to: 'DRAFT',
      at: AT,
      manifestHash: null,
      prevRecordHash: null,
    },
    signature: SIG,
  };
  const detail = {
    electionId: ELECTION,
    title: 'Demo election',
    includeOptional: [],
    state: 'DRAFT',
    createdAt: AT,
    updatedAt: AT,
    trustees: [{ trusteeId: 'federal', key: null, uploadedAt: null }],
    manifest: null,
    manifestHash: null,
    records: [record],
  };
  const key = { trusteeId: 'pine', publicKey: HASH, pok: { a: HASH, z: HASH } };

  it('reads the election list and detail from federal without a token', async () => {
    const list = {
      tier: 'federal',
      elections: [
        { electionId: ELECTION, state: 'DRAFT', manifestHash: null, createdAt: AT, updatedAt: AT },
      ],
    };
    const { fetch, calls } = mockFetch((url) =>
      url.endsWith('/elections') ? json(200, list) : json(200, detail),
    );
    const api = createApiClient({ cfg, target: DEV, fetch });
    assert.deepEqual(await api.listElections(), list);
    assert.deepEqual(await api.electionDetail('a/b'), detail);
    const [l, d] = calls as [Recorded, Recorded];
    assert.equal(l.url, '/api/federal/elections');
    assert.equal(l.init.method, 'GET');
    assert.equal(headersOf(l.init).authorization, undefined);
    assert.equal(d.url, '/api/federal/elections/a%2Fb');
    assert.equal(d.init.method, 'GET');
  });

  it('sends each admin action to the right path with the body and Bearer token', async () => {
    const { fetch, calls } = mockFetch(() => json(200, detail));
    const api = createApiClient({ cfg, target: DEV, fetch });
    await api.createElection(TOKEN, { electionId: ELECTION });
    await api.createElection(TOKEN, {
      electionId: ELECTION,
      includeOptional: [{ contestId: 'president', optionId: 'vale' }],
    });
    await api.startCeremony(TOKEN, ELECTION);
    await api.uploadTrusteeKey(TOKEN, ELECTION, key);
    await api.finalizeManifest(TOKEN, ELECTION, { opensAt: AT, closesAt: AT });
    await api.openElection(TOKEN, ELECTION);
    await api.closeElection(TOKEN, ELECTION);
    const expected: [string, unknown][] = [
      ['/api/federal/elections', { electionId: ELECTION }],
      [
        '/api/federal/elections',
        { electionId: ELECTION, includeOptional: [{ contestId: 'president', optionId: 'vale' }] },
      ],
      [`/api/federal/elections/${ELECTION}/start-ceremony`, {}],
      [`/api/federal/elections/${ELECTION}/trustees`, key],
      [`/api/federal/elections/${ELECTION}/finalize`, { opensAt: AT, closesAt: AT }],
      [`/api/federal/elections/${ELECTION}/open`, {}],
      [`/api/federal/elections/${ELECTION}/close`, { confirm: true }],
    ];
    assert.equal(calls.length, expected.length);
    calls.forEach((call, i) => {
      const [url, body] = expected[i] as [string, unknown];
      assert.equal(call.url, url);
      assert.equal(call.init.method, 'POST');
      assert.deepEqual(JSON.parse(call.init.body as string), body);
      assert.equal(headersOf(call.init)['content-type'], 'application/json');
      assert.equal(headersOf(call.init).authorization, `Bearer ${TOKEN}`);
    });
  });

  it("reads each tier's own election status", async () => {
    const status = {
      tier: 'pine',
      electionId: ELECTION,
      state: null,
      manifestHash: null,
      lastRecord: null,
      lastRecordBoardSeq: null,
      updatedAt: null,
    };
    const { fetch, calls } = mockFetch(() => json(200, status));
    const api = createApiClient({ cfg, target: DEV, fetch });
    assert.deepEqual(await api.tierElectionStatus('pine', ELECTION), status);
    await api.tierElectionStatus('aurora', ELECTION).catch(() => undefined);
    await api.tierElectionStatus('federal', ELECTION).catch(() => undefined);
    assert.deepEqual(
      calls.map((c) => c.url),
      [
        `/api/county/pine/election-status/${ELECTION}`,
        `/api/state/aurora/election-status/${ELECTION}`,
        `/api/federal/election-status/${ELECTION}`,
      ],
    );
    assert.equal(calls[0]?.init.method, 'GET');
  });

  it("reads each tier's public counts, with and without ?election=", async () => {
    const counts = {
      format: 'vs-counts/v1',
      tier: 'aurora',
      kind: 'state',
      electionId: null,
      asOf: AT,
      counties: [
        { countyId: 'pine', registeredVoters: 3, ballotCount: null, submissionCount: null },
        { countyId: 'cedar', registeredVoters: 0, ballotCount: null, submissionCount: null },
      ],
    };
    const { fetch, calls } = mockFetch(() => json(200, counts));
    const api = createApiClient({ cfg, target: DEV, fetch });
    assert.deepEqual(await api.tierCounts('aurora'), counts);
    await api.tierCounts('pine', 'a b').catch(() => undefined);
    await api.tierCounts('federal').catch(() => undefined);
    assert.deepEqual(
      calls.map((c) => c.url),
      ['/api/state/aurora/counts', '/api/county/pine/counts?election=a%20b', '/api/federal/counts'],
    );
    assert.equal(calls[0]?.init.method, 'GET');
    const { fetch: bad } = mockFetch(() => json(200, { ...counts, electionId: ELECTION }));
    await rejectsWith(createApiClient({ cfg, target: DEV, fetch: bad }).tierCounts('aurora'), (e) =>
      assert.equal(e.code, 'bad_response'),
    );
    const { fetch: f3, calls: c3 } = mockFetch(() => json(200, counts));
    await assert.rejects(
      createApiClient({
        cfg: deployedConfig(['aurora']),
        target: PROD,
        fetch: f3,
      }).tierCounts('aurora'),
      TierNotDeployedError,
    );
    assert.equal(c3.length, 0);
  });

  it('rejects schema-invalid election answers as bad_response', async () => {
    const { fetch } = mockFetch(() => json(200, { ...detail, records: [] }));
    const api = createApiClient({ cfg, target: DEV, fetch });
    await rejectsWith(api.electionDetail(ELECTION), (e) => assert.equal(e.code, 'bad_response'));
    await rejectsWith(api.openElection(TOKEN, ELECTION), (e) =>
      assert.equal(e.code, 'bad_response'),
    );
    const { fetch: f2 } = mockFetch(() => json(200, { tier: 'pine', electionId: ELECTION }));
    const api2 = createApiClient({ cfg, target: DEV, fetch: f2 });
    await rejectsWith(api2.tierElectionStatus('pine', ELECTION), (e) =>
      assert.equal(e.code, 'bad_response'),
    );
  });

  it('uses the federal publicUrl in production and refuses an undeployed federal', async () => {
    const { fetch, calls } = mockFetch(() => json(200, detail));
    const prod = createApiClient({ cfg: deployedConfig(), target: PROD, fetch });
    await prod.electionDetail(ELECTION);
    assert.equal(calls[0]?.url, `https://federal.tiers.example/elections/${ELECTION}`);
    const notDeployed = createApiClient({
      cfg: deployedConfig(['federal']),
      target: PROD,
      fetch,
    });
    await assert.rejects(notDeployed.listElections(), TierNotDeployedError);
    assert.equal(calls.length, 1);
  });

  it('describes the election error codes', () => {
    const codes: [string, RegExp][] = [
      ['unknown_election', /no election with this id/],
      ['election_exists', /already exists/],
      ['invalid_state', /not in the right state/],
      ['unknown_trustee', /not configured/],
      ['invalid_trustee_key', /proof of knowledge/],
      ['trustee_exists', /already uploaded a key/],
      ['duplicate_key', /same public key/],
      ['manifest_exists', /already finalized/],
      ['manifest_missing', /Finalize the manifest/],
      ['manifest_finalized', /can no longer change/],
      ['bad_window', /closing time/],
      ['config_incomplete', /missing a tier public key/],
      ['unknown_optional_option', /optional ballot options/],
      ['job_running', /already running a job/],
      ['forbidden_origin', /own website/],
    ];
    for (const [code, re] of codes) {
      assert.match(describeError(new ApiError(409, code, 'server text')), re, code);
    }
    const missing = new ApiError(409, 'trustees_missing', 'missing trustee keys: aurora, pine');
    assert.match(describeError(missing), /missing trustee keys: aurora, pine/);
  });
});

describe('Phase 5a api calls', () => {
  const AT = '2026-12-03T12:00:00.000Z';
  const APP = randomUUID();

  it('applies with and without a registration year', async () => {
    const { fetch, calls } = mockFetch(() => json(201, created()));
    const api = createApiClient({ cfg, target: DEV, fetch });
    await api.apply('pine', identity, 2027);
    await api.apply('pine', identity);
    assert.deepEqual(JSON.parse(calls[0]?.init.body as string), {
      countyId: 'pine',
      identity,
      registrationYear: 2027,
    });
    // Left out, the county uses its own current year (what the site before 5a sent).
    assert.deepEqual(JSON.parse(calls[1]?.init.body as string), { countyId: 'pine', identity });
  });

  it('reads the registration view with the status token as a Bearer header only', async () => {
    const view = {
      format: 'vs-application-registration/v1',
      applicationId: APP,
      countyId: 'pine',
      registrationYear: 2027,
      status: 'registered',
      reason: null,
      account: 'renewal',
      passkeyEnrolled: true,
      submittedAt: AT,
      updatedAt: AT,
    };
    const { fetch, calls } = mockFetch(() => json(200, view));
    const api = createApiClient({ cfg, target: DEV, fetch });
    assert.deepEqual(await api.applicationRegistration('pine', APP, TOKEN), view);
    assert.equal(calls[0]?.url, `/api/county/pine/applications/${APP}/registration`);
    assert.equal(calls[0]?.init.method, 'GET');
    assert.equal(headersOf(calls[0]!.init).authorization, `Bearer ${TOKEN}`);
    assert.ok(!calls[0]?.url.includes(TOKEN));
    // account is shown only for registered or pending_review (schema refine).
    const { fetch: bad } = mockFetch(() => json(200, { ...view, status: 'submitted' }));
    await rejectsWith(
      createApiClient({ cfg, target: DEV, fetch: bad }).applicationRegistration('pine', APP, TOKEN),
      (e) => assert.equal(e.code, 'bad_response'),
    );
  });

  it("reads the voter's registrations with the session token", async () => {
    const view = {
      format: 'vs-voter-registrations/v1',
      countyId: 'pine',
      currentYear: 2027,
      registrations: [
        {
          applicationId: APP,
          registrationYear: 2027,
          status: 'registered',
          reason: null,
          statewideId: null,
        },
      ],
    };
    const { fetch, calls } = mockFetch(() => json(200, view));
    const api = createApiClient({ cfg, target: DEV, fetch });
    assert.deepEqual(await api.voterRegistrations('pine', TOKEN), view);
    assert.equal(calls[0]?.url, '/api/county/pine/voter/registrations');
    assert.equal(headersOf(calls[0]!.init).authorization, `Bearer ${TOKEN}`);
  });

  it("reads a tier's /demo-year without a token", async () => {
    const view = {
      format: 'vs-demo-year-status/v1',
      tier: cfg.federal.id,
      enabled: true,
      calendarYear: 2026,
      currentYear: 2026,
      records: [],
    };
    const { fetch, calls } = mockFetch(() => json(200, view));
    const api = createApiClient({ cfg, target: DEV, fetch });
    assert.deepEqual(await api.demoYear(cfg.federal.id), view);
    assert.equal(calls[0]?.url, `/api/federal/demo-year`);
    assert.equal(headersOf(calls[0]!.init).authorization, undefined);
    const { fetch: bad } = mockFetch(() => json(200, { ...view, currentYear: 2025 }));
    await rejectsWith(
      createApiClient({ cfg, target: DEV, fetch: bad }).demoYear(cfg.federal.id),
      (e) => assert.equal(e.code, 'bad_response'),
    );
  });

  it('sends the election name and team names on create only when given', async () => {
    const { fetch, calls } = mockFetch(() => json(400, { error: 'duplicate_label' }));
    const api = createApiClient({ cfg, target: DEV, fetch });
    await rejectsWith(
      api.createElection(TOKEN, {
        electionId: 'e-1',
        title: 'Spring',
        optionLabels: [{ contestId: 'president', optionId: 'team-a', label: 'Blue' }],
      }),
      (e) => {
        assert.equal(e.code, 'duplicate_label');
        assert.match(describeError(e), /same name/);
      },
    );
    await rejectsWith(api.createElection(TOKEN, { electionId: 'e-2' }), () => undefined);
    assert.deepEqual(JSON.parse(calls[0]?.init.body as string), {
      electionId: 'e-1',
      title: 'Spring',
      optionLabels: [{ contestId: 'president', optionId: 'team-a', label: 'Blue' }],
    });
    assert.deepEqual(JSON.parse(calls[1]?.init.body as string), { electionId: 'e-2' });
  });

  it('describes the per-year error codes without repeating server text', () => {
    for (const code of [
      'year_not_current',
      'registration_year_passed',
      'election_year_passed',
      'unknown_option_label',
      'invalid_labels',
      'year_changed',
    ]) {
      const text = describeError(new ApiError(409, code, 'server text'));
      assert.ok(!text.includes('server text'), code);
    }
  });
});

describe('Phase 5b api calls', () => {
  // Lazily built: the fixtures encrypt ballots and compute shares with the real crypto.
  let w: ReturnType<typeof countWorld> | null = null;
  const world = () => (w ??= countWorld());

  it("reads federal's count view and every tier's results, summary and alerts (no token)", async () => {
    const x = world();
    const view = x.view([0]);
    const results = x.tierResults('pine');
    const summary = {
      format: RECONCILE_SUMMARY_FORMAT,
      tier: 'pine',
      kind: 'county',
      electionId: ELECTION,
      asOf: '2026-12-04T00:00:00.000Z',
      counties: [
        {
          snapshot: {
            tier: 'pine',
            electionId: ELECTION,
            countyId: 'pine',
            ...x.digests.pine,
            asOf: '2026-12-04T00:00:00.000Z',
          },
          rosterAliases: 5,
        },
      ],
    };
    const alerts = { tier: 'pine', alerts: [] };
    const { fetch, calls } = mockFetch((url) =>
      url.endsWith('/count')
        ? json(200, view)
        : url.includes('/results')
          ? json(200, results)
          : url.includes('/reconcile/summary')
            ? json(200, summary)
            : json(200, alerts),
    );
    const api = createApiClient({ cfg, target: DEV, fetch });
    assert.deepEqual(await api.countView(ELECTION), view);
    assert.deepEqual(await api.tierResults('pine', ELECTION), results);
    assert.deepEqual(await api.reconcileSummary('pine', ELECTION), summary);
    assert.deepEqual(await api.tierAlerts('pine', ELECTION, 'pine'), alerts);
    assert.deepEqual(
      calls.map((c) => [c.url, c.init.method, headersOf(c.init).authorization]),
      [
        [`/api/federal/elections/${ELECTION}/count`, 'GET', undefined],
        [`/api/county/pine/results?election=${ELECTION}`, 'GET', undefined],
        [`/api/county/pine/reconcile/summary?election=${ELECTION}`, 'GET', undefined],
        [`/api/county/pine/alerts?election=${ELECTION}&county=pine&limit=500`, 'GET', undefined],
      ],
    );
    // Each answer is parsed with its schema.
    const { fetch: bad } = mockFetch(() => json(200, { ...view, format: 'vs-count/v0' }));
    await rejectsWith(createApiClient({ cfg, target: DEV, fetch: bad }).countView(ELECTION), (e) =>
      assert.equal(e.code, 'bad_response'),
    );
  });

  it('starts the count, uploads shares (known fields only) and certifies with the admin token', async () => {
    const x = world();
    const view = x.view([0]);
    const detail = x.detail(6);
    const { fetch, calls } = mockFetch((url) =>
      url.endsWith('/certify') ? json(200, detail) : json(201, view),
    );
    const api = createApiClient({ cfg, target: DEV, fetch });
    assert.deepEqual(await api.startCount(TOKEN, ELECTION), view);
    const file = x.sharesFile(0);
    await api.uploadShares(TOKEN, ELECTION, { ...file, extra: 'never sent' } as typeof file);
    assert.deepEqual(await api.certify(TOKEN, ELECTION), detail);
    assert.deepEqual(
      calls.map((c) => [c.url, c.init.method, headersOf(c.init).authorization]),
      [
        [`/api/federal/elections/${ELECTION}/start-count`, 'POST', `Bearer ${TOKEN}`],
        [`/api/federal/elections/${ELECTION}/shares`, 'POST', `Bearer ${TOKEN}`],
        [`/api/federal/elections/${ELECTION}/certify`, 'POST', `Bearer ${TOKEN}`],
      ],
    );
    assert.deepEqual(JSON.parse(calls[0]?.init.body as string), { confirm: true });
    assert.deepEqual(JSON.parse(calls[1]?.init.body as string), file);
    assert.deepEqual(JSON.parse(calls[2]?.init.body as string), { confirm: true });
    // A refused false share: the code and federal's message (naming the target) are shown.
    const { fetch: refused } = mockFetch(() =>
      json(400, {
        error: 'invalid_share',
        message:
          'the share of auditor for county pine, contest president, option rivers has no valid proof; nothing was stored',
      }),
    );
    await rejectsWith(
      createApiClient({ cfg, target: DEV, fetch: refused }).uploadShares(TOKEN, ELECTION, file),
      (e) => {
        assert.equal(e.code, 'invalid_share');
        assert.match(describeError(e), /has no valid proof.*county pine/);
      },
    );
    const { fetch: missing } = mockFetch(() =>
      json(409, {
        error: 'results_missing',
        message: 'cedar has not published its result for cedar yet',
      }),
    );
    await rejectsWith(
      createApiClient({ cfg, target: DEV, fetch: missing }).certify(TOKEN, ELECTION),
      (e) =>
        assert.equal(
          describeError(e),
          'Not every database has published its results yet. Try again in a few seconds. ' +
            '(cedar has not published its result for cedar yet)',
        ),
    );
  });
});

describe('the enrollment passphrase api calls', () => {
  const KEY = {
    publicKey: 'YQpfbGYWs9824yqBB0zd3EQSP4S23YFdpnhYDtiQ1iQ',
    kdf: {
      algorithm: 'argon2id' as const,
      version: 19 as const,
      memoryKiB: 32768,
      iterations: 3,
      parallelism: 1 as const,
      salt: 'AAECAwQFBgcICQoLDA0ODw',
    },
  };
  const PROOF = {
    challengeId: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b',
    challenge: 'ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8',
    signature:
      'hBGiQJZgHw-KoDFyB88tpMfetysqvJQcS_hfrczdUSsB2XvPkbl5SwTLrerv63xUGJ8zpH78Xx7VKHQC51puDw',
  };

  it('applies with the passphrase key (public half, salt and parameters only)', async () => {
    const { fetch, calls } = mockFetch(() => json(201, created()));
    const api = createApiClient({ cfg, target: DEV, fetch });
    await api.apply('pine', identity, 2027, { ...KEY, extra: 'dropped' } as typeof KEY);
    await api.apply('pine', identity, undefined, KEY);
    assert.deepEqual(JSON.parse(calls[0]?.init.body as string), {
      countyId: 'pine',
      identity,
      registrationYear: 2027,
      passphraseKey: KEY,
    });
    assert.deepEqual(JSON.parse(calls[1]?.init.body as string), {
      countyId: 'pine',
      identity,
      passphraseKey: KEY,
    });
  });

  it('asks for the passphrase challenge with the code in the body and parses both answers', async () => {
    const required = {
      format: 'vs-passphrase-challenge/v1',
      countyId: 'pine',
      passphraseRequired: true,
      challengeId: PROOF.challengeId,
      challenge: PROOF.challenge,
      expiresAt: '2026-12-04T12:02:00.000Z',
      kdf: KEY.kdf,
    };
    const { fetch, calls } = mockFetch(() => json(200, required));
    const api = createApiClient({ cfg, target: DEV, fetch });
    assert.deepEqual(await api.passphraseChallenge('pine', 'ABCD-EFGH-JKMN-PQRS'), required);
    const call = calls[0] as Recorded;
    assert.equal(call.url, '/api/county/pine/passkeys/register/passphrase-challenge');
    assert.equal(call.init.method, 'POST');
    assert.deepEqual(JSON.parse(call.init.body as string), {
      enrollmentCode: 'ABCD-EFGH-JKMN-PQRS',
    });
    assert.ok(!call.url.includes('ABCD'));

    const none = {
      format: 'vs-passphrase-challenge/v1',
      countyId: 'pine',
      passphraseRequired: false,
    };
    const legacy = mockFetch(() => json(200, none));
    assert.deepEqual(
      await createApiClient({ cfg, target: DEV, fetch: legacy.fetch }).passphraseChallenge(
        'pine',
        'ABCD-EFGH-JKMN',
      ),
      none,
    );
    // Parameters outside the bounds (a forged answer) are refused by the schema.
    for (const kdf of [
      { ...KEY.kdf, memoryKiB: 1 << 20 },
      { ...KEY.kdf, iterations: 1 },
      { ...KEY.kdf, salt: 'AAEC' },
    ]) {
      const bad = mockFetch(() => json(200, { ...required, kdf }));
      await rejectsWith(
        createApiClient({ cfg, target: DEV, fetch: bad.fetch }).passphraseChallenge(
          'pine',
          'ABCD-EFGH-JKMN-PQRS',
        ),
        (e) => assert.equal(e.code, 'bad_response'),
      );
    }
    // A server before the passphrase: 404 (the caller treats it as not required).
    const old = mockFetch(() => json(404, { error: 'not_found', message: 'no' }));
    await rejectsWith(
      createApiClient({ cfg, target: DEV, fetch: old.fetch }).passphraseChallenge(
        'pine',
        'ABCD-EFGH-JKMN',
      ),
      (e) => assert.equal(e.status, 404),
    );
  });

  it('sends the passphrase proof with the code only when there is one', async () => {
    const { fetch, calls } = mockFetch(() => json(500, {}));
    const api = createApiClient({ cfg, target: DEV, fetch });
    await assert.rejects(
      api.passkeyRegisterOptions('pine', {
        enrollmentCode: 'ABCD-EFGH-JKMN-PQRS',
        passphraseProof: { ...PROOF, extra: 'dropped' } as typeof PROOF,
      }),
    );
    await assert.rejects(api.passkeyRegisterOptions('pine', { enrollmentCode: 'ABCD-EFGH-JKMN' }));
    assert.deepEqual(JSON.parse(calls[0]?.init.body as string), {
      enrollmentCode: 'ABCD-EFGH-JKMN-PQRS',
      passphraseProof: PROOF,
    });
    assert.deepEqual(JSON.parse(calls[1]?.init.body as string), {
      enrollmentCode: 'ABCD-EFGH-JKMN',
    });
  });

  it('opts in to 16-character codes on approve, enrollment-code and recovery', async () => {
    const { fetch, calls } = mockFetch(() => json(500, {}));
    const api = createApiClient({ cfg, target: DEV, fetch });
    const id = randomUUID();
    await assert.rejects(api.approve('pine', TOKEN, id));
    await assert.rejects(api.issueEnrollmentCode('pine', TOKEN, id));
    await assert.rejects(api.recovery('pine', TOKEN, id));
    await assert.rejects(api.reject('pine', TOKEN, id, 'not_eligible'));
    const bodies = calls.map((c) => JSON.parse(c.init.body as string) as unknown);
    assert.deepEqual(bodies, [
      { acceptLongCodes: true },
      { acceptLongCodes: true },
      { identityReverified: true, acceptLongCodes: true },
      { reason: 'not_eligible' },
    ]);
  });

  it('parses a 16-character code in a registrar answer', async () => {
    const at = '2026-12-04T12:00:00.000Z';
    const application = {
      applicationId: randomUUID(),
      countyId: 'pine',
      status: 'registered',
      reason: null,
      identity,
      statewideId: null,
      submittedAt: at,
      updatedAt: at,
      decidedAt: at,
      enrollment: {
        principalCreated: true,
        activePasskeys: 0,
        activeCodeExpiresAt: '2026-12-18T12:00:00.000Z',
      },
    };
    const answer = {
      application,
      enrollmentCode: {
        code: 'ABCD-EFGH-JKMN-PQRS',
        expiresAt: '2026-12-18T12:00:00.000Z',
        purpose: 'initial',
      },
      stateContacted: true,
    };
    const { fetch } = mockFetch(() => json(200, answer));
    const api = createApiClient({ cfg, target: DEV, fetch });
    const result = await api.issueEnrollmentCode('pine', TOKEN, application.applicationId);
    assert.equal(result.enrollmentCode?.code, 'ABCD-EFGH-JKMN-PQRS');
  });
});
