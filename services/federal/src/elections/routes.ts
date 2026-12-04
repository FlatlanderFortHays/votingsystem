// Federal's election routes (DESIGN 14; spec 9.2): public reads anyone (followers, the website,
// trustees) verifies against the pinned federal key, and admin-only lifecycle actions; Phase 5b adds
// the count's routes (count.ts). Admin routes
// check the session first, then the params, then the body; POST /elections checks its per-client
// create rate limit (and, for visitors of the public site, one bucket all of them share) before all
// of that (hosting spec 3.5).
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  clientRateLimiter,
  enforceClientRateLimit,
  HttpError,
  isPublicVisitor,
  parseOrBadRequest,
  RATE_LIMITS,
  VISITOR_TOTAL_LIMITS,
  withTransaction,
  type PeerClient,
  type SessionInfo,
  type TierContext,
} from '@vs/server-core';
import type { CountExtension } from '@vs/server-core/count';
import {
  CloseElectionRequestSchema,
  CreateElectionRequestSchema,
  ElectionIdSchema,
  EmptyRequestSchema,
  FinalizeManifestRequestSchema,
  TrusteePublicKeySchema,
  type ElectionDetail,
  type ElectionList,
} from '@vs/shared';
import {
  closeElection,
  createElection,
  finalizeManifest,
  openElection,
  startKeyCeremony,
  uploadTrusteeKey,
} from './actions.js';
import { registerCountRoutes } from './count.js';
import { listElectionSummaries, readElectionDetail } from './views.js';
import type { ElectionAdminAuth } from '../extension.js';

const ElectionParamsSchema = z.strictObject({ electionId: ElectionIdSchema });
const READ_ONLY = { isolation: 'repeatable read', readOnly: true } as const;

export function registerElectionRoutes(
  app: FastifyInstance,
  ctx: TierContext,
  auth: ElectionAdminAuth,
  count: { count: CountExtension; peers: PeerClient },
): void {
  const admin = (request: FastifyRequest): Promise<SessionInfo> =>
    auth.requireSession(request, ['admin']);
  // Visitors and local callers (the simulator; hosting spec 3.1) have separate budgets.
  const createLimiter = clientRateLimiter(RATE_LIMITS.electionCreate, ctx.env, {
    visitorTotal: VISITOR_TOTAL_LIMITS.electionCreate,
  });
  const electionIdOf = (request: FastifyRequest): string =>
    parseOrBadRequest(ElectionParamsSchema, request.params).electionId;

  // Read after the action's transaction committed, from the same tables.
  const detailOf = async (electionId: string): Promise<ElectionDetail> => {
    const detail = await withTransaction(
      ctx.pool,
      (client) => readElectionDetail(client, ctx.jurisdictions, electionId),
      READ_ONLY,
    );
    if (detail === null) throw new HttpError(404, 'unknown_election', `no election ${electionId}`);
    return detail;
  };

  app.get('/elections', async (): Promise<ElectionList> => {
    const elections = await withTransaction(ctx.pool, listElectionSummaries, READ_ONLY);
    return { tier: ctx.tier.id, elections };
  });

  app.get('/elections/:electionId', async (request): Promise<ElectionDetail> => {
    return detailOf(electionIdOf(request));
  });

  app.post('/elections', async (request, reply) => {
    enforceClientRateLimit(createLimiter, request, ctx.env.webMode);
    const session = await admin(request);
    const body = parseOrBadRequest(CreateElectionRequestSchema, request.body);
    const electionId = await createElection(ctx, session, body, {
      visitor: isPublicVisitor(request, ctx.env.webMode),
    });
    return reply.code(201).send(await detailOf(electionId));
  });

  app.post('/elections/:electionId/start-ceremony', async (request): Promise<ElectionDetail> => {
    const session = await admin(request);
    const electionId = electionIdOf(request);
    parseOrBadRequest(EmptyRequestSchema, request.body);
    return detailOf(await startKeyCeremony(ctx, session, electionId));
  });

  app.post('/elections/:electionId/trustees', async (request, reply) => {
    const session = await admin(request);
    const electionId = electionIdOf(request);
    const key = parseOrBadRequest(TrusteePublicKeySchema, request.body);
    await uploadTrusteeKey(ctx, session, electionId, key);
    return reply.code(201).send(await detailOf(electionId));
  });

  app.post('/elections/:electionId/finalize', async (request, reply) => {
    const session = await admin(request);
    const electionId = electionIdOf(request);
    const window = parseOrBadRequest(FinalizeManifestRequestSchema, request.body);
    await finalizeManifest(ctx, session, electionId, window);
    return reply.code(201).send(await detailOf(electionId));
  });

  app.post('/elections/:electionId/open', async (request): Promise<ElectionDetail> => {
    const session = await admin(request);
    const electionId = electionIdOf(request);
    parseOrBadRequest(EmptyRequestSchema, request.body);
    return detailOf(await openElection(ctx, session, electionId));
  });

  app.post('/elections/:electionId/close', async (request): Promise<ElectionDetail> => {
    const session = await admin(request);
    const electionId = electionIdOf(request);
    parseOrBadRequest(CloseElectionRequestSchema, request.body);
    return detailOf(await closeElection(ctx, session, electionId));
  });

  // Phase 5b: the count (start-count, shares, certify, the public count view).
  registerCountRoutes(app, ctx, { admin, count: count.count, peers: count.peers, detailOf });
}
