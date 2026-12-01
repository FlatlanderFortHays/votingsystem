// The /sim HTTP API (DESIGN 20; Phase 4a spec 4.11): local only. Every request passes this gate,
// in order:
//   1. Host must be 127.0.0.1:<bound port> or localhost:<bound port> (403 forbidden_host): a page
//      on another site that rebinds its DNS name to 127.0.0.1 still sends its own name as Host;
//   2. an Origin header, if present, must be the dev web origin (403 forbidden_origin);
//   3. only GET and POST (405 method_not_allowed, OPTIONS included: there is no CORS here);
//   4. a POST must carry an Origin (403 forbidden_origin) and an application/json body
//      (415 unsupported_media_type) of at most 16 KiB (413 payload_too_large); bad JSON is 400.
// Every answer is JSON with cache-control: no-store and x-content-type-options: nosniff, and
// never carries an access-control-* header. Errors are { error, message? }.
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import type { z } from 'zod';
import {
  SimApprovePendingRequestSchema,
  SimRandomizeRequestSchema,
  SimRegisterRequestSchema,
  type SimJobView,
  type SimRegisterRequest,
  type SimStatus,
} from '@vs/shared';
import { JobRunningError } from './jobs.js';

export const SIM_BODY_LIMIT = 16 * 1024;

export class SimHttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'SimHttpError';
  }
}

export interface SimRoutes {
  status(): SimStatus;
  randomize(): SimJobView;
  register(body: SimRegisterRequest): SimJobView;
  approvePending(): SimJobView;
}

export interface SimServerOptions {
  /** The only allowed Origin (cfg.web.dev.origin). */
  origin: string;
  /** The port the server listens on (null before listen: every Host is refused then). */
  boundPort(): number | null;
  routes: SimRoutes;
}

function parseBody<T>(schema: z.ZodType<T>, value: unknown): T {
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

export function buildSimServer(options: SimServerOptions): FastifyInstance {
  const app: FastifyInstance = Fastify({
    logger: false,
    bodyLimit: SIM_BODY_LIMIT,
    forceCloseConnections: true,
  });

  // The gate (spec 4.11 order). onRequest runs before any body is read, for unknown paths too.
  app.addHook('onRequest', async (request) => {
    const port = options.boundPort();
    const host = request.headers.host;
    if (port === null || (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`)) {
      throw new SimHttpError(403, 'forbidden_host', 'the simulator answers on 127.0.0.1 only');
    }
    const origin = request.headers.origin;
    if (origin !== undefined && origin !== options.origin) {
      throw new SimHttpError(403, 'forbidden_origin', 'requests must come from the dev website');
    }
    if (request.method !== 'GET' && request.method !== 'POST') {
      throw new SimHttpError(405, 'method_not_allowed', 'only GET and POST');
    }
    if (request.method === 'POST') {
      if (origin === undefined) {
        throw new SimHttpError(403, 'forbidden_origin', 'a POST must carry the website origin');
      }
      if (mediaType(request.headers['content-type']) !== 'application/json') {
        throw new SimHttpError(415, 'unsupported_media_type', 'send application/json');
      }
      const length = Number(request.headers['content-length'] ?? '0');
      if (Number.isFinite(length) && length > SIM_BODY_LIMIT) {
        throw new SimHttpError(413, 'payload_too_large', `at most ${SIM_BODY_LIMIT} bytes`);
      }
    }
  });

  // Every answer, errors included: JSON, not cached, not sniffed, and never a CORS grant.
  app.addHook('onSend', async (_request, reply, payload) => {
    void reply.header('cache-control', 'no-store');
    void reply.header('x-content-type-options', 'nosniff');
    for (const name of Object.keys(reply.getHeaders())) {
      if (name.toLowerCase().startsWith('access-control-')) reply.removeHeader(name);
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

  app.get('/sim/status', async () => options.routes.status());

  app.post('/sim/randomize', async (request, reply) => {
    parseBody(SimRandomizeRequestSchema, request.body);
    return send(reply, 202, options.routes.randomize());
  });

  app.post('/sim/register', async (request, reply) => {
    const body = parseBody(SimRegisterRequestSchema, request.body);
    return send(reply, 202, options.routes.register(body));
  });

  app.post('/sim/approve-pending', async (request, reply) => {
    parseBody(SimApprovePendingRequestSchema, request.body);
    return send(reply, 202, options.routes.approvePending());
  });

  return app;
}
