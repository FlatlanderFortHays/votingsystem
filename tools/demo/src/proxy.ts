// The hosted demo's front proxy (hosting spec 2.5-2.7, 2.9; DESIGN 3): the ONLY door from the
// tunnel to the demo. A node:http server on a loopback address that cloudflared forwards the API
// origin to. It maps exactly the paths the Vite dev server proxies:
//   /api/federal[/...]          -> federal,       prefix stripped
//   /api/state/<stateId>[/...]  -> that state,    prefix and id stripped
//   /api/county/<countyId>[/...] -> that county,  prefix and id stripped
//   /sim[/...]                  -> the simulator, path unchanged
//   /healthz                    -> the proxy's own cached health answer
// and refuses everything else. Every forwarded request carries exactly one validated
// cf-connecting-ip (Cloudflare's edge sets it), so tiers and the simulator always see tunnel traffic
// as a *visitor*, never as the local class (hosting spec 3.2). Request smuggling is closed by Node's
// strict parser, buffered bodies re-framed with an exact content-length, an allowlist of request
// headers (no x-vs-* tier-signature header, no forwarded-for chain) and no upgrades. It never logs
// a body, a query string, a header value or a client address (only a per-process HMAC tag).
//
// A POST body is read completely BEFORE the request takes an upstream (in-flight) slot, under its
// own small caps and a body deadline, so a client that sends headers and then stalls can hold only
// a body-reading slot, and only for bodyTimeoutMs (review F3). A malformed or timed-out request's
// socket is destroyed after the answer, never left half-open. An optional storage guard (the hosted
// data folder's free disk and size) turns every POST into 503 storage_full while storage is low.
import { createHmac, randomBytes } from 'node:crypto';
import {
  Agent,
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { pipeline, type Duplex } from 'node:stream';
import {
  HOST_HEALTH_FORMAT,
  HOST_PATHS,
  listTiers,
  redactLoggedUrl,
  type FrontProxyErrorCode,
  type HostHealth,
  type JurisdictionsConfig,
} from '@vs/shared';
import {
  addressBucket,
  CLIENT_IP_HEADER,
  isLoopbackAddress,
  parseClientIp,
  RateLimiter,
} from '@vs/shared/node';

export interface FrontProxyLimits {
  maxUrlBytes: number; // 2048
  maxHeaderBytes: number; // 16384 (server maxHeaderSize; Node answers 431)
  maxBodyBytesTier: number; // 262144
  maxBodyBytesSim: number; // 16384
  headersTimeoutMs: number; // 20000
  requestTimeoutMs: number; // 30000 (whole request incl. body)
  keepAliveTimeoutMs: number; // 75000 (above cloudflared's 60 s)
  upstreamTimeoutMs: number; // 30000 (upstream connect to end of upstream body)
  maxConnections: number; // 512 (server.maxConnections)
  maxInFlight: number; // 256 -> 503 busy
  maxInFlightPerClient: number; // 32 -> 429 rate_limited
  maxBodyReaders: number; // 64 POST bodies being read at once -> 503 busy
  maxBodyReadersPerClient: number; // 4 -> 429 rate_limited
  bodyTimeoutMs: number; // 10000: the whole body must arrive in time -> 408 request_timeout
  perClientMax: number; // 1200 requests ...
  perClientWindowMs: number; // ... per 60000 ms, fixed window (RateLimiter) -> 429 rate_limited
  upstreamMaxSockets: number; // 64 per upstream (keep-alive http.Agent, maxFreeSockets 8)
}

export const DEFAULT_FRONT_PROXY_LIMITS: FrontProxyLimits = Object.freeze({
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

export interface FrontProxyOptions {
  cfg: JurisdictionsConfig; // routes: federal, every state, every county
  webOrigin: string; // CORS on the proxy's own answers (production origin)
  port: number; // 0 = ephemeral (tests)
  host?: string; // default '127.0.0.1'; must be a loopback address
  tierPort?: (tierId: string) => number; // default: the tier's devPort in cfg
  simPort: number | null; // null: /sim -> 503 sim_unavailable, health 'off'
  limits?: Partial<FrontProxyLimits>;
  log?: (line: string) => void; // default console.log
  healthIntervalMs?: number; // default 15000; 0 = no background loop
  now?: () => number; // rate-limit clock (tests)
  /** true while storage is low: every POST is refused (503 storage_full) and /healthz says
   *  degraded. Omitted: no guard (health storage 'off'). */
  storageLow?: () => boolean;
}

export interface FrontProxyHandle {
  readonly port: number;
  readonly url: string; // 'http://127.0.0.1:<port>'
  health(): HostHealth; // the cached answer
  checkHealth(): Promise<HostHealth>; // one check now (tests, start-up)
  close(): Promise<void>; // idempotent
}

export type RouteResult =
  | { kind: 'health' }
  | { kind: 'tier'; tierId: string; upstreamPath: string } // upstreamPath includes ?query
  | { kind: 'sim'; upstreamPath: string }
  | { kind: 'refuse'; status: 400 | 404; code: 'bad_request' | 'not_found' };

const BAD_REQUEST: RouteResult = { kind: 'refuse', status: 400, code: 'bad_request' };
const NOT_FOUND: RouteResult = { kind: 'refuse', status: 404, code: 'not_found' };

// Anything but visible ASCII (control characters, space, DEL, non-ASCII), '#' and '\'.
// eslint-disable-next-line no-control-regex
const FORBIDDEN_TARGET_CHAR_RE = /[^\x21-\x7e]|[#\\]/;
const ENCODED_SEPARATOR_RE = /%(2e|2f|5c)/i;

/** The rest after a prefix, if the path is the prefix itself or continues with '/'. */
function afterPrefix(path: string, prefix: string): string | null {
  if (path === prefix) return '';
  if (path.startsWith(`${prefix}/`)) return path.slice(prefix.length);
  return null;
}

/** '<id>' and the rest after '<prefix><id>', for /api/state/ and /api/county/. */
function idAndRest(path: string, prefix: string): { id: string; rest: string } | null {
  if (!path.startsWith(prefix)) return null;
  const tail = path.slice(prefix.length);
  const slash = tail.indexOf('/');
  const id = slash === -1 ? tail : tail.slice(0, slash);
  const rest = slash === -1 ? '' : tail.slice(slash);
  return id === '' ? null : { id, rest };
}

/**
 * Where a request target goes (hosting spec 2.5). Pure. The target must be origin-form, at most
 * maxUrlBytes, without '#', '\', spaces or control characters; a path with an encoded '.', '/' or
 * '\', '//', '/./', '/../' or ending in '/.' or '/..' is 400 bad_request. Unknown paths are 404.
 */
export function resolveRoute(
  cfg: JurisdictionsConfig,
  target: string,
  maxUrlBytes: number = DEFAULT_FRONT_PROXY_LIMITS.maxUrlBytes,
): RouteResult {
  if (typeof target !== 'string' || !target.startsWith('/')) return BAD_REQUEST;
  if (Buffer.byteLength(target, 'utf8') > maxUrlBytes) return BAD_REQUEST;
  if (FORBIDDEN_TARGET_CHAR_RE.test(target)) return BAD_REQUEST;
  const q = target.indexOf('?');
  const path = q === -1 ? target : target.slice(0, q);
  const query = q === -1 ? null : target.slice(q + 1);
  if (ENCODED_SEPARATOR_RE.test(path)) return BAD_REQUEST;
  if (path.includes('//') || path.includes('/./') || path.includes('/../')) return BAD_REQUEST;
  if (path.endsWith('/.') || path.endsWith('/..')) return BAD_REQUEST;

  const withQuery = (rest: string): string =>
    `${rest === '' ? '/' : rest}${query === null ? '' : `?${query}`}`;

  if (path === HOST_PATHS.health) return { kind: 'health' };
  const federalRest = afterPrefix(path, HOST_PATHS.federal);
  if (federalRest !== null) {
    return { kind: 'tier', tierId: cfg.federal.id, upstreamPath: withQuery(federalRest) };
  }
  const state = idAndRest(path, HOST_PATHS.statePrefix);
  if (state !== null) {
    if (!cfg.states.some((s) => s.id === state.id)) return NOT_FOUND;
    return { kind: 'tier', tierId: state.id, upstreamPath: withQuery(state.rest) };
  }
  const county = idAndRest(path, HOST_PATHS.countyPrefix);
  if (county !== null) {
    if (!cfg.states.some((s) => s.counties.some((c) => c.id === county.id))) return NOT_FOUND;
    return { kind: 'tier', tierId: county.id, upstreamPath: withQuery(county.rest) };
  }
  if (afterPrefix(path, HOST_PATHS.sim) !== null) {
    return { kind: 'sim', upstreamPath: target };
  }
  return NOT_FOUND;
}

/** Request headers passed to the upstream (everything else is dropped). */
export const FORWARDED_REQUEST_HEADERS: readonly string[] = [
  'accept',
  'authorization',
  'content-type',
  'origin',
  'user-agent',
  'access-control-request-method',
  'access-control-request-headers',
];

/** Response headers never copied from the upstream (hop-by-hop, plus set-cookie). */
const DROPPED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'proxy-authenticate',
  'proxy-authorization',
  'set-cookie',
]);

/** The upstream response headers the client gets (hop-by-hop and set-cookie removed). */
export function filterResponseHeaders(
  headers: Readonly<Record<string, string | string[] | undefined>>,
): OutgoingHttpHeaders {
  const listed = new Set<string>();
  const connection = headers.connection;
  for (const v of Array.isArray(connection) ? connection : [connection ?? '']) {
    for (const name of v.split(',')) {
      const n = name.trim().toLowerCase();
      if (n !== '') listed.add(n);
    }
  }
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const n = name.toLowerCase();
    if (DROPPED_RESPONSE_HEADERS.has(n) || listed.has(n)) continue;
    out[n] = value;
  }
  if (out['cache-control'] === undefined) out['cache-control'] = 'no-store';
  if (out['x-content-type-options'] === undefined) out['x-content-type-options'] = 'nosniff';
  return out;
}

/** A path as it may appear in a log line: no query, at most 120 characters, a safe alphabet. */
/**
 * The path of a request target as the proxy logs it: no query, every long base64url-like segment
 * (a tracking code, an alias, a credential id) replaced exactly as the tiers' request logs do
 * (redactLoggedUrl), at most 120 characters of a safe alphabet.
 */
export function logPath(target: string): string {
  const q = target.indexOf('?');
  const path = q === -1 ? target : target.slice(0, q);
  return redactLoggedUrl(path)
    .slice(0, 120)
    .replace(/[^A-Za-z0-9/_.:-]/g, '?');
}

const LOG_LINES_PER_MINUTE = 30;
const LOG_MINUTE_MS = 60_000;
const STATS_INTERVAL_MS = 600_000;
const HEALTH_CHECK_TIMEOUT_MS = 2_000;
const CLOSE_GRACE_MS = 10_000;
const UPSTREAM_AGENT_IDLE_MS = 15_000; // below Fastify's 72 s keep-alive: never reuse a closed one

/** How often Node checks headersTimeout / requestTimeout (its default, 30 s, doubles them). */
const CONNECTIONS_CHECKING_INTERVAL_MS = 1_000;

const STATUS_TEXT: Readonly<Record<number, string>> = {
  400: 'Bad Request',
  408: 'Request Timeout',
  431: 'Request Header Fields Too Large',
};

interface Stats {
  requests: number;
  refused: number;
  upstreamErrors: number;
  clients: Set<string>;
}

/** Starts the front proxy on host:port (loopback only). */
export async function startFrontProxy(options: FrontProxyOptions): Promise<FrontProxyHandle> {
  const limits: FrontProxyLimits = { ...DEFAULT_FRONT_PROXY_LIMITS, ...options.limits };
  const host = options.host ?? '127.0.0.1';
  if (!isLoopbackAddress(host)) {
    throw new Error(`the front proxy must listen on a loopback address, not ${host}`);
  }
  const { cfg, webOrigin, simPort } = options;
  const log = options.log ?? ((line: string): void => console.log(line));
  const now = options.now ?? Date.now;
  const devPorts = new Map(listTiers(cfg).map((t) => [t.id, t.devPort]));
  const tierPort =
    options.tierPort ??
    ((tierId: string): number => {
      const p = devPorts.get(tierId);
      if (p === undefined) throw new Error(`no tier ${tierId}`);
      return p;
    });

  // ---- logging (hosting spec 2.7) ----
  const processKey = randomBytes(32);
  const tagOf = (clientKey: string): string =>
    createHmac('sha256', processKey).update(clientKey).digest('hex').slice(0, 8);
  let logWindowStart = now();
  let logLinesInWindow = 0;
  let suppressed = 0;
  const flushSuppressed = (): void => {
    if (suppressed > 0) log(`[proxy] ${suppressed} more refusals not logged`);
    suppressed = 0;
  };
  const logRefusal = (line: string): void => {
    const t = now();
    if (t - logWindowStart >= LOG_MINUTE_MS) {
      flushSuppressed();
      logWindowStart = t;
      logLinesInWindow = 0;
    }
    if (logLinesInWindow < LOG_LINES_PER_MINUTE) {
      logLinesInWindow += 1;
      log(line);
    } else {
      suppressed += 1;
    }
  };
  let stats: Stats = { requests: 0, refused: 0, upstreamErrors: 0, clients: new Set() };
  const flushStats = (): void => {
    const s = stats;
    stats = { requests: 0, refused: 0, upstreamErrors: 0, clients: new Set() };
    if (s.requests === 0 && s.refused === 0 && s.upstreamErrors === 0) return;
    log(
      `[proxy] last 10 min: ${s.requests} requests, ${s.refused} refused, ` +
        `${s.upstreamErrors} upstream errors, ${s.clients.size} clients`,
    );
  };
  const timers: NodeJS.Timeout[] = [
    setInterval(flushSuppressed, LOG_MINUTE_MS),
    setInterval(flushStats, STATS_INTERVAL_MS),
  ];
  for (const t of timers) t.unref();

  // ---- health (hosting spec 2.6) ----
  const tierIds = listTiers(cfg).map((t) => t.id);
  const storageLow = options.storageLow;
  const storageState = (): HostHealth['storage'] =>
    storageLow === undefined ? 'off' : storageLow() ? 'low' : 'ok';
  let cached: HostHealth = {
    format: HOST_HEALTH_FORMAT,
    status: 'starting',
    tiers: { healthy: 0, total: tierIds.length },
    simulator: simPort === null ? 'off' : 'down',
    storage: storageState(),
    checkedAt: null,
  };
  /** Status code of GET http://127.0.0.1:<port><path> (Host only), or null on any failure. */
  const probe = (port: number, path: string): Promise<number | null> =>
    new Promise((resolve) => {
      let done = false;
      const finish = (v: number | null): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(v);
      };
      const req = httpRequest(
        { host: '127.0.0.1', port, path, method: 'GET', agent: false },
        (res) => {
          res.resume();
          res.on('end', () => finish(res.statusCode ?? null));
          res.on('error', () => finish(null));
        },
      );
      const timer = setTimeout(() => {
        req.destroy();
        finish(null);
      }, HEALTH_CHECK_TIMEOUT_MS);
      timer.unref();
      req.on('error', () => finish(null));
      req.end();
    });
  const checkHealth = async (): Promise<HostHealth> => {
    const [tierCodes, simCode] = await Promise.all([
      Promise.all(
        tierIds.map((id) => {
          let port: number;
          try {
            port = tierPort(id);
          } catch {
            return Promise.resolve(null);
          }
          return probe(port, '/health');
        }),
      ),
      simPort === null ? Promise.resolve(null) : probe(simPort, `${HOST_PATHS.sim}/status`),
    ]);
    const healthy = tierCodes.filter((c) => c === 200).length;
    const simulator: HostHealth['simulator'] =
      simPort === null ? 'off' : simCode !== null && simCode < 500 ? 'ok' : 'down';
    const storage = storageState();
    cached = {
      format: HOST_HEALTH_FORMAT,
      status:
        healthy === tierIds.length && simulator !== 'down' && storage !== 'low' ? 'ok' : 'degraded',
      tiers: { healthy, total: tierIds.length },
      simulator,
      storage,
      checkedAt: new Date().toISOString(),
    };
    return cached;
  };
  const healthInterval = options.healthIntervalMs ?? 15_000;
  if (healthInterval > 0) {
    void checkHealth().catch(() => undefined);
    const t = setInterval(() => void checkHealth().catch(() => undefined), healthInterval);
    t.unref();
    timers.push(t);
  }

  // ---- limits ----
  const budget = new RateLimiter(
    { max: limits.perClientMax, windowMs: limits.perClientWindowMs },
    { now },
  );
  let inFlight = 0;
  const inFlightByClient = new Map<string, number>();
  let bodyReaders = 0;
  const bodyReadersByClient = new Map<string, number>();
  /** Counts one unit for `key` in a per-client map; returns the release function (idempotent). */
  const take = (
    byClient: Map<string, number>,
    key: string,
    onRelease: () => void,
  ): (() => void) => {
    byClient.set(key, (byClient.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      onRelease();
      const n = (byClient.get(key) ?? 1) - 1;
      if (n <= 0) byClient.delete(key);
      else byClient.set(key, n);
    };
  };
  const agent = new Agent({
    keepAlive: true,
    maxSockets: limits.upstreamMaxSockets,
    maxFreeSockets: 8,
    timeout: UPSTREAM_AGENT_IDLE_MS,
  });

  // ---- answers the proxy generates itself ----
  const corsFor = (req: IncomingMessage): OutgoingHttpHeaders =>
    req.headers.origin === webOrigin
      ? {
          'access-control-allow-origin': webOrigin,
          vary: 'Origin',
          'access-control-expose-headers': 'retry-after',
        }
      : {};
  const sendJson = (
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    body: unknown,
    extra: OutgoingHttpHeaders = {},
  ): void => {
    if (res.headersSent || res.destroyed) {
      res.destroy();
      return;
    }
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...corsFor(req),
      ...extra,
    });
    res.end(text);
  };

  interface Pending {
    method: string;
    path: string; // already safe for a log line
    tag: string; // '-' until the client is known
  }
  const refuse = (
    req: IncomingMessage,
    res: ServerResponse,
    p: Pending,
    status: number,
    code: FrontProxyErrorCode,
    o: { message?: string; retryAfterMs?: number; close?: boolean; upstream?: string } = {},
  ): void => {
    const extra: OutgoingHttpHeaders = {};
    if (o.retryAfterMs !== undefined) {
      extra['retry-after'] = String(Math.max(1, Math.ceil(o.retryAfterMs / 1000)));
    }
    if (o.close === true) extra.connection = 'close';
    sendJson(
      req,
      res,
      status,
      o.message === undefined ? { error: code } : { error: code, message: o.message },
      extra,
    );
    if (status === 502 || status === 504) stats.upstreamErrors += 1;
    else stats.refused += 1;
    logRefusal(
      `[proxy] ${status} ${code} ${p.method} ${p.path} client=${p.tag}` +
        (o.upstream === undefined ? '' : ` upstream=${o.upstream}`),
    );
  };

  // ---- the request pipeline (hosting spec 2.5, order of checks) ----
  const handle = (req: IncomingMessage, res: ServerResponse, expectation: boolean): void => {
    stats.requests += 1;
    const target = req.url ?? '';
    const method = req.method ?? '';
    // The client's address, if valid, tags every log line about this request (the check that
    // requires it comes later, in the spec's order).
    const header = req.headers[CLIENT_IP_HEADER];
    const ip = Array.isArray(header) ? null : parseClientIp(header);
    const clientKey = ip === null ? 'local' : addressBucket(ip);
    const p: Pending = {
      method: /^[A-Z]{1,16}$/.test(method) ? method : '?',
      path: logPath(target),
      tag: ip === null ? '-' : tagOf(clientKey),
    };
    if (ip !== null) stats.clients.add(p.tag);
    const transferEncoding = req.headers['transfer-encoding'];
    const contentLength = req.headers['content-length'];
    const hasBody =
      transferEncoding !== undefined || (contentLength !== undefined && contentLength !== '0');
    // An unread body must never be drained on a kept-alive connection: close it instead.
    const close = hasBody;

    // 1. method and target shape
    if (method !== 'GET' && method !== 'POST' && method !== 'OPTIONS') {
      refuse(req, res, p, 405, 'method_not_allowed', { close });
      return;
    }
    if (method !== 'POST' && hasBody) {
      refuse(req, res, p, 400, 'bad_request', { message: `${method} takes no body`, close });
      return;
    }
    // 2. route
    const route = resolveRoute(cfg, target, limits.maxUrlBytes);
    if (route.kind === 'refuse') {
      refuse(req, res, p, route.status, route.code, { close });
      return;
    }
    if (route.kind === 'health' && method !== 'GET') {
      refuse(req, res, p, 405, 'method_not_allowed', { close });
      return;
    }
    // 3. Expect (never read the body, never send 100 Continue)
    if (expectation || req.headers.expect !== undefined) {
      refuse(req, res, p, 417, 'expectation_failed', { close: true });
      return;
    }
    // 4. the client's address (/healthz: its key if valid, else 'local')
    if (ip === null && route.kind !== 'health') {
      refuse(req, res, p, 400, 'client_ip_required', { close });
      return;
    }
    // 5. the client's request budget
    const hit = budget.hit(clientKey);
    if (!hit.allowed) {
      refuse(req, res, p, 429, 'rate_limited', { retryAfterMs: hit.retryAfterMs, close });
      return;
    }
    if (route.kind === 'health') {
      sendJson(req, res, cached.status === 'ok' ? 200 : 503, cached);
      return;
    }
    if (route.kind === 'sim' && simPort === null) {
      refuse(req, res, p, 503, 'sim_unavailable', { close });
      return;
    }
    const upstreamName = route.kind === 'sim' ? 'sim' : route.tierId;
    let port: number;
    try {
      port = route.kind === 'sim' ? (simPort as number) : tierPort(route.tierId);
    } catch {
      refuse(req, res, p, 502, 'upstream_unavailable', { close, upstream: upstreamName });
      return;
    }
    /** 7. the in-flight caps (an upstream slot, held until the answer ends), then forward. */
    const forward = (body: Buffer | null): void => {
      if (res.destroyed) return; // the client is already gone
      if (inFlight >= limits.maxInFlight) {
        refuse(req, res, p, 503, 'busy', { close });
        return;
      }
      if ((inFlightByClient.get(clientKey) ?? 0) >= limits.maxInFlightPerClient) {
        refuse(req, res, p, 429, 'rate_limited', { retryAfterMs: 1000, close });
        return;
      }
      inFlight += 1;
      res.once(
        'close',
        take(inFlightByClient, clientKey, () => {
          inFlight -= 1;
        }),
      );
      forwardRequest(req, res, p, {
        port,
        path: route.upstreamPath,
        ip: ip as string,
        body,
        upstream: upstreamName,
      });
    };
    if (method !== 'POST') {
      forward(null);
      return;
    }

    // 6. a POST: storage, body limits and the body-reading caps, all before an upstream slot
    if (storageLow?.() === true) {
      refuse(req, res, p, 503, 'storage_full', {
        message: 'the demo is low on storage and accepts no changes until the operator resets it',
        close,
      });
      return;
    }
    const maxBody = route.kind === 'sim' ? limits.maxBodyBytesSim : limits.maxBodyBytesTier;
    if (contentLength !== undefined && Number(contentLength) > maxBody) {
      refuse(req, res, p, 413, 'payload_too_large', { close: true });
      return;
    }
    if (bodyReaders >= limits.maxBodyReaders) {
      refuse(req, res, p, 503, 'busy', { close });
      return;
    }
    if ((bodyReadersByClient.get(clientKey) ?? 0) >= limits.maxBodyReadersPerClient) {
      refuse(req, res, p, 429, 'rate_limited', { retryAfterMs: 1000, close });
      return;
    }
    bodyReaders += 1;
    const releaseReader = take(bodyReadersByClient, clientKey, () => {
      bodyReaders -= 1;
    });
    // The client went away while sending: stop waiting for the body.
    res.once('close', () => {
      if (settled) return;
      settled = true;
      cleanup();
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    /** Stops reading; the socket is destroyed once the refusal is written. */
    const abandon = (status: 408 | 413, code: 'request_timeout' | 'payload_too_large'): void => {
      req.pause();
      res.once('finish', () => req.socket.destroy());
      refuse(req, res, p, status, code, { close: true });
    };
    const deadline = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      abandon(408, 'request_timeout');
    }, limits.bodyTimeoutMs);
    deadline.unref();
    const onData = (chunk: Buffer): void => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBody) {
        settled = true;
        cleanup();
        abandon(413, 'payload_too_large');
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      forward(Buffer.concat(chunks, size));
    };
    const onError = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      res.destroy();
    };
    const cleanup = (): void => {
      clearTimeout(deadline);
      releaseReader();
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  };

  const forwardRequest = (
    req: IncomingMessage,
    res: ServerResponse,
    p: Pending,
    o: { port: number; path: string; ip: string; body: Buffer | null; upstream: string },
  ): void => {
    const headers: OutgoingHttpHeaders = {};
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const v = req.headers[name];
      if (typeof v === 'string') headers[name] = v;
    }
    headers.host = `127.0.0.1:${o.port}`;
    headers[CLIENT_IP_HEADER] = o.ip;
    if (o.body !== null) headers['content-length'] = o.body.length;

    let finished = false;
    const upstreamReq = httpRequest({
      host: '127.0.0.1',
      port: o.port,
      method: req.method,
      path: o.path,
      headers,
      agent,
    });
    const deadline = setTimeout(() => {
      if (finished) return;
      finished = true;
      upstreamReq.destroy();
      if (!res.headersSent) {
        refuse(req, res, p, 504, 'upstream_timeout', { upstream: o.upstream });
      } else {
        stats.upstreamErrors += 1;
        res.destroy();
      }
    }, limits.upstreamTimeoutMs);
    deadline.unref();
    const done = (): void => {
      finished = true;
      clearTimeout(deadline);
    };
    // The client went away before its answer was complete: abort the upstream request.
    res.once('close', () => {
      if (!res.writableFinished) {
        done();
        upstreamReq.destroy();
      }
    });
    upstreamReq.on('error', () => {
      if (finished) return;
      done();
      if (!res.headersSent) {
        refuse(req, res, p, 502, 'upstream_unavailable', { upstream: o.upstream });
      } else {
        stats.upstreamErrors += 1;
        res.destroy();
      }
    });
    upstreamReq.on('response', (upRes) => {
      if (finished) {
        upRes.resume();
        return;
      }
      res.writeHead(upRes.statusCode ?? 502, filterResponseHeaders(upRes.headers));
      pipeline(upRes, res, (error) => {
        if (finished) return;
        done();
        if (error) {
          stats.upstreamErrors += 1;
          res.destroy();
        }
      });
    });
    upstreamReq.end(o.body ?? undefined);
  };

  const server: Server = createServer(
    {
      maxHeaderSize: limits.maxHeaderBytes,
      requireHostHeader: true,
      joinDuplicateHeaders: false,
      insecureHTTPParser: false,
      headersTimeout: limits.headersTimeoutMs,
      requestTimeout: limits.requestTimeoutMs,
      connectionsCheckingInterval: CONNECTIONS_CHECKING_INTERVAL_MS,
    },
    (req, res) => handle(req, res, false),
  );
  server.keepAliveTimeout = limits.keepAliveTimeoutMs;
  server.maxConnections = limits.maxConnections;
  // Expect: 100-continue and any other expectation: 417, the body is never read.
  server.on('checkContinue', (req, res) => handle(req, res, true));
  server.on('checkExpectation', (req, res) => handle(req, res, true));
  // No protocol upgrades and no CONNECT tunnels through the public door.
  server.on('upgrade', (_req: IncomingMessage, socket: Duplex) => socket.destroy());
  server.on('connect', (_req: IncomingMessage, socket: Duplex) => socket.destroy());
  // Malformed requests (Node's strict parser) and request timeouts: answer like Node does, log one
  // capped line, and destroy the socket once the answer is written (as Node's default handler
  // does): a half-close would keep the request's slots until the peer closed (review F3).
  server.on('clientError', (error: Error, socket: Duplex) => {
    const code = (error as NodeJS.ErrnoException).code ?? '';
    const status =
      code === 'HPE_HEADER_OVERFLOW' ? 431 : code === 'ERR_HTTP_REQUEST_TIMEOUT' ? 408 : 400;
    // Like Node's default handler: answer only if no response has started on this socket.
    const current = (socket as Duplex & { _httpMessage?: { headersSent?: boolean } | null })
      ._httpMessage;
    if (
      code !== 'ECONNRESET' &&
      socket.writable &&
      !socket.destroyed &&
      current?.headersSent !== true
    ) {
      stats.refused += 1;
      logRefusal(`[proxy] ${status} malformed_request`);
      socket.end(
        `HTTP/1.1 ${status} ${STATUS_TEXT[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
        () => socket.destroy(),
      );
    } else {
      socket.destroy();
    }
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen({ host, port: options.port, exclusive: true }, () => {
      server.off('error', onError);
      resolve();
    });
  });
  server.on('error', () => undefined);
  const boundPort = (server.address() as AddressInfo).port;
  const url = `http://${host.includes(':') ? `[${host}]` : host}:${boundPort}`;
  log(`[proxy] listening on ${url}`);

  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      for (const t of timers) clearInterval(t);
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      const until = Date.now() + CLOSE_GRACE_MS;
      while (inFlight > 0 && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 50));
        server.closeIdleConnections();
      }
      server.closeAllConnections();
      await closed;
      agent.destroy();
      flushSuppressed();
      flushStats();
    })();
    return closing;
  };

  return {
    port: boundPort,
    url,
    health: () => cached,
    checkHealth,
    close,
  };
}
