// The public applicant routes (spec 9.2, 11.2): apply, and check an application's status with the
// status token handed out once at apply time. Neither route is a DMV oracle: the DMV is only asked
// when a registrar approves. The status view carries no PII.
import type { FastifyInstance } from 'fastify';
import { b64uToBytes, randomBytes } from '@vs/crypto/ledger';
import {
  clientRateLimiter,
  enforceClientRateLimit,
  HttpError,
  isPublicVisitor,
  parseOrBadRequest,
  RATE_LIMITS,
  VISITOR_TOTAL_LIMITS,
  withTransaction,
} from '@vs/server-core';
import {
  ApplicationRequestSchema,
  type ApplicationCreated,
  type ApplicationStatusView,
} from '@vs/shared';
import { applicationIdParam, newApplicationId, type CountyRegistrationDeps } from './deps.js';
import {
  insertApplication,
  insertApplicationEvent,
  loadApplicationByStatusToken,
  statusTokenHash,
  statusTokenToWire,
  toStatusView,
} from './store.js';

const BEARER_RE = /^Bearer ([A-Za-z0-9_-]{43})$/;

function statusTokenFrom(header: unknown): Uint8Array {
  const m = typeof header === 'string' ? BEARER_RE.exec(header) : null;
  if (m === null || m[1] === undefined) throw new HttpError(401, 'unauthenticated');
  try {
    return b64uToBytes(m[1], 32);
  } catch {
    throw new HttpError(401, 'unauthenticated');
  }
}

export function registerApplicationRoutes(
  app: FastifyInstance,
  deps: CountyRegistrationDeps,
): void {
  const { ctx } = deps;
  // Visitors and local callers (the simulator; hosting spec 3.1) have separate budgets; visitors
  // of the public site also share one bucket (an application row is never deleted).
  const applyLimiter = clientRateLimiter(RATE_LIMITS.apply, ctx.env, {
    visitorTotal: VISITOR_TOTAL_LIMITS.apply,
  });
  const statusLimiter = clientRateLimiter(RATE_LIMITS.applicationStatus, ctx.env);

  app.post('/applications', async (request, reply): Promise<ApplicationCreated> => {
    enforceClientRateLimit(applyLimiter, request, ctx.env.webMode);
    // A visitor of the public site stops at VISITOR_APPLICATION_LIMIT, so the rest of
    // APPLICATION_LIMIT stays free for the simulator's voters (local class).
    const visitorLimit = isPublicVisitor(request, ctx.env.webMode)
      ? ctx.env.visitorApplicationLimit
      : null;
    const total = ctx.env.applicationLimit;
    const byVisitorLimit = visitorLimit !== null && (total === null || visitorLimit < total);
    const applicationLimit = byVisitorLimit ? visitorLimit : total;
    const limitText = byVisitorLimit
      ? `this demo county takes at most ${applicationLimit} applications from the website; the operator can reset the demo`
      : `this demo county holds at most ${applicationLimit} applications; the operator can reset the demo`;
    const body = parseOrBadRequest(ApplicationRequestSchema, request.body);
    if (body.countyId !== ctx.tier.id) {
      throw new HttpError(400, 'wrong_county', `this is ${ctx.tier.id}, not ${body.countyId}`);
    }
    const id = newApplicationId();
    const token = randomBytes(32);
    const at = ctx.now();
    await withTransaction(ctx.pool, async (client) => {
      // Bounded storage for the open public demo (hosting spec 3.6). Concurrent applies may
      // overshoot by at most the pool size; accepted.
      if (applicationLimit !== null) {
        const { rows } = await client.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM applications',
        );
        if ((rows[0]?.n ?? 0) >= applicationLimit) {
          throw new HttpError(409, 'application_limit', limitText);
        }
      }
      await insertApplication(client, {
        id,
        countyId: ctx.tier.id,
        identity: body.identity,
        statusTokenHash: statusTokenHash(token),
        at,
      });
      await insertApplicationEvent(client, {
        applicationId: id,
        status: 'submitted',
        reason: null,
        actor: 'applicant',
        registrarId: null,
        at,
      });
    });
    ctx.log('info', 'application submitted', { applicationId: id });
    void reply.code(201);
    return {
      applicationId: id,
      countyId: ctx.tier.id,
      status: 'submitted',
      statusToken: statusTokenToWire(token),
      submittedAt: at.toISOString(),
    };
  });

  app.get('/applications/:id/status', async (request): Promise<ApplicationStatusView> => {
    enforceClientRateLimit(statusLimiter, request, ctx.env.webMode);
    const token = statusTokenFrom(request.headers.authorization);
    const id = applicationIdParam(request.params);
    const row = await loadApplicationByStatusToken(ctx.pool, id, statusTokenHash(token));
    // Unknown id and wrong token look the same.
    if (row === null) throw new HttpError(404, 'not_found');
    return toStatusView(row);
  });
}
