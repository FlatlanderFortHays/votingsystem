// '@vs/county/extension': county voter registration (applications, the registrar portal, the
// voter's registration view) and the county sync loop. Passkeys and sessions come from the
// AuthService the integrator passes in.
import type { FastifyInstance } from 'fastify';
import type { AuthService, PeerClient, TierContext, TierExtension } from '@vs/server-core';
import { registerApplicationRoutes } from './registration/applications.js';
import { makeDeps } from './registration/deps.js';
import { BackgroundLoop } from './registration/loop.js';
import { registerRegistrarRoutes } from './registration/registrar.js';
import { runCountySync } from './registration/sync.js';
import { registerVoterRoutes } from './registration/voter.js';

export { applyStateOutcome, outcomeApplies } from './registration/transitions.js';
export type { StateOutcome } from './registration/transitions.js';
export { STATUS_TOKEN_TAG, statusTokenHash } from './registration/store.js';

export function createCountyRegistrationExtension(
  ctx: TierContext,
  deps: { auth: AuthService; peers?: PeerClient },
): TierExtension {
  const d = makeDeps(ctx, deps);
  const loop = new BackgroundLoop({
    name: 'county registration sync',
    enabled: ctx.env.registrationSyncEnabled,
    intervalMs: ctx.env.registrationSyncIntervalMs,
    run: () => runCountySync(d),
    log: ctx.log,
  });
  return {
    name: 'county-registration',
    register(app: FastifyInstance): void {
      registerApplicationRoutes(app, d);
      registerRegistrarRoutes(app, d);
      registerVoterRoutes(app, d);
    },
    start(): void {
      loop.start();
    },
    stop(): Promise<void> {
      return loop.stop();
    },
    runOnce(): Promise<void> {
      return loop.runOnce();
    },
  };
}
