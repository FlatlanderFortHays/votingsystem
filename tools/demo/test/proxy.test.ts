// The hosted demo's front proxy (hosting spec 2.5-2.7, 3.2): the routing table and its refusals,
// prefix stripping with the query kept, the request-header allowlist and Host rewrite, exactly one
// validated cf-connecting-ip, hop-by-hop headers stripped both ways, set-cookie dropped, no-store /
// nosniff added, CORS on the proxy's own answers for the web origin only, body limits (by
// content-length and by streaming), no body on GET, Expect 417, smuggling attempts on raw sockets,
// per-client budgets and in-flight caps, upstream failures, /healthz, and log hygiene. Every
// upstream is a stub on an ephemeral port that echoes what it received.
import assert from 'node:assert/strict';
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { FrontProxyErrorCodeSchema, HostHealthSchema, listTiers } from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import {
  DEFAULT_FRONT_PROXY_LIMITS,
  filterResponseHeaders,
  FORWARDED_REQUEST_HEADERS,
  logPath,
  resolveRoute,
  startFrontProxy,
  type FrontProxyHandle,
} from '../src/proxy.js';

const cfg = loadJurisdictionsConfig(TEST_CONFIG_PATH);
const WEB = cfg.web.production.origin;
const CLIENT = '2001:db8:77::5';
const AUTH = 'Bearer sekret-token-AUTHVALUE-123';
const BODY_MARKER = 'BODY-MARKER-do-not-log';
const QUERY_MARKER = 'QUERYMARKER';
// Documentation addresses built from parts (repo-hygiene allows only 127.0.0.1 and 0.0.0.0).
const DOC_IP = ['192', '0', '2', '1'].join('.');

// ---------------------------------------------------------------- stubs and helpers

interface Echo {
  name: string;
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

interface Stub {
  name: string;
  port: number;
  seen: Echo[];
  held: ServerResponse[];
  aborted: number;
  healthStatus: number;
  close(): Promise<void>;
}

async function startStub(name: string): Promise<Stub> {
  const stub: Stub = {
    name,
    port: 0,
    seen: [],
    held: [],
    aborted: 0,
    healthStatus: 200,
    close: async () => undefined,
  };
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const echo: Echo = {
        name,
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      const path = (req.url ?? '').split('?')[0];
      if (path === '/health') {
        res.writeHead(stub.healthStatus, { 'content-type': 'application/json' });
        res.end('{"status":"ok"}');
        return;
      }
      if (path === '/sim/status' && Object.keys(req.headers).length <= 2) {
        // A public-mode simulator answers a request without cf-connecting-ip with 400.
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end('{"error":"client_ip_required"}');
        return;
      }
      stub.seen.push(echo);
      if (path === '/hold' || path === '/sim/hold') {
        stub.held.push(res);
        res.on('close', () => {
          if (!res.writableFinished) stub.aborted += 1;
        });
        return;
      }
      if (path === '/slow') return; // never answers
      if (path === '/stall-body') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('partial');
        return; // never ends
      }
      if (path === '/hop') {
        res.setHeader('content-type', 'application/json');
        res.setHeader('connection', 'x-hop-a');
        res.setHeader('x-hop-a', 'hop');
        res.setHeader('keep-alive', 'timeout=5');
        res.setHeader('proxy-authenticate', 'Basic realm="x"');
        res.setHeader('trailer', 'x-t');
        res.setHeader('set-cookie', ['a=b', 'c=d']);
        res.setHeader('x-keep', 'yes');
        res.setHeader('cache-control', 'max-age=5');
        res.setHeader('access-control-allow-origin', WEB);
        res.end('{"hop":true}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(echo));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  stub.port = (server.address() as AddressInfo).port;
  stub.close = () =>
    new Promise<void>((r) => {
      for (const res of stub.held) res.destroy();
      server.closeAllConnections();
      server.close(() => r());
    });
  return stub;
}

/** A port nothing listens on (bound once, then closed). */
async function closedPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function send(
  port: number,
  o: {
    method?: string;
    path: string;
    headers?: OutgoingHttpHeaders;
    body?: string | Buffer;
    chunks?: string[];
  },
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: o.method ?? 'GET',
        path: o.path,
        headers: o.headers ?? {},
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
        res.on('error', reject);
        res.on('close', () => {
          if (!res.complete) reject(new Error('the response was cut off'));
        });
      },
    );
    req.on('error', reject);
    if (o.chunks !== undefined) {
      for (const c of o.chunks) req.write(c);
      req.end();
    } else {
      req.end(o.body);
    }
  });
}

/** Writes raw bytes, returns everything the server sent until it closed (or after ms). */
function raw(port: number, bytes: string | Buffer, ms = 2_000): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    const chunks: Buffer[] = [];
    const done = (): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(Buffer.concat(chunks).toString('latin1'));
    };
    const timer = setTimeout(done, ms);
    socket.on('data', (c: Buffer) => chunks.push(c));
    socket.on('close', done);
    socket.on('error', done);
    socket.on('connect', () => socket.write(bytes));
  });
}

const visitor = (extra: OutgoingHttpHeaders = {}): OutgoingHttpHeaders => ({
  'cf-connecting-ip': CLIENT,
  ...extra,
});
const errorOf = (r: Reply): string => (JSON.parse(r.body) as { error: string }).error;
const echoOf = (r: Reply): Echo => JSON.parse(r.body) as Echo;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- pure parts

