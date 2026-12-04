// '@vs/federal/extension': federal's routes beyond the core: cross-state fingerprints and their
// flags (Phase 2), and the election lifecycle (Phase 3: public reads, admin actions, the key
// ceremony and the federal-signed manifest), and Phase 5a's "Start next year" (POST /demo-year,
// federal's signed year record), and Phase 5b's count (start-count, shares, certify, count view).
import type { FastifyInstance } from 'fastify';
import type { AuthService, PeerClient, TierContext, TierExtension } from '@vs/server-core';
import { createCountExtension, type CountExtension } from '@vs/server-core/count';
import { registerDemoYearRoutes } from './demo-year.js';
import { registerElectionRoutes } from './elections/routes.js';
import { registerFingerprintRoutes } from './fingerprints.js';

export { startNextYear } from './demo-year.js';
export { FINGERPRINT_LOCK_KEY } from './fingerprints.js';

export function createFederalFingerprintExtension(ctx: TierContext): TierExtension {
  if (ctx.tier.kind !== 'federal') throw new Error(`${ctx.tier.id} is not the federal tier`);
  return {
    name: 'federal-fingerprints',
    register(app: FastifyInstance): void {
      registerFingerprintRoutes(app, ctx);
    },
  };
}

/** What the election routes need from the AuthService (the integrator passes createAuthService(ctx)). */
export type ElectionAdminAuth = Pick<AuthService, 'requireSession'>;

/**
 * Federal's election lifecycle routes (public reads + admin actions) and, Phase 5b, the count's
 * routes. `count` is federal's count extension (service-options.ts registers it for its loop and its
 * GET /totals and /results); without one (tests of the lifecycle alone) a private one is made whose
 * loop never starts. `peers` (default ctx.peers) is how start-count and certify reach the other
 * tiers. Throws unless federal.
 */
export function createFederalElectionExtension(
  ctx: TierContext,
  deps: { auth: ElectionAdminAuth; count?: CountExtension; peers?: PeerClient },
): TierExtension {
  if (ctx.tier.kind !== 'federal') throw new Error(`${ctx.tier.id} is not the federal tier`);
  const peers = deps.peers ?? ctx.peers;
  const count = deps.count ?? createCountExtension(ctx, { peers });
  return {
    name: 'federal-elections',
    register(app: FastifyInstance): void {
      registerElectionRoutes(app, ctx, deps.auth, { count, peers });
      registerDemoYearRoutes(app, ctx, deps.auth);
    },
  };
}
