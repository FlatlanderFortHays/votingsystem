// The /sim HTTP API (DESIGN 20; Phase 4a spec 4.11; hosting spec 4.2). It listens on 127.0.0.1
// only, in both modes. Every request passes this gate before any body is read.
//
// 'local' (`npm run demo`, reached through the Vite /sim proxy), exactly as in Phase 4a:
//   1. Host must be 127.0.0.1:<bound port> or localhost:<bound port> (403 forbidden_host): a page
//      on another site that rebinds its DNS name to 127.0.0.1 still sends its own name as Host;
//   2. an Origin header, if present, must be the dev web origin (403 forbidden_origin);
//   3. only GET and POST (405 method_not_allowed, OPTIONS included: there is no CORS here);
//   4. a POST must carry an Origin (403 forbidden_origin) and an application/json body
//      (415 unsupported_media_type) of at most 16 KiB (413 payload_too_large); bad JSON is 400.
//   Answers never carry an access-control-* header.
//
// 'public' (`npm run host`, reached only through the front proxy, which rewrites Host to
// 127.0.0.1:<port> and sets exactly one cf-connecting-ip):
//   1. Host as above (403 forbidden_host);
//   2. an Origin header, if present, must be the production web origin (403 forbidden_origin);
//   3. OPTIONS is a CORS preflight: the production origin, access-control-request-method GET or
//      POST, and request headers (if any) only content-type -> 204 with the CORS grant, else 403
//      cors_forbidden. Other methods than GET and POST: 405 method_not_allowed;
//   4. a single valid cf-connecting-ip (400 client_ip_required): the client key of the limits;
//   5. POST as in local step 4.
//   Every answer first loses any access-control-* header; then, iff the request's Origin is the
//   production origin, it gets access-control-allow-origin, vary: Origin and
//   access-control-expose-headers: retry-after (so the site can read a 429's wait).
//
// Every answer is JSON (except a 204 preflight) with cache-control: no-store and
// x-content-type-options: nosniff. Errors are { error, message? }; a 429 carries retry-after.
//
// Phase 4b adds GET /sim/status/v4 (GET /sim/status stays the frozen v3 document for sites built
// before it), POST /sim/vote and POST /sim/close, all behind the same gate. Phase 5a adds GET
// /sim/status/v5 (v3 and v4 stay frozen projections for the deployed site), POST /sim/elections
// (New election with the form's values), POST /sim/next-year, POST /sim/check-in and POST
// /sim/recovery-check-in, behind the same gate; /sim/vote and /sim/close take an optional
// election id. Phase 5b adds GET /sim/status/v6 (v5 becomes a frozen projection of it), POST
// /sim/count (the Count job) and POST /sim/cheat (Simulate cheating), behind the same gate.
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import type { z } from 'zod';
import {
  SimCloseRequestSchema,
  SimNextYearRequestSchema,
  SimRandomizeRequestSchema,
  SimRegisterRequestSchema,
  SimVoteRequestSchema,
  SIM_PATHS,
  type SimAccessGrant,
  type SimCheckInResponse,
  type SimCloseRequest,
  type SimJobView,
  type SimJobViewV5,
  type SimJobViewV6,
  type SimMode,
  type SimMyCodeResponse,
  type SimNextYearRequest,
  type SimRecoveryResponse,
  type SimRegisterRequest,
  type SimStatus,
  type SimStatusV3,
  type SimStatusV5,
  type SimStatusV6,
  type SimVoteRequest,
} from '@vs/shared';
import { addressBucket, CLIENT_IP_HEADER, parseClientIp } from '@vs/shared/node';
import { JobRunningError } from './jobs.js';

export const SIM_BODY_LIMIT = 16 * 1024;
/** How long a browser may cache a preflight grant (seconds). */
export const SIM_PREFLIGHT_MAX_AGE_S = 600;

export class SimHttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message?: string,
    /** A 429's wait: sent as retry-after in whole seconds, rounded up. */
    readonly retryAfterMs?: number,
  ) {
    super(message ?? code);
    this.name = 'SimHttpError';
  }
}

