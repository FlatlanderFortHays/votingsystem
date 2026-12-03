// The Fastify app every tier runs: the Phase 1 public, read-only routes plus any extensions.
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { z } from 'zod';
import { bytesToB64u, GENESIS_HASH } from '@vs/crypto/ledger';
import {
  AlertQuerySchema,
  BoardQuerySchema,
  ElectionIdSchema,
  ReconcileQuerySchema,
  redactLoggedUrl,
  type AlertList,
  type BoardHead as BoardHeadWire,
  type BoardPage,
  type Health,
  type JurisdictionsConfig,
  type ReconcileStatus,
  type TierElectionStatus,
  type TierInfo,
} from '@vs/shared';
import { listAlerts } from './alerts.js';
import { boardEntryToWire, type BoardStore } from './board.js';
import { corsOriginsFor, installCors } from './cors.js';
import { withTransaction, type Pool } from './db.js';
import type { TierExtension } from './extension.js';
import { HttpError, installErrorHandlers, parseOrBadRequest } from './http.js';
import type { TierIdentity } from './identity.js';
import { readTierElectionStatus } from './lifecycle/status.js';
import type { Reconciler } from './reconcile/reconciler.js';
import { computeReconcileSnapshot, computeReconcileTcList } from './reconcile/snapshot.js';
import { registerRawBody } from './request-signing.js';

export interface TierAppDeps {
  tier: TierInfo;
  jurisdictions: JurisdictionsConfig;
  identity: TierIdentity;
  pool: Pool;
  board: BoardStore;
  reconciler: Reconciler | null;
  now?: () => Date;
  logger?: FastifyServerOptions['logger']; // tests: false
  webMode?: 'dev' | 'production'; // selects the CORS origin; default 'dev'
  extensions?: readonly TierExtension[]; // Phase 2 routes, registered after the core routes
}

const READ_ONLY = { isolation: 'repeatable read', readOnly: true } as const;

// Request logs never carry an alias, a tracking code or a voting key: redactLoggedUrl (@vs/shared,
// shared with the front proxy) keeps the path with long base64url-like segments replaced, no query.
export { redactLoggedUrl };

interface LoggedRequest {
  method: string;
  url: string;
  host?: string;
  ip?: string;
  socket?: { remotePort?: number };
}

function requestSerializer(req: LoggedRequest): Record<string, unknown> {
  return {
    method: req.method,
    url: redactLoggedUrl(req.url),
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort,
  };
}

function withRedactedRequests(
  logger: FastifyServerOptions['logger'] | undefined,
): FastifyServerOptions['logger'] {
  if (logger === undefined || logger === false) return false;
  if (logger === true) return { serializers: { req: requestSerializer } };
  return {
    ...logger,
    serializers: { ...(logger.serializers ?? {}), req: requestSerializer },
  } as FastifyServerOptions['logger'];
}
const ElectionParamsSchema = z.strictObject({ electionId: ElectionIdSchema });

export function buildTierApp(deps: TierAppDeps): FastifyInstance {
  const { tier, pool, board } = deps;
  const app: FastifyInstance = Fastify({
    logger: withRedactedRequests(deps.logger),
    bodyLimit: 262_144,
    // Idle keep-alive sockets (from peers' reconcilers) must not hold close() open.
    forceCloseConnections: 'idle',
  });
  registerRawBody(app);
  installErrorHandlers(app);
  installCors(app, corsOriginsFor(deps.jurisdictions, deps.webMode ?? 'dev'));

  const reconcileQuery = (query: unknown): { electionId: string; countyId: string } => {
    const q = parseOrBadRequest(ReconcileQuerySchema, query);
    if (!tier.scope.includes(q.county)) {
      throw new HttpError(
        404,
        'county_not_in_scope',
        `${tier.id} does not hold county ${q.county}`,
      );
    }
    return { electionId: q.election, countyId: q.county };
  };

  app.get('/health', async (_request, reply) => {
    try {
      const head = await board.head(pool);
      const body: Health = {
        status: 'ok',
        tier: tier.id,
        kind: tier.kind,
        db: 'ok',
        boardSeq: head.seq,
      };
      return body;
    } catch (error) {
      app.log.warn({ err: error }, 'health check: database unavailable');
      const body: Health = {
        status: 'error',
        tier: tier.id,
        kind: tier.kind,
        db: 'error',
        boardSeq: null,
      };
      return reply.code(503).send(body);
    }
  });

  app.get('/board', async (request) => {
    const q = parseOrBadRequest(BoardQuerySchema, request.query);
    // Entries and head from one snapshot, so the page and its head are consistent.
    return withTransaction(
      pool,
      async (client): Promise<BoardPage> => {
        const rows = await board.list(client, q.after, q.limit);
        const head = await board.head(client);
        return {
          tier: tier.id,
          entries: rows.map(boardEntryToWire),
          head: { seq: head.seq, entryHash: bytesToB64u(head.entryHash) },
        };
      },
      READ_ONLY,
    );
  });

  app.get('/board/head', async () => {
    return withTransaction(
      pool,
      async (client): Promise<BoardHeadWire> => {
        const head = await board.head(client);
        if (head.seq === 0) {
          return { tier: tier.id, seq: 0, entryHash: bytesToB64u(GENESIS_HASH), sig: null };
        }
        const entry = await board.get(client, head.seq);
        return {
          tier: tier.id,
          seq: head.seq,
          entryHash: bytesToB64u(head.entryHash),
          sig: entry ? bytesToB64u(entry.sig) : null,
        };
      },
      READ_ONLY,
    );
  });

  app.get('/reconcile', async (request) => {
    const { electionId, countyId } = reconcileQuery(request.query);
    return computeReconcileSnapshot(pool, tier.id, electionId, countyId);
  });

  app.get('/reconcile/tcs', async (request) => {
    const { electionId, countyId } = reconcileQuery(request.query);
    return computeReconcileTcList(pool, tier.id, electionId, countyId);
  });

  app.get('/reconcile/status', async (): Promise<ReconcileStatus> => {
    return { tier: tier.id, pairs: deps.reconciler?.status() ?? [] };
  });

  app.get('/alerts', async (request): Promise<AlertList> => {
    const q = parseOrBadRequest(AlertQuerySchema, request.query);
    const filter: { electionId?: string; countyId?: string; limit: number } = { limit: q.limit };
    if (q.election !== undefined) filter.electionId = q.election;
    if (q.county !== undefined) filter.countyId = q.county;
    return { tier: tier.id, alerts: await listAlerts(pool, filter) };
  });

  // This tier's own view of an election (spec 11): what it verified and applied from federal's
  // signed records. An unknown election answers 200 with nulls, so a lagging tier shows "not yet".
  app.get('/election-status/:electionId', async (request): Promise<TierElectionStatus> => {
    const { electionId } = parseOrBadRequest(ElectionParamsSchema, request.params);
    return withTransaction(
      pool,
      (client) => readTierElectionStatus(client, tier.id, electionId),
      READ_ONLY,
    );
  });

  for (const ext of deps.extensions ?? []) ext.register(app);

  return app;
}
