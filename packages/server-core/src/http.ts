import type { FastifyInstance } from 'fastify';
import type { z } from 'zod';

// An error a route throws on purpose; the error handler turns it into `{ error, message? }`.
export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message?: string,
    readonly headers: Readonly<Record<string, string>> = {},
  ) {
    super(message ?? code);
    this.name = 'HttpError';
  }
}

export function parseOrBadRequest<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const message = result.error.issues
    .map((i) => `${i.path.length > 0 ? i.path.map(String).join('.') : '(input)'}: ${i.message}`)
    .join('; ');
  throw new HttpError(400, 'bad_request', message);
}

function statusOf(error: unknown): number | null {
  if (typeof error === 'object' && error !== null && 'statusCode' in error) {
    const s = (error as { statusCode: unknown }).statusCode;
    if (typeof s === 'number' && Number.isInteger(s)) return s;
  }
  return null;
}

// Errors leave as `{ error, message? }` and never carry a stack trace or SQL text.
export function installErrorHandlers(app: FastifyInstance): void {
  app.setNotFoundHandler((_request, reply) => {
    void reply.code(404).send({ error: 'not_found' });
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError) {
      const body: { error: string; message?: string } = { error: error.code };
      if (error.message !== error.code) body.message = error.message;
      for (const [name, value] of Object.entries(error.headers)) void reply.header(name, value);
      return reply.code(error.statusCode).send(body);
    }
    const status = statusOf(error);
    if (status !== null && status >= 400 && status < 500) {
      // Fastify's own client errors (bad JSON, body too large, wrong content type).
      return reply
        .code(status)
        .send({ error: 'bad_request', message: error instanceof Error ? error.message : '' });
    }
    request.log.error({ err: error }, 'request failed');
    return reply.code(500).send({ error: 'internal' });
  });
}