/** Who sent a request, as far as the limits care. */
export interface SimRequestInfo {
  /** public mode: addressBucket(cf-connecting-ip); local mode: null (no per-client limits). */
  client: string | null;
  /** public mode: the validated cf-connecting-ip itself (passed on to a tier for my-code); local
   *  mode: null. */
  clientIp: string | null;
}

export interface SimRoutes {
  /** GET /sim/status: the frozen v3 document, for sites built before Phase 4b. */
  status(req: SimRequestInfo): SimStatusV3;
  /** GET /sim/status/v4 (Phase 4b; frozen at its 0e245c0 shape since Phase 5a). */
  statusV4(req: SimRequestInfo): SimStatus;
  /** GET /sim/status/v5 (Phase 5a; a frozen projection of v6 since Phase 5b). */
  statusV5(req: SimRequestInfo): SimStatusV5;
  /** GET /sim/status/v6 (Phase 5b). */
  statusV6(req: SimRequestInfo): SimStatusV6;
  /** The v4 job view (the deployed site parses it): a create job shown as 'randomize'. */
  randomize(req: SimRequestInfo): SimJobView;
  /** POST /sim/elections: parses and checks its own body (electionFormIssues) before any limit. */
  createElection(body: unknown, req: SimRequestInfo): SimJobViewV5;
  register(body: SimRegisterRequest, req: SimRequestInfo): SimJobView;
  vote(body: SimVoteRequest, req: SimRequestInfo): SimJobView;
  close(body: SimCloseRequest, req: SimRequestInfo): SimJobView;
  nextYear(body: SimNextYearRequest, req: SimRequestInfo): SimJobViewV5;
  // These parse their own bodies (with parseBody), after their limits (hosting spec 4.3, 4.4;
  // Phase 5a spec 7.1): an attempt with a bad body still counts against the route's limit.
  myCode(body: unknown, req: SimRequestInfo): Promise<SimMyCodeResponse>;
  checkIn(body: unknown, req: SimRequestInfo): Promise<SimCheckInResponse>;
  recoveryCheckIn(body: unknown, req: SimRequestInfo): Promise<SimRecoveryResponse>;
  becomeRegistrar(body: unknown, req: SimRequestInfo): Promise<SimAccessGrant>;
  becomeAdmin(body: unknown, req: SimRequestInfo): Promise<SimAccessGrant>;
  /** POST /sim/count (Phase 5b): parses its own body before any limit. */
  count(body: unknown, req: SimRequestInfo): Promise<SimJobViewV6>;
  /** POST /sim/cheat (Phase 5b): parses its own body before any limit. */
  cheat(body: unknown, req: SimRequestInfo): Promise<SimJobViewV6>;
}

export interface SimServerOptions {
  mode: SimMode;
  /** The only allowed Origin: cfg.web.dev.origin (local) or cfg.web.production.origin (public). */
  origin: string;
  /** The port the server listens on (null before listen: every Host is refused then). */
  boundPort(): number | null;
  routes: SimRoutes;
}

export function parseBody<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const message = result.error.issues
    .map((i) => `${i.path.length > 0 ? i.path.map(String).join('.') : '(body)'}: ${i.message}`)
    .join('; ');
  throw new SimHttpError(400, 'bad_request', message.slice(0, 500));
}