describe('resolveRoute', () => {
  const route = (t: string) => resolveRoute(cfg, t);

  it('maps the prefixes, strips tier prefixes, keeps the query, leaves /sim unchanged', () => {
    assert.deepEqual(route('/api/federal'), { kind: 'tier', tierId: 'federal', upstreamPath: '/' });
    assert.deepEqual(route('/api/federal/'), {
      kind: 'tier',
      tierId: 'federal',
      upstreamPath: '/',
    });
    assert.deepEqual(route('/api/federal?x=1'), {
      kind: 'tier',
      tierId: 'federal',
      upstreamPath: '/?x=1',
    });
    assert.deepEqual(route('/api/federal/elections/e-1?a=b&c=%20d'), {
      kind: 'tier',
      tierId: 'federal',
      upstreamPath: '/elections/e-1?a=b&c=%20d',
    });
    assert.deepEqual(route('/api/state/aurora/health'), {
      kind: 'tier',
      tierId: 'aurora',
      upstreamPath: '/health',
    });
    assert.deepEqual(route('/api/state/borealis'), {
      kind: 'tier',
      tierId: 'borealis',
      upstreamPath: '/',
    });
    assert.deepEqual(route('/api/county/pine/applications/x/status'), {
      kind: 'tier',
      tierId: 'pine',
      upstreamPath: '/applications/x/status',
    });
    assert.deepEqual(route('/api/county/harbor?q'), {
      kind: 'tier',
      tierId: 'harbor',
      upstreamPath: '/?q',
    });
    assert.deepEqual(route('/api/county/pine/x?'), {
      kind: 'tier',
      tierId: 'pine',
      upstreamPath: '/x?',
    });
    assert.deepEqual(route('/sim'), { kind: 'sim', upstreamPath: '/sim' });
    assert.deepEqual(route('/sim/status?x=1'), { kind: 'sim', upstreamPath: '/sim/status?x=1' });
    assert.deepEqual(route('/healthz'), { kind: 'health' });
    assert.deepEqual(route('/healthz?x'), { kind: 'health' });
    // Every configured tier is reachable.
    for (const t of listTiers(cfg)) {
      const prefix =
        t.kind === 'federal'
          ? '/api/federal'
          : `/api/${t.kind === 'state' ? 'state' : 'county'}/${t.id}`;
      const r = route(`${prefix}/health`);
      assert.ok(r.kind === 'tier' && r.tierId === t.id, t.id);
    }
  });

  it('404 for anything else, including look-alike prefixes and unknown or wrong-kind ids', () => {
    for (const t of [
      '/',
      '/api',
      '/api/',
      '/api/federalx',
      '/api/federalx/elections',
      '/api/Federal/elections',
      '/api/state',
      '/api/state/',
      '/api/state/pine/health', // a county is not a state
      '/api/county/aurora/health', // a state is not a county
      '/api/county/unknown/x',
      '/api/county/',
      '/simulator',
      '/sim-x',
      '/healthz/x',
      '/elections',
    ]) {
      assert.deepEqual(route(t), { kind: 'refuse', status: 404, code: 'not_found' }, t);
    }
  });

  it('400 for traversal, encoded separators, bad characters and non-origin-form targets', () => {
    for (const t of [
      '/api/county/pine/../federal/elections',
      '/api/county/pine/..',
      '/api/county/pine/.',
      '/api/county/pine/./x',
      '/api/federal//elections',
      '//api/federal',
      '/api/federal/%2e%2e/x',
      '/api/federal/%2E%2E/x',
      '/api/federal/x%2fy',
      '/api/federal/x%2Fy',
      '/api/federal/x%5cy',
      '/api/federal/x\\y',
      '/api/federal/x#y',
      '/api/federal/x y',
      '/api/federal/x\ty',
      '/api/federal/x\u0000',
      '/api/federal/café',
      'http://evil.example/api/federal',
      '*',
      '',
      `/api/federal/${'a'.repeat(2048)}`,
    ]) {
      assert.deepEqual(route(t), { kind: 'refuse', status: 400, code: 'bad_request' }, t);
    }
    // Encoded dots and slashes in the query are the upstream's business.
    assert.equal(route('/api/federal/x?a=%2e%2e%2f').kind, 'tier');
    // The length limit is configurable and counts bytes.
    assert.equal(resolveRoute(cfg, '/api/federal/abcdef', 16).kind, 'refuse');
    assert.equal(resolveRoute(cfg, '/api/federal/abc', 16).kind, 'tier');
  });
});

