// CORS for the browser front end (DESIGN 15): exactly one allowed origin per web mode, no
// credentials mode (sessions are Bearer tokens, never cookies), GET and POST only.
import type { FastifyInstance } from 'fastify';
import { webSettings, type JurisdictionsConfig } from '@vs/shared';

const ALLOWED_METHODS = ['GET', 'POST'] as const;
const PREFLIGHT_MAX_AGE_S = 600;

export function corsOriginsFor(cfg: JurisdictionsConfig, webMode: 'dev' | 'production'): string[] {
  return [webSettings(cfg, webMode).origin];
}

export function installCors(app: FastifyInstance, allowedOrigins: readonly string[]): void {
  const allowed = new Set(allowedOrigins);
  const allowedOrigin = (value: string | string[] | undefined): string | null =>
    typeof value === 'string' && allowed.has(value) ? value : null;

  // Simple and actual requests: tag the response only for the allowed origin. Any other origin is
  // still served; without the header the browser refuses to hand the response to the page.
  app.addHook('onRequest', async (request, reply) => {
    const origin = allowedOrigin(request.headers.origin);
    if (origin === null) return;
    void reply.header('access-control-allow-origin', origin);
    void reply.header('vary', 'Origin');
    void reply.header('access-control-expose-headers', 'retry-after');
  });

  app.options('/*', async (request, reply) => {
    const origin = allowedOrigin(request.headers.origin);
    const method = request.headers['access-control-request-method'];
    if (
      origin === null ||
      typeof method !== 'string' ||
      !(ALLOWED_METHODS as readonly string[]).includes(method)
    ) {
      return reply.code(403).send({ error: 'cors_forbidden' });
    }
    return reply
      .code(204)
      .header('access-control-allow-origin', origin)
      .header('access-control-allow-methods', ALLOWED_METHODS.join(', '))
      .header('access-control-allow-headers', 'authorization, content-type')
      .header('access-control-max-age', String(PREFLIGHT_MAX_AGE_S))
      .header('vary', 'Origin')
      .send();
  });
}