function mediaType(header: string | undefined): string {
  return (header ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
}

function statusOf(error: unknown): number | null {
  if (typeof error === 'object' && error !== null && 'statusCode' in error) {
    const s = (error as { statusCode: unknown }).statusCode;
    if (typeof s === 'number' && Number.isInteger(s)) return s;
  }
  return null;
}

function send(reply: FastifyReply, status: number, body: unknown): FastifyReply {
  return reply.code(status).type('application/json; charset=utf-8').send(body);
}

/** A single header value as a string (a repeated or absent header is undefined). */
function single(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** Whether a preflight asks only for what the website sends: GET/POST with content-type. */
export function preflightAllowed(
  method: string | undefined,
  requestHeaders: string | undefined,
): boolean {
  if (method !== 'GET' && method !== 'POST') return false;
  if (requestHeaders === undefined) return true;
  return requestHeaders.split(',').every((h) => h.trim().toLowerCase() === 'content-type');
}

export function buildSimServer(options: SimServerOptions): FastifyInstance {
  const app: FastifyInstance = Fastify({
    logger: false,
    bodyLimit: SIM_BODY_LIMIT,
    forceCloseConnections: true,
  });
  const isPublic = options.mode === 'public';
  const originText = isPublic ? 'the website' : 'the dev website';
  // Per request (keyed on the raw request): the client key, and whether it was a granted preflight.
  const clients = new WeakMap<object, { client: string; ip: string }>();
  const preflights = new WeakSet<object>();
  const infoOf = (raw: object): SimRequestInfo => {
    const c = clients.get(raw);
    return { client: c?.client ?? null, clientIp: c?.ip ?? null };
  };

  // The gate (order in the header comment). onRequest runs before any body is read, for unknown
  // paths too.
  app.addHook('onRequest', async (request, reply) => {
    const port = options.boundPort();
    const host = request.headers.host;
    if (port === null || (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`)) {
      throw new SimHttpError(403, 'forbidden_host', 'the simulator answers on 127.0.0.1 only');
    }
    const origin = request.headers.origin;
    if (origin !== undefined && origin !== options.origin) {
      throw new SimHttpError(403, 'forbidden_origin', `requests must come from ${originText}`);
    }
    if (isPublic && request.method === 'OPTIONS') {
      if (
        origin === undefined ||
        !preflightAllowed(
          single(request.headers['access-control-request-method']),
          single(request.headers['access-control-request-headers']),
        )
      ) {
        throw new SimHttpError(
          403,
          'cors_forbidden',
          'only GET and POST with content-type from the website',
        );
      }
      preflights.add(request.raw);
      await reply.code(204).send();
      return reply;
    }
    if (request.method !== 'GET' && request.method !== 'POST') {
      throw new SimHttpError(405, 'method_not_allowed', 'only GET and POST');
    }
    if (isPublic) {
      const ip = parseClientIp(request.headers[CLIENT_IP_HEADER]);
      if (ip === null) {
        throw new SimHttpError(
          400,
          'client_ip_required',
          'the request did not come through the front proxy',
        );
      }
      clients.set(request.raw, { client: addressBucket(ip), ip });
    }
    if (request.method === 'POST') {
      if (origin === undefined) {
        throw new SimHttpError(403, 'forbidden_origin', `a POST must carry ${originText} origin`);
      }
      if (mediaType(request.headers['content-type']) !== 'application/json') {
        throw new SimHttpError(415, 'unsupported_media_type', 'send application/json');
      }
      const length = Number(request.headers['content-length'] ?? '0');
      if (Number.isFinite(length) && length > SIM_BODY_LIMIT) {
        throw new SimHttpError(413, 'payload_too_large', `at most ${SIM_BODY_LIMIT} bytes`);
      }
    }
    return undefined;
  });

  // Every answer, errors included: not cached, not sniffed, and a CORS grant only for the
  // production origin in public mode.
  app.addHook('onSend', async (request, reply, payload) => {
    void reply.header('cache-control', 'no-store');
    void reply.header('x-content-type-options', 'nosniff');
    for (const name of Object.keys(reply.getHeaders())) {
      if (name.toLowerCase().startsWith('access-control-')) reply.removeHeader(name);
    }
    if (isPublic && request.headers.origin === options.origin) {
      void reply.header('access-control-allow-origin', options.origin);
      void reply.header('vary', 'Origin');
      if (preflights.has(request.raw)) {
        void reply.header('access-control-allow-methods', 'GET, POST');
        void reply.header('access-control-allow-headers', 'content-type');
        void reply.header('access-control-max-age', String(SIM_PREFLIGHT_MAX_AGE_S));
      } else {
        void reply.header('access-control-expose-headers', 'retry-after');
      }
    }
    return payload;
  });

  app.setNotFoundHandler((_request, reply) => {
    void send(reply, 404, { error: 'not_found' });
  });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof SimHttpError) {
      const body: { error: string; message?: string } = { error: error.code };
      if (error.message !== error.code) body.message = error.message;
      if (error.retryAfterMs !== undefined) {
        void reply.header('retry-after', String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
      }
      return send(reply, error.statusCode, body);
    }
    if (error instanceof JobRunningError) {
      return send(reply, 409, { error: 'job_running', message: error.message });
    }
    const status = statusOf(error);
    if (status === 413) return send(reply, 413, { error: 'payload_too_large' });
    if (status === 415) return send(reply, 415, { error: 'unsupported_media_type' });
    if (status !== null && status >= 400 && status < 500) {
      // Fastify's own client errors (bad or empty JSON): its message never quotes the body.
      return send(reply, 400, { error: 'bad_request', message: 'the body is not valid JSON' });
    }
    return send(reply, 500, { error: 'internal' });
  });

  const { routes } = options;

  app.get(SIM_PATHS.status, async (request) => routes.status(infoOf(request.raw)));
  app.get(SIM_PATHS.statusV4, async (request) => routes.statusV4(infoOf(request.raw)));
  app.get(SIM_PATHS.statusV5, async (request) => routes.statusV5(infoOf(request.raw)));
  app.get(SIM_PATHS.statusV6, async (request) => routes.statusV6(infoOf(request.raw)));

  app.post(SIM_PATHS.randomize, async (request, reply) => {
    parseBody(SimRandomizeRequestSchema, request.body);
    return send(reply, 202, routes.randomize(infoOf(request.raw)));
  });

  app.post(SIM_PATHS.elections, async (request, reply) =>
    send(reply, 202, routes.createElection(request.body, infoOf(request.raw))),
  );

  app.post(SIM_PATHS.register, async (request, reply) => {
    const body = parseBody(SimRegisterRequestSchema, request.body);
    return send(reply, 202, routes.register(body, infoOf(request.raw)));
  });

  app.post(SIM_PATHS.vote, async (request, reply) => {
    const body = parseBody(SimVoteRequestSchema, request.body);
    return send(reply, 202, routes.vote(body, infoOf(request.raw)));
  });

  app.post(SIM_PATHS.close, async (request, reply) => {
    const body = parseBody(SimCloseRequestSchema, request.body);
    return send(reply, 202, routes.close(body, infoOf(request.raw)));
  });

  app.post(SIM_PATHS.nextYear, async (request, reply) => {
    const body = parseBody(SimNextYearRequestSchema, request.body);
    return send(reply, 202, routes.nextYear(body, infoOf(request.raw)));
  });

  app.post(SIM_PATHS.myCode, async (request, reply) =>
    send(reply, 200, await routes.myCode(request.body, infoOf(request.raw))),
  );

  app.post(SIM_PATHS.checkIn, async (request, reply) =>
    send(reply, 200, await routes.checkIn(request.body, infoOf(request.raw))),
  );

  app.post(SIM_PATHS.recoveryCheckIn, async (request, reply) =>
    send(reply, 200, await routes.recoveryCheckIn(request.body, infoOf(request.raw))),
  );

  app.post(SIM_PATHS.becomeRegistrar, async (request, reply) =>
    send(reply, 201, await routes.becomeRegistrar(request.body, infoOf(request.raw))),
  );

  app.post(SIM_PATHS.becomeAdmin, async (request, reply) =>
    send(reply, 201, await routes.becomeAdmin(request.body, infoOf(request.raw))),
  );

  app.post(SIM_PATHS.count, async (request, reply) =>
    send(reply, 202, await routes.count(request.body, infoOf(request.raw))),
  );

  app.post(SIM_PATHS.cheat, async (request, reply) =>
    send(reply, 202, await routes.cheat(request.body, infoOf(request.raw))),
  );

  return app;
}