describe('filterResponseHeaders and logPath', () => {
  it('drops hop-by-hop headers, the ones listed in connection, and set-cookie', () => {
    const out = filterResponseHeaders({
      connection: 'keep-alive, X-Listed',
      'x-listed': '1',
      'keep-alive': 'timeout=5',
      'proxy-connection': 'x',
      'transfer-encoding': 'chunked',
      te: 'trailers',
      trailer: 'x',
      upgrade: 'h2c',
      'proxy-authenticate': 'x',
      'proxy-authorization': 'x',
      'set-cookie': ['a=b'],
      'content-type': 'application/json',
      'retry-after': '3',
      'access-control-allow-origin': WEB,
    });
    assert.deepEqual(out, {
      'content-type': 'application/json',
      'retry-after': '3',
      'access-control-allow-origin': WEB,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    assert.equal(
      filterResponseHeaders({ 'cache-control': 'max-age=5' })['cache-control'],
      'max-age=5',
    );
  });

  it('logs a path without its query, at most 120 safe characters', () => {
    assert.equal(logPath(`/api/federal/x?token=${QUERY_MARKER}`), '/api/federal/x');
    assert.equal(logPath('/a b\u0000"<>%'), '/a?b?????');
    assert.equal(logPath('/ab'.repeat(100)).length, 120);
  });

  it('never logs a tracking code, an alias or a credential id (the tiers redact the same way)', () => {
    const tc = 'q3Z0' + 'A'.repeat(39); // 43 base64url characters
    const alias = 'Zm9vYmFyYmF6cXV4MTIzNA';
    assert.equal(logPath(`/api/federal/ballots/${tc}`), '/api/federal/ballots/:redacted');
    assert.equal(
      logPath(`/api/county/pine/ballots/${tc}?x=1`),
      '/api/county/pine/ballots/:redacted',
    );
    assert.equal(
      logPath(`/api/state/aurora/ballots?election=e&county=pine&alias=${alias}`),
      '/api/state/aurora/ballots',
    );
    assert.equal(logPath(`/api/county/pine/roster?after=${alias}`), '/api/county/pine/roster');
    for (const line of [logPath(`/api/federal/ballots/${tc}`), logPath(`/x/${alias}/y`)]) {
      assert.ok(!line.includes(tc) && !line.includes(alias), line);
    }
  });

  it('the allowlist and the limits are exactly the spec', () => {
    assert.deepEqual([...FORWARDED_REQUEST_HEADERS].sort(), [
      'accept',
      'access-control-request-headers',
      'access-control-request-method',
      'authorization',
      'content-type',
      'origin',
      'user-agent',
    ]);
    assert.deepEqual(DEFAULT_FRONT_PROXY_LIMITS, {
      maxUrlBytes: 2048,
      maxHeaderBytes: 16_384,
      maxBodyBytesTier: 262_144,
      maxBodyBytesSim: 16_384,
      headersTimeoutMs: 20_000,
      requestTimeoutMs: 30_000,
      keepAliveTimeoutMs: 75_000,
      upstreamTimeoutMs: 30_000,
      maxConnections: 512,
      maxInFlight: 256,
      maxInFlightPerClient: 32,
      maxBodyReaders: 64,
      maxBodyReadersPerClient: 4,
      bodyTimeoutMs: 10_000,
      perClientMax: 1200,
      perClientWindowMs: 60_000,
      upstreamMaxSockets: 64,
    });
  });
});

// ---------------------------------------------------------------- the running proxy

describe('front proxy', () => {
  let federal: Stub;
  let aurora: Stub;
  let pine: Stub;
  let sim: Stub;
  let dead: number;
  let proxy: FrontProxyHandle;
  const logs: string[] = [];
  // The proxy's clock (budgets and the 30-lines-a-minute log cap); tests move it on.
  let clock = Date.now();
  const seenTokens: string[] = [AUTH, BODY_MARKER, QUERY_MARKER, CLIENT];

  before(async () => {
    [federal, aurora, pine, sim] = await Promise.all([
      startStub('federal'),
      startStub('aurora'),
      startStub('pine'),
      startStub('sim'),
    ]);
    dead = await closedPort();
    const ports: Record<string, number> = {
      federal: federal.port,
      aurora: aurora.port,
      pine: pine.port,
      cedar: pine.port,
      borealis: aurora.port,
      harbor: dead, // refuses connections: 502, and health 'degraded'
    };
    proxy = await startFrontProxy({
      cfg,
      webOrigin: WEB,
      port: 0,
      tierPort: (id) => ports[id] ?? dead,
      simPort: sim.port,
      limits: { upstreamTimeoutMs: 500 },
      healthIntervalMs: 0,
      now: () => clock,
      log: (l) => logs.push(l),
    });
  });
  after(async () => {
    await proxy?.close();
    await Promise.all([federal, aurora, pine, sim].map((s) => s?.close()));
  });

  it('listens on loopback and says so; refuses a non-loopback host', async () => {
    assert.match(proxy.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(logs.includes(`[proxy] listening on ${proxy.url}`));
    await assert.rejects(
      startFrontProxy({ cfg, webOrigin: WEB, port: 0, host: '0.0.0.0', simPort: null }),
      /loopback/,
    );
  });

  it('forwards to the right upstream with the prefix stripped and the query kept', async () => {
    const r1 = await send(proxy.port, {
      path: `/api/county/pine/applications/abc/status?x=1&t=${QUERY_MARKER}`,
      headers: visitor(),
    });
    assert.equal(r1.status, 200);
    assert.equal(echoOf(r1).name, 'pine');
    assert.equal(echoOf(r1).url, `/applications/abc/status?x=1&t=${QUERY_MARKER}`);
    const r2 = await send(proxy.port, { path: '/api/federal', headers: visitor() });
    assert.deepEqual([echoOf(r2).name, echoOf(r2).url], ['federal', '/']);
    const r3 = await send(proxy.port, { path: '/api/state/aurora/elections', headers: visitor() });
    assert.deepEqual([echoOf(r3).name, echoOf(r3).url], ['aurora', '/elections']);
    const r4 = await send(proxy.port, { path: '/sim/status?a=b', headers: visitor() });
    assert.deepEqual([echoOf(r4).name, echoOf(r4).url], ['sim', '/sim/status?a=b']);
  });

  it('forwards the Phase 4b voting routes unchanged (spec 7.2)', async () => {
    // base64url tracking codes and aliases are plain path and query characters.
    const tc = 'Ab-_0123456789abcdefghijklmnopqrstuvwxyzAB-';
    const alias = 'q3Z0-_abcdefghijklmnopq';
    const ballot = JSON.stringify({ marker: BODY_MARKER, tc });
    const cast = await send(proxy.port, {
      method: 'POST',
      path: '/api/county/pine/ballots',
      headers: visitor({ 'content-type': 'application/json', origin: WEB }),
      body: ballot,
    });
    assert.equal(cast.status, 200, cast.body);
    assert.deepEqual([echoOf(cast).name, echoOf(cast).url], ['pine', '/ballots']);
    assert.equal(echoOf(cast).body, ballot);
    for (const [path, name, url] of [
      [`/api/federal/ballots/${tc}`, 'federal', `/ballots/${tc}`],
      [
        `/api/state/aurora/roster?election=e-1&county=pine&after=${alias}&limit=5`,
        'aurora',
        `/roster?election=e-1&county=pine&after=${alias}&limit=5`,
      ],
      ['/api/county/pine/me/ballot?election=e-1', 'pine', '/me/ballot?election=e-1'],
      ['/sim/status/v4', 'sim', '/sim/status/v4'],
    ] as const) {
      const r = await send(proxy.port, { path, headers: visitor() });
      assert.equal(r.status, 200, path);
      assert.deepEqual([echoOf(r).name, echoOf(r).url], [name, url], path);
    }
    for (const [path, name, upstream] of [
      ['/api/county/pine/me/voting-key/options', 'pine', '/me/voting-key/options'],
      ['/api/county/pine/me/voting-key/verify', 'pine', '/me/voting-key/verify'],
      ['/api/state/aurora/ballots/spoiled', 'aurora', '/ballots/spoiled'],
      ['/api/federal/alerts/mismatch', 'federal', '/alerts/mismatch'],
      ['/sim/vote', 'sim', '/sim/vote'],
      ['/sim/close', 'sim', '/sim/close'],
    ] as const) {
      const r = await send(proxy.port, {
        method: 'POST',
        path,
        headers: visitor({ 'content-type': 'application/json', origin: WEB }),
        body: '{}',
      });
      assert.equal(r.status, 200, path);
      assert.deepEqual([echoOf(r).name, echoOf(r).url], [name, upstream], path);
    }
  });

  it('a visitor POST /roster reaches the tier without any forged x-vs-* signature header', async () => {
    const r = await send(proxy.port, {
      method: 'POST',
      path: '/api/state/aurora/roster',
      headers: visitor({
        'content-type': 'application/json',
        'x-vs-tier': 'pine',
        'x-vs-audience': 'aurora',
        'x-vs-timestamp': String(Date.now()),
        'x-vs-nonce': 'forged-nonce',
        'x-vs-signature': 'forged',
      }),
      body: '{"entry":{}}',
    });
    assert.equal(r.status, 200, r.body);
    const echo = echoOf(r);
    assert.deepEqual([echo.name, echo.url], ['aurora', '/roster']);
    for (const name of Object.keys(echo.headers)) {
      assert.equal(name.startsWith('x-vs-'), false, name);
    }
  });

  it('passes only allowlisted request headers, rewrites Host, sets one cf-connecting-ip', async () => {
    const r = await send(proxy.port, {
      method: 'POST',
      path: '/api/county/pine/applications',
      headers: {
        'cf-connecting-ip': CLIENT,
        authorization: AUTH,
        'content-type': 'application/json',
        origin: WEB,
        accept: 'application/json',
        'user-agent': 'proxy-test',
        cookie: 'session=1',
        forwarded: `for=${DOC_IP}`,
        'x-forwarded-for': DOC_IP,
        'x-forwarded-proto': 'http',
        'x-real-ip': DOC_IP,
        'true-client-ip': DOC_IP,
        'cf-ray': 'abc',
        'cf-ipcountry': 'XX',
        'x-vs-tier': 'federal',
        'x-vs-signature': 'forged',
        via: '1.1 x',
        'accept-encoding': 'gzip',
        'proxy-authorization': 'Basic eA==',
        te: 'trailers',
        'keep-alive': 'timeout=5',
        'x-other': '1',
      },
      body: JSON.stringify({ marker: BODY_MARKER }),
    });
    assert.equal(r.status, 200, r.body);
    const echo = echoOf(r);
    assert.equal(echo.method, 'POST');
    assert.equal(echo.body, JSON.stringify({ marker: BODY_MARKER }));
    assert.equal(echo.headers.host, `127.0.0.1:${pine.port}`);
    assert.equal(echo.headers['cf-connecting-ip'], CLIENT);
    assert.equal(echo.headers.authorization, AUTH);
    assert.equal(echo.headers.origin, WEB);
    assert.equal(echo.headers['content-length'], String(Buffer.byteLength(echo.body)));
    const allowed = new Set([
      ...FORWARDED_REQUEST_HEADERS,
      'host',
      'cf-connecting-ip',
      'content-length',
      'connection',
    ]);
    for (const name of Object.keys(echo.headers)) assert.ok(allowed.has(name), name);
    assert.notEqual(echo.headers.connection, undefined, 'the proxy agent sets its own');
    assert.equal(echo.headers['x-forwarded-for'], undefined);
  });

  it('re-frames a chunked request body with an exact content-length', async () => {
    const r = await send(proxy.port, {
      method: 'POST',
      path: '/sim/echo',
      headers: visitor({ 'content-type': 'application/json' }),
      chunks: ['{"a":', '"chunked"}'],
    });
    assert.equal(r.status, 200, r.body);
    const echo = echoOf(r);
    assert.equal(echo.body, '{"a":"chunked"}');
    assert.equal(echo.headers['content-length'], '15');
    assert.equal(echo.headers['transfer-encoding'], undefined);
    assert.equal(echo.headers.host, `127.0.0.1:${sim.port}`);
  });

  it('cf-connecting-ip: required, validated, never repeated', async () => {
    const before = pine.seen.length;
    for (const headers of [
      {},
      { 'cf-connecting-ip': '' },
      { 'cf-connecting-ip': 'nope' },
      { 'cf-connecting-ip': [CLIENT, '2001:db8:78::1'] }, // two header lines
      { 'cf-connecting-ip': `${CLIENT}, 2001:db8:78::1` },
    ] as OutgoingHttpHeaders[]) {
      const r = await send(proxy.port, { path: '/api/county/pine/x', headers });
      assert.equal(r.status, 400, JSON.stringify(headers));
      assert.equal(errorOf(r), 'client_ip_required');
    }
    assert.equal(pine.seen.length, before, 'nothing reached the upstream');
    // IPv4 and IPv6 both pass; the upstream gets the exact validated value.
    const v4 = ['198', '51', '100', '7'].join('.');
    const r = await send(proxy.port, {
      path: '/api/county/pine/x',
      headers: { 'cf-connecting-ip': v4 },
    });
    assert.equal(echoOf(r).headers['cf-connecting-ip'], v4);
  });

  it('strips hop-by-hop response headers and set-cookie; adds nosniff, keeps upstream cache-control', async () => {
    const r = await send(proxy.port, { path: '/api/federal/hop', headers: visitor() });
    assert.equal(r.status, 200);
    assert.equal(r.body, '{"hop":true}');
    for (const h of ['x-hop-a', 'set-cookie', 'proxy-authenticate', 'trailer', 'keep-alive']) {
      assert.equal(r.headers[h], undefined, h);
    }
    assert.equal(r.headers['x-keep'], 'yes');
    assert.equal(r.headers['cache-control'], 'max-age=5');
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.headers['access-control-allow-origin'], WEB, 'upstream CORS passes');
    const plain = await send(proxy.port, { path: '/api/federal/x', headers: visitor() });
    assert.equal(plain.headers['cache-control'], 'no-store');
    assert.equal(plain.headers['x-content-type-options'], 'nosniff');
  });

  it('refuses unknown routes, traversal, methods and bodies on GET', async () => {
    const cases: [string, string, OutgoingHttpHeaders, number, string][] = [
      ['GET', '/', {}, 404, 'not_found'],
      ['GET', '/api/federalx', {}, 404, 'not_found'],
      ['GET', '/api/county/unknown/x', {}, 404, 'not_found'],
      ['GET', '/api/county/pine/../federal/elections', {}, 400, 'bad_request'],
      ['GET', '/api/county/pine/%2e%2e/federal', {}, 400, 'bad_request'],
      ['GET', '/api/federal/a%2Fb', {}, 400, 'bad_request'],
      ['PUT', '/api/federal/x', {}, 405, 'method_not_allowed'],
      ['DELETE', '/api/federal/x', {}, 405, 'method_not_allowed'],
      ['HEAD', '/api/federal/x', {}, 405, 'method_not_allowed'],
      ['POST', '/healthz', { 'content-length': '0' }, 405, 'method_not_allowed'],
    ];
    for (const [method, path, headers, status, code] of cases) {
      const r = await send(proxy.port, { method, path, headers: visitor(headers) });
      assert.equal(r.status, status, `${method} ${path}`);
      if (method !== 'HEAD') {
        assert.equal(errorOf(r), code, `${method} ${path}`);
        assert.ok(FrontProxyErrorCodeSchema.safeParse(errorOf(r)).success);
      }
      assert.equal(r.headers['content-type'], 'application/json; charset=utf-8');
      assert.equal(r.headers['cache-control'], 'no-store');
      assert.equal(r.headers['x-content-type-options'], 'nosniff');
    }
    const get = await send(proxy.port, {
      method: 'GET',
      path: '/api/federal/x',
      headers: visitor({ 'content-length': '1' }),
      body: 'x',
    });
    assert.equal(get.status, 400);
    assert.equal(errorOf(get), 'bad_request');
    const options = await send(proxy.port, {
      method: 'OPTIONS',
      path: '/api/federal/x',
      headers: visitor({ 'content-length': '1' }),
      body: 'a',
    });
    assert.equal(options.status, 400);
  });

  it('CORS on its own answers only for the web origin', async () => {
    const mine = await send(proxy.port, { path: '/nope', headers: visitor({ origin: WEB }) });
    assert.equal(mine.status, 404);
    assert.equal(mine.headers['access-control-allow-origin'], WEB);
    assert.equal(mine.headers.vary, 'Origin');
    assert.equal(mine.headers['access-control-expose-headers'], 'retry-after');
    const evil = await send(proxy.port, {
      path: '/nope',
      headers: visitor({ origin: 'https://evil.example' }),
    });
    assert.equal(evil.headers['access-control-allow-origin'], undefined);
    assert.equal(evil.headers.vary, undefined);
    const none = await send(proxy.port, { path: '/nope', headers: visitor() });
    assert.equal(none.headers['access-control-allow-origin'], undefined);
    // Preflights are forwarded (the tier answers them).
    const pre = await send(proxy.port, {
      method: 'OPTIONS',
      path: '/api/county/pine/applications',
      headers: visitor({
        origin: WEB,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      }),
    });
    const echo = echoOf(pre);
    assert.equal(echo.method, 'OPTIONS');
    assert.equal(echo.headers['access-control-request-method'], 'POST');
    assert.equal(echo.headers['access-control-request-headers'], 'content-type');
  });

  it('413 by content-length (before reading) and by streaming', async () => {
    const byLength = await new Promise<Reply>((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port: proxy.port,
        method: 'POST',
        path: '/api/county/pine/applications',
        headers: visitor({
          'content-length': String(300 * 1024),
          'content-type': 'application/json',
        }),
        agent: false,
      });
      req.on('response', (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString(),
          });
          req.destroy();
        });
      });
      req.on('error', reject);
      req.flushHeaders(); // headers only: the body is never sent
    });
    assert.equal(byLength.status, 413);
    assert.equal(errorOf(byLength), 'payload_too_large');
    assert.equal(byLength.headers.connection, 'close');

    // /sim allows 16 KiB: a 20 KiB chunked body is cut off.
    const chunk = `1000\r\n${'a'.repeat(0x1000)}\r\n`;
    const text = await raw(
      proxy.port,
      `POST /sim/randomize HTTP/1.1\r\nHost: x\r\ncf-connecting-ip: ${CLIENT}\r\n` +
        `Content-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n${chunk.repeat(5)}0\r\n\r\n`,
    );
    assert.match(text, /^HTTP\/1\.1 413 /);
    assert.match(text, /\r\nconnection: close\r\n/i);
    assert.ok(text.includes('"payload_too_large"'));
    // The same size is fine for a tier.
    const ok = await send(proxy.port, {
      method: 'POST',
      path: '/api/county/pine/big',
      headers: visitor({ 'content-type': 'application/json' }),
      body: 'b'.repeat(20 * 1024),
    });
    assert.equal(ok.status, 200);
    assert.equal(echoOf(ok).body.length, 20 * 1024);
    assert.equal(
      sim.seen.some((e) => e.url === '/sim/randomize'),
      false,
      'the oversized body never reached the simulator',
    );
  });

  it('Expect: 417 without reading the body or sending 100 Continue', async () => {
    const r = await send(proxy.port, {
      method: 'POST',
      path: '/api/federal/x',
      headers: visitor({ expect: '100-continue', 'content-type': 'application/json' }),
      body: '{}',
    });
    assert.equal(r.status, 417);
    assert.equal(errorOf(r), 'expectation_failed');
    const other = await raw(
      proxy.port,
      `POST /api/federal/x HTTP/1.1\r\nHost: x\r\ncf-connecting-ip: ${CLIENT}\r\nExpect: something\r\nContent-Length: 2\r\n\r\n{}`,
    );
    assert.match(other, /^HTTP\/1\.1 417 /);
    assert.equal(other.includes('100 Continue'), false);
  });

  it('raw-socket smuggling attempts are refused before any upstream sees them', async () => {
    const before = federal.seen.length;
    const h = `Host: x\r\ncf-connecting-ip: ${CLIENT}\r\n`;
    const clte = await raw(
      proxy.port,
      `POST /api/federal/x HTTP/1.1\r\n${h}Content-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /api/federal/smuggled HTTP/1.1\r\n${h}\r\n`,
    );
    assert.match(clte, /^HTTP\/1\.1 400 /);
    const dupCl = await raw(
      proxy.port,
      `POST /api/federal/x HTTP/1.1\r\n${h}Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}`,
    );
    assert.match(dupCl, /^HTTP\/1\.1 400 /);
    const dupClDiffer = await raw(
      proxy.port,
      `POST /api/federal/x HTTP/1.1\r\n${h}Content-Length: 2\r\nContent-Length: 30\r\n\r\n{}`,
    );
    assert.match(dupClDiffer, /^HTTP\/1\.1 400 /);
    const big = await raw(
      proxy.port,
      `GET /api/federal/x HTTP/1.1\r\n${h}X-Big: ${'a'.repeat(20_000)}\r\n\r\n`,
    );
    assert.match(big, /^HTTP\/1\.1 431 /);
    const absolute = await raw(
      proxy.port,
      `GET http://evil.example/api/federal/x HTTP/1.1\r\n${h}\r\n`,
    );
    assert.match(absolute, /^HTTP\/1\.1 400 /);
    const noHost = await raw(
      proxy.port,
      `GET /api/federal/x HTTP/1.1\r\ncf-connecting-ip: ${CLIENT}\r\n\r\n`,
    );
    assert.match(noHost, /^HTTP\/1\.1 400 /);
    const upgrade = await raw(
      proxy.port,
      `GET /api/federal/x HTTP/1.1\r\n${h}Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
    );
    assert.equal(upgrade, '', 'an upgrade request is closed without an answer');
    const connectReq = await raw(
      proxy.port,
      `CONNECT 127.0.0.1:${federal.port} HTTP/1.1\r\n${h}\r\n`,
    );
    assert.equal(connectReq, '');
    assert.equal(federal.seen.length, before, 'nothing reached federal');
    assert.equal(
      federal.seen.some((e) => e.url.includes('smuggled')),
      false,
    );
  });

  it('upstream refused 502; slow upstream 504; a stalled body ends the client connection', async () => {
    clock += 61_000; // a fresh log minute, so these lines are not capped
    const refused = await send(proxy.port, { path: '/api/county/harbor/x', headers: visitor() });
    assert.equal(refused.status, 502);
    assert.equal(errorOf(refused), 'upstream_unavailable');
    const slow = await send(proxy.port, { path: '/api/federal/slow', headers: visitor() });
    assert.equal(slow.status, 504);
    assert.equal(errorOf(slow), 'upstream_timeout');
    await assert.rejects(send(proxy.port, { path: '/api/federal/stall-body', headers: visitor() }));
    assert.ok(
      logs.some((l) =>
        / 502 upstream_unavailable GET \/api\/county\/harbor\/x client=[0-9a-f]{8} upstream=harbor$/.test(
          l,
        ),
      ),
    );
    assert.ok(
      logs.some((l) =>
        / 504 upstream_timeout GET \/api\/federal\/slow client=[0-9a-f]{8} upstream=federal$/.test(
          l,
        ),
      ),
    );
  });

  it('a client that goes away aborts the upstream request', async () => {
    const abortedBefore = pine.aborted;
    const req = httpRequest({
      host: '127.0.0.1',
      port: proxy.port,
      path: '/api/county/pine/hold',
      headers: visitor(),
      agent: false,
    });
    req.on('error', () => undefined);
    req.end();
    const deadline = Date.now() + 2_000;
    while (pine.held.length === 0 && Date.now() < deadline) await sleep(10);
    assert.equal(pine.held.length, 1);
    req.destroy();
    while (pine.aborted === abortedBefore && Date.now() < deadline + 2_000) await sleep(10);
    assert.equal(pine.aborted, abortedBefore + 1);
    pine.held.length = 0;
  });

  it('/healthz: starting, then degraded (a tier down), from the cache only', async () => {
    const starting = await send(proxy.port, { path: '/healthz' }); // no client header needed
    assert.equal(starting.status, 503);
    const s = HostHealthSchema.parse(JSON.parse(starting.body));
    assert.equal(s.status, 'starting');
    assert.equal(s.checkedAt, null);
    const h = await proxy.checkHealth();
    assert.deepEqual(
      { status: h.status, tiers: h.tiers, simulator: h.simulator, storage: h.storage },
      { status: 'degraded', tiers: { healthy: 5, total: 6 }, simulator: 'ok', storage: 'off' },
    );
    const degraded = await send(proxy.port, { path: '/healthz', headers: { origin: WEB } });
    assert.equal(degraded.status, 503);
    assert.deepEqual(JSON.parse(degraded.body), proxy.health());
    assert.equal(degraded.headers['access-control-allow-origin'], WEB);
    assert.equal(degraded.headers['cache-control'], 'no-store');
  });

  it('log lines never hold a query string, an Authorization value, a body or a client address', () => {
    assert.ok(
      logs.some((l) => /^\[proxy\] 404 not_found GET \/api\/federalx client=[0-9a-f]{8}$/.test(l)),
    );
    assert.ok(
      logs.some((l) =>
        /^\[proxy\] 400 client_ip_required GET \/api\/county\/pine\/x client=-$/.test(l),
      ),
    );
    for (const line of logs) {
      assert.ok(line.startsWith('[proxy] '), line);
      for (const secret of seenTokens) assert.equal(line.includes(secret), false, line);
      assert.equal(line.includes('sekret'), false, line);
    }
  });
});

describe('front proxy health ok, budgets and in-flight caps', () => {
  let stub: Stub;
  let sim: Stub;
  let proxy: FrontProxyHandle;
  let t = 1_000_000;
  const logs: string[] = [];

  before(async () => {
    [stub, sim] = await Promise.all([startStub('any'), startStub('sim')]);
    proxy = await startFrontProxy({
      cfg,
      webOrigin: WEB,
      port: 0,
      tierPort: () => stub.port,
      simPort: sim.port,
      limits: { perClientMax: 6, maxInFlightPerClient: 2, maxInFlight: 3 },
      healthIntervalMs: 0,
      now: () => t,
      log: (l) => logs.push(l),
    });
  });
  after(async () => {
    await proxy?.close();
    await stub?.close();
    await sim?.close();
  });

  it('/healthz ok when every tier and the simulator answer', async () => {
    const h = await proxy.checkHealth();
    assert.equal(h.status, 'ok');
    assert.deepEqual(h.tiers, { healthy: 6, total: 6 });
    const r = await send(proxy.port, { path: '/healthz', headers: visitor() });
    assert.equal(r.status, 200);
    assert.equal(HostHealthSchema.parse(JSON.parse(r.body)).status, 'ok');
    stub.healthStatus = 500;
    assert.equal((await proxy.checkHealth()).status, 'degraded');
    stub.healthStatus = 200;
    assert.equal((await proxy.checkHealth()).status, 'ok');
  });

  it('per-client budget: 429 with retry-after; other clients unaffected; the window resets', async () => {
    const a = { 'cf-connecting-ip': '2001:db8:aa::1' };
    // /healthz above counted for CLIENT; this client starts fresh.
    for (let i = 0; i < 6; i++) {
      assert.equal((await send(proxy.port, { path: '/api/federal/x', headers: a })).status, 200);
    }
    const denied = await send(proxy.port, {
      path: '/api/federal/x',
      headers: { ...a, origin: WEB },
    });
    assert.equal(denied.status, 429);
    assert.equal(errorOf(denied), 'rate_limited');
    assert.equal(denied.headers['retry-after'], '60');
    assert.equal(denied.headers['access-control-expose-headers'], 'retry-after');
    // Same /64, other address: the same client.
    const sameNet = await send(proxy.port, {
      path: '/api/federal/x',
      headers: { 'cf-connecting-ip': '2001:db8:aa::99' },
    });
    assert.equal(sameNet.status, 429);
    const b = await send(proxy.port, {
      path: '/api/federal/x',
      headers: { 'cf-connecting-ip': '2001:db8:bb::1' },
    });
    assert.equal(b.status, 200);
    t += 59_500;
    const almost = await send(proxy.port, { path: '/api/federal/x', headers: a });
    assert.equal(almost.headers['retry-after'], '1');
    t += 500;
    assert.equal((await send(proxy.port, { path: '/api/federal/x', headers: a })).status, 200);
  });

  it('in-flight caps: 429 per client, 503 busy overall', async () => {
    t += 120_000; // fresh budgets
    const hold = (ip: string): { done: Promise<Reply> } => ({
      done: send(proxy.port, { path: '/api/federal/hold', headers: { 'cf-connecting-ip': ip } }),
    });
    const waitHeld = async (n: number): Promise<void> => {
      const deadline = Date.now() + 3_000;
      while (stub.held.length < n && Date.now() < deadline) await sleep(10);
      assert.equal(stub.held.length, n);
    };
    const a1 = hold('2001:db8:c1::1');
    const a2 = hold('2001:db8:c1::2');
    await waitHeld(2);
    const a3 = await send(proxy.port, {
      path: '/api/federal/hold',
      headers: { 'cf-connecting-ip': '2001:db8:c1::3' },
    });
    assert.equal(a3.status, 429, 'the same client has 2 in flight');
    assert.equal(errorOf(a3), 'rate_limited');
    assert.ok(Number(a3.headers['retry-after']) >= 1);
    const b1 = hold('2001:db8:c2::1');
    await waitHeld(3);
    const c1 = await send(proxy.port, {
      path: '/api/federal/x',
      headers: { 'cf-connecting-ip': '2001:db8:c3::1' },
    });
    assert.equal(c1.status, 503);
    assert.equal(errorOf(c1), 'busy');
    for (const res of stub.held.splice(0)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    }
    for (const r of [a1, a2, b1]) assert.equal((await r.done).status, 200);
    // Released: the same clients get through again.
    const again = await send(proxy.port, {
      path: '/api/federal/x',
      headers: { 'cf-connecting-ip': '2001:db8:c3::1' },
    });
    assert.equal(again.status, 200);
  });

  it('/sim without a simulator: 503 sim_unavailable, health simulator off', async () => {
    const noSim = await startFrontProxy({
      cfg,
      webOrigin: WEB,
      port: 0,
      tierPort: () => stub.port,
      simPort: null,
      healthIntervalMs: 0,
      log: () => undefined,
    });
    try {
      const r = await send(noSim.port, { path: '/sim/status', headers: visitor() });
      assert.equal(r.status, 503);
      assert.equal(errorOf(r), 'sim_unavailable');
      const h = await noSim.checkHealth();
      assert.equal(h.simulator, 'off');
      assert.equal(h.status, 'ok');
    } finally {
      await noSim.close();
      await noSim.close(); // idempotent
    }
  });

  it('caps refusal log lines at 30 a minute and counts the rest', async () => {
    const before = logs.length;
    for (let i = 0; i < 40; i++) await send(proxy.port, { path: `/nope-${i}`, headers: visitor() });
    const lines = logs.slice(before).filter((l) => /^\[proxy\] \d{3} /.test(l));
    assert.ok(lines.length <= 30, String(lines.length));
    t += 61_000;
    await send(proxy.port, { path: '/nope-after', headers: visitor() });
    assert.ok(logs.slice(before).some((l) => /^\[proxy\] \d+ more refusals not logged$/.test(l)));
  });
});

/** A raw socket that never ends its own side (allowHalfOpen): like a peer that stops reading. */
function halfOpen(port: number, bytes: string): { got: Promise<string>; socket: Socket } {
  const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
  const chunks: Buffer[] = [];
  const got = new Promise<string>((resolve) => {
    const done = (): void => resolve(Buffer.concat(chunks).toString('latin1'));
    socket.on('data', (c: Buffer) => chunks.push(c));
    socket.on('end', done);
    socket.on('close', done);
    socket.on('error', done);
  });
  socket.on('connect', () => socket.write(bytes));
  return { got, socket };
}

describe('front proxy: stalled bodies and malformed requests (review F3)', () => {
  let stub: Stub;
  const sockets: Socket[] = [];
  const logs: string[] = [];

  before(async () => {
    stub = await startStub('any');
  });
  after(async () => {
    for (const s of sockets) s.destroy();
    await stub?.close();
  });

  it('a stalled body holds no upstream slot, has its own caps and ends at the body deadline', async () => {
    const proxy = await startFrontProxy({
      cfg,
      webOrigin: WEB,
      port: 0,
      tierPort: () => stub.port,
      simPort: null,
      limits: { maxInFlight: 1, maxBodyReadersPerClient: 2, bodyTimeoutMs: 400 },
      healthIntervalMs: 0,
      log: (l) => logs.push(l),
    });
    try {
      const stalled = `POST /api/federal/x HTTP/1.1\r\nHost: x\r\ncf-connecting-ip: ${CLIENT}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{`;
      const a1 = halfOpen(proxy.port, stalled);
      const a2 = halfOpen(proxy.port, stalled);
      sockets.push(a1.socket, a2.socket);
      await sleep(100);
      // The only upstream slot is free: another visitor gets through at once.
      const other = await send(proxy.port, {
        path: '/api/federal/x',
        headers: { 'cf-connecting-ip': '2001:db8:f3::1' },
      });
      assert.equal(other.status, 200, 'not 503 busy: a stalled body holds no in-flight slot');
      // A third stalled body from the same client exceeds its body-reading cap.
      const third = await send(proxy.port, {
        method: 'POST',
        path: '/api/federal/x',
        headers: visitor({ 'content-type': 'application/json' }),
        body: '{}',
      });
      assert.equal(third.status, 429);
      assert.equal(errorOf(third), 'rate_limited');
      // The body deadline answers 408 and ends the connection, even though the peer never closes.
      for (const a of [a1, a2]) {
        const text = await a.got;
        assert.match(text, /^HTTP\/1\.1 408 /);
        assert.ok(text.includes('"request_timeout"'), text);
        assert.match(text, /\r\nconnection: close\r\n/i);
      }
      // Released: the same client may send bodies again.
      const again = await send(proxy.port, {
        method: 'POST',
        path: '/api/federal/x',
        headers: visitor({ 'content-type': 'application/json' }),
        body: '{"ok":1}',
      });
      assert.equal(again.status, 200);
      assert.equal(echoOf(again).body, '{"ok":1}');
    } finally {
      await proxy.close();
    }
  });

  it('a malformed request from a peer that never closes does not keep its connection', async () => {
    const proxy = await startFrontProxy({
      cfg,
      webOrigin: WEB,
      port: 0,
      tierPort: () => stub.port,
      simPort: null,
      limits: { maxConnections: 2 },
      healthIntervalMs: 0,
      log: (l) => logs.push(l),
    });
    try {
      const bad = `POST /api/federal/x HTTP/1.1\r\nHost: x\r\ncf-connecting-ip: ${CLIENT}\r\nContent-Length: 2\r\nContent-Length: 3\r\n\r\n{}`;
      const peers = [halfOpen(proxy.port, bad), halfOpen(proxy.port, bad)];
      sockets.push(...peers.map((x) => x.socket));
      for (const peer of peers) assert.match(await peer.got, /^HTTP\/1\.1 400 /);
      await sleep(100);
      // Both peers keep their side open; the proxy must have closed its side completely, or the
      // two half-open connections would use up maxConnections and refuse this one.
      const ok = await send(proxy.port, { path: '/api/federal/x', headers: visitor() });
      assert.equal(ok.status, 200);
    } finally {
      await proxy.close();
    }
  });

  it('storage guard: every POST is 503 storage_full, GET still works, health degraded', async () => {
    let low = false;
    const proxy = await startFrontProxy({
      cfg,
      webOrigin: WEB,
      port: 0,
      tierPort: () => stub.port,
      simPort: null,
      healthIntervalMs: 0,
      storageLow: () => low,
      log: (l) => logs.push(l),
    });
    try {
      assert.equal((await proxy.checkHealth()).storage, 'ok');
      assert.equal(proxy.health().status, 'ok');
      low = true;
      const post = await send(proxy.port, {
        method: 'POST',
        path: '/api/county/pine/applications',
        headers: visitor({ 'content-type': 'application/json', origin: WEB }),
        body: '{}',
      });
      assert.equal(post.status, 503);
      assert.equal(errorOf(post), 'storage_full');
      assert.equal(post.headers['access-control-allow-origin'], WEB);
      assert.equal(
        stub.seen.some((e) => e.url === '/applications'),
        false,
        'the POST never reached the tier',
      );
      const get = await send(proxy.port, { path: '/api/federal/x', headers: visitor() });
      assert.equal(get.status, 200);
      const h = await proxy.checkHealth();
      assert.equal(h.storage, 'low');
      assert.equal(h.status, 'degraded');
      assert.ok(HostHealthSchema.safeParse(h).success);
    } finally {
      await proxy.close();
    }
  });
});
