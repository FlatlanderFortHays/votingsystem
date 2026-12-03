// The county's voter-facing voting routes (DESIGN 10.1, 14; spec 4.8): GET /me/ballot (the alias
// and the ballot view), POST /me/voting-key/{options,verify} (the separate voting passkey and its
// roster entry, pushed to the state and federal), the roster push retry loop, and the hook that
// deletes the alias links when CLOSED is applied. The ballot routes every tier shares come from
// createVotingExtension in @vs/server-core/voting.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  clientRateLimiter,
  enforceClientRateLimit,
  enforceSubjectRateLimit,
  RATE_LIMITS,
  VISITOR_TOTAL_LIMITS,
  VisitorBudget,
  type AuthService,
  type PeerClient,
  type TierContext,
  type TierExtension,
} from '@vs/server-core';
import type { RecordAppliedHook } from '@vs/server-core/lifecycle';
import { createCloseHook } from './close.js';
import { registerMyBallotRoute } from './me-ballot.js';
import { createRosterPushLoop } from './roster-push.js';
import { registerVotingKeyRoutes } from './voting-key.js';

export interface CountyVotingDeps {
  ctx: TierContext;
  auth: AuthService;
  peers: PeerClient;
  limit: {
    myBallot(request: FastifyRequest): void;
    myBallotAccount(request: FastifyRequest, principalId: string): void;
    votingKey(request: FastifyRequest): void;
    votingKeyAccount(request: FastifyRequest, principalId: string): void;
  };
  budget: { votingKey: VisitorBudget };
}

export function createCountyVotingExtension(
  ctx: TierContext,
  deps: { auth: AuthService; peers?: PeerClient },
): { extension: TierExtension; onRecordApplied: RecordAppliedHook } {
  if (ctx.tier.kind !== 'county' || ctx.tier.stateId === null) {
    throw new Error(`${ctx.tier.id} is not a county tier`);
  }
  const clock = { now: (): number => ctx.now().getTime() };
  const myBallot = clientRateLimiter(RATE_LIMITS.myBallot, ctx.env, clock);
  const votingKey = clientRateLimiter(RATE_LIMITS.votingKey, ctx.env, clock);
  const webMode = ctx.env.webMode;
  const peers = deps.peers ?? ctx.peers;
  const d: CountyVotingDeps = {
    ctx,
    auth: deps.auth,
    peers,
    limit: {
      myBallot: (r) => enforceClientRateLimit(myBallot, r, webMode),
      myBallotAccount: (r, id) => enforceSubjectRateLimit(myBallot, r, webMode, `principal:${id}`),
      votingKey: (r) => enforceClientRateLimit(votingKey, r, webMode),
      votingKeyAccount: (r, id) =>
        enforceSubjectRateLimit(votingKey, r, webMode, `principal:${id}`),
    },
    budget: { votingKey: new VisitorBudget(VISITOR_TOTAL_LIMITS.votingKey, ctx.env, clock) },
  };
  const loop = createRosterPushLoop(ctx, peers);
  return {
    extension: {
      name: 'county-voting',
      register(app: FastifyInstance): void {
        registerMyBallotRoute(app, d);
        registerVotingKeyRoutes(app, d);
      },
      start: () => loop.start(),
      stop: () => loop.stop(),
      runOnce: () => loop.runOnce(),
    },
    onRecordApplied: createCloseHook(ctx),
  };
}
