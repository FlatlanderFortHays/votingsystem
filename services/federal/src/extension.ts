// '@vs/federal/extension': federal's routes beyond the core: cross-state fingerprints and their
// flags (Phase 2), and the election lifecycle (Phase 3: public reads, admin actions, the key
// ceremony and the federal-signed manifest), and Phase 5a's "Start next year" (POST /demo-year,
// federal's signed year record).
import type { FastifyInstance } from 'fastify';
import type { AuthService, TierContext, TierExtension } from '@vs/server-core';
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

/** Federal's election lifecycle routes (public reads + admin actions). Throws unless federal. */
export function createFederalElectionExtension(
  ctx: TierContext,
  deps: { auth: ElectionAdminAuth },
): TierExtension {
  if (ctx.tier.kind !== 'federal') throw new Error(`${ctx.tier.id} is not the federal tier`);
  return {
    name: 'federal-elections',
    register(app: FastifyInstance): void {
      registerElectionRoutes(app, ctx, deps.auth);
      registerDemoYearRoutes(app, ctx, deps.auth);
    },
  };
}
