// The Fastify app every tier runs: the Phase 1 public, read-only routes plus any extensions.
import Fastify, {
  type FastifyInstance,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify';
import { z } from 'zod';
import { b64uToBytes, bytesToB64u, GENESIS_HASH } from '@vs/crypto/ledger';
import {
  listTiers,
  AlertQuerySchema,
  BoardQuerySchema,
  ElectionIdSchema,
  ReconcileQuerySchema,
  ReconcileSummaryQuerySchema,
  redactLoggedUrl,
  type AlertList,
  type BoardHead as BoardHeadWire,
  type BoardPage,
  type DemoYearStatus,
  type Health,
  type JurisdictionsConfig,
  type ReconcileStatus,
  type ReconcileSummary,
  type TierElectionStatus,
  type TierInfo,
} from '@vs/shared';
import { listAlerts } from './alerts.js';
import { boardEntryToWire, type BoardStore } from './board.js';
import { corsOriginsFor, installCors } from './cors.js';
import { withTransaction, type Pool } from './db.js';
import type { ServerEnv } from './env.js';
import type { TierExtension } from './extension.js';
import { HttpError, installErrorHandlers, parseOrBadRequest } from './http.js';
import type { TierIdentity } from './identity.js';
import { readDemoYearStatus } from './lifecycle/demo-year.js';
import { readTierElectionStatus } from './lifecycle/status.js';
import {
  clientRateLimiter,
  enforceClientRateLimit,
  isPublicVisitor,
  RATE_LIMITS,
  type ClientRateLimiter,
} from './rate-limit.js';
import type { Reconciler } from './reconcile/reconciler.js';
import {
  computeReconcileSnapshot,
  computeReconcileSummary,
  computeReconcileTcList,
} from './reconcile/snapshot.js';
import { createSignedTierCheck } from './signed-tier.js';
import {
  ReplayCache,
  registerRawBody,
  TIER_HEADER,
  verifySignedRequest,
} from './request-signing.js';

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
  /** Phase 5a: DEMO_YEAR_ENABLED (GET /demo-year reports it; default off), the rate-limit
   *  multipliers of the public GET /demo-year (default 1) and the tier-signature skew a follower's
   *  signed GET /demo-year is checked with (default 60 s). runTierService passes its env. */
  env?: Partial<
    Pick<
      ServerEnv,
      'demoYearEnabled' | 'rateLimitMultiplier' | 'localRateLimitMultiplier' | 'requestMaxSkewMs'
    >
  >;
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

  // Phase 5b (spec 7.1, 7.2): the website's cheating checks poll the reconcile and alert reads, so
  // visitors of the public site (production web mode, the visitor class) are limited there. The
  // local class (the simulator, peers' reconcilers over loopback), dev web mode and signed tier
  // requests never are, so nothing existing changes for the reconciler, tests or `npm run demo`.
  const webMode = deps.webMode ?? 'dev';
  const limitEnv = {
    rateLimitMultiplier: deps.env?.rateLimitMultiplier ?? 1,
    localRateLimitMultiplier:
      deps.env?.localRateLimitMultiplier ?? deps.env?.rateLimitMultiplier ?? 1,
  };
  const signedTier = createSignedTierCheck({
    tier,
    jurisdictions: deps.jurisdictions,
    maxSkewMs: deps.env?.requestMaxSkewMs ?? 60_000,
  });
  const summaryLimiter = clientRateLimiter(RATE_LIMITS.reconcileSummary, limitEnv);
  const reconcileReadLimiter = clientRateLimiter(RATE_LIMITS.reconcileRead, limitEnv);
  const alertsReadLimiter = clientRateLimiter(RATE_LIMITS.alertsRead, limitEnv);
  const visitorLimit = (limiter: ClientRateLimiter, request: FastifyRequest): void => {
    if (!isPublicVisitor(request, webMode) || signedTier(request)) return;
    enforceClientRateLimit(limiter, request, webMode);
  };

  app.get('/reconcile', async (request) => {
    visitorLimit(reconcileReadLimiter, request);
    const { electionId, countyId } = reconcileQuery(request.query);
    return computeReconcileSnapshot(pool, tier.id, electionId, countyId);
  });

  app.get('/reconcile/tcs', async (request) => {
    visitorLimit(reconcileReadLimiter, request);
    const { electionId, countyId } = reconcileQuery(request.query);
    return computeReconcileTcList(pool, tier.id, electionId, countyId);
  });

  // Phase 5b: every county of this tier's scope in one snapshot, with its roster size (federal's
  // start-count, the followers' basis re-check and the website's cheating checks read it).
  app.get('/reconcile/summary', async (request): Promise<ReconcileSummary> => {
    visitorLimit(summaryLimiter, request);
    const q = parseOrBadRequest(ReconcileSummaryQuerySchema, request.query);
    return computeReconcileSummary(pool, tier, q.election);
  });

  app.get('/reconcile/status', async (request): Promise<ReconcileStatus> => {
    visitorLimit(alertsReadLimiter, request);
    return { tier: tier.id, pairs: deps.reconciler?.status() ?? [] };
  });

  app.get('/alerts', async (request): Promise<AlertList> => {
    visitorLimit(alertsReadLimiter, request);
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

  // Phase 5a: this tier's demo year (spec 5.2): its DEMO_YEAR_ENABLED flag, its calendar year
  // (America/Chicago), its current year and federal's signed year records it verified and stored
  // (federal: the ones it signed). Public, like GET /counts.
  const yearEnv = {
    demoYearEnabled: deps.env?.demoYearEnabled ?? false,
    rateLimitMultiplier: deps.env?.rateLimitMultiplier ?? 1,
    localRateLimitMultiplier:
      deps.env?.localRateLimitMultiplier ?? deps.env?.rateLimitMultiplier ?? 1,
  };
  const demoYearLimiter = clientRateLimiter(RATE_LIMITS.demoYearStatus, yearEnv);
  // Every state and county polls federal's GET /demo-year at the start of each follow pass, all
  // over loopback, so per client they would share one bucket (18 followers at a 5 s pass is 216
  // calls a minute against 120). A follower's request carries its tier signature (peer-client
  // signs every call): one that verifies against a state's or county's pinned key, inside the
  // skew window and not replayed, is not counted. Anything else (a browser, a bad or replayed
  // signature) is limited per client as before.
  const maxSkewMs = deps.env?.requestMaxSkewMs ?? 60_000;
  const followerReplays = new ReplayCache(maxSkewMs * 2);
  const followerKeys = new Map<string, Uint8Array>();
  for (const peer of listTiers(deps.jurisdictions)) {
    if ((peer.kind === 'state' || peer.kind === 'county') && peer.publicKey !== null) {
      followerKeys.set(peer.id, b64uToBytes(peer.publicKey, 32));
    }
  }
  const isSignedFollower = (request: FastifyRequest): boolean => {
    if (request.headers[TIER_HEADER] === undefined) return false;
    const result = verifySignedRequest({
      method: request.method,
      path: request.url,
      headers: request.headers,
      body: new Uint8Array(0),
      audience: tier.id,
      nowMs: Date.now(),
      maxSkewMs,
      resolvePublicKey: (tierId) => followerKeys.get(tierId) ?? null,
      replayCache: followerReplays,
    });
    return result.ok;
  };
  const now = deps.now ?? ((): Date => new Date());
  app.get('/demo-year', async (request): Promise<DemoYearStatus> => {
    if (!isSignedFollower(request)) {
      enforceClientRateLimit(demoYearLimiter, request, deps.webMode ?? 'dev');
    }
    return withTransaction(
      pool,
      (client) =>
        readDemoYearStatus(client, {
          tier: { id: tier.id },
          env: { demoYearEnabled: yearEnv.demoYearEnabled },
          now,
        }),
      READ_ONLY,
    );
  });

  for (const ext of deps.extensions ?? []) ext.register(app);

  return app;
}
