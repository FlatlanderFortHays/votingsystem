// '@vs/federal/extension': federal's Phase 2 routes (cross-state fingerprints and their flags).
import type { FastifyInstance } from 'fastify';
import type { TierContext, TierExtension } from '@vs/server-core';
import { registerFingerprintRoutes } from './fingerprints.js';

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
