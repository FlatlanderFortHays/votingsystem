// '@vs/state/extension': the state registry extension (DMV check, registry, registry events, and
// the federal sync loop) plus the pieces the integrator and the e2e suite use.
import type { FastifyInstance } from 'fastify';
import {
  BackgroundLoop,
  parseOrBadRequest,
  type PeerClient,
  type TierContext,
  type TierExtension,
} from '@vs/server-core';
import {
  DmvVerifyRequestSchema,
  RegistryRequestSchema,
  SyncPageQuerySchema,
  type DmvVerifyResponse,
  type RegistryEventsResponse,
  type RegistryResponse,
} from '@vs/shared';
import { dmvCheck } from './dmv.js';
import { createDmvGuard, dmvUnavailable } from './dmv-guard.js';
import { listRegistryEvents } from './events.js';
import { runFederalSync } from './federal-sync.js';
import { submitToRegistry, type RegistryDeps } from './registry.js';
import { countyOfThisState, countySignatureCheck, requireSameCounty } from './signed.js';
import { loadStatesFpKey } from './states-key.js';

export { DMV_NO_MATCH_LIMIT } from './dmv-guard.js';
export { REGISTRY_LOCK_KEY } from './events.js';
export {
  computeFingerprint,
  FP_TAG,
  FP_TAG_V2,
  fingerprintPreimage,
  statesKeyCheck,
} from './fingerprint.js';
export { seedDmvRecords, stateAfterMigrations } from './seed.js';
export { loadStatesFpKey } from './states-key.js';
export { newStatewideId } from './statewide-id.js';

export function createStateRegistryExtension(
  ctx: TierContext,
  deps: { peers?: PeerClient; statesKey?: Uint8Array } = {},
): TierExtension {
  if (ctx.tier.kind !== 'state') throw new Error(`${ctx.tier.id} is not a state tier`);
  // A state without K_states refuses to start: it could not fingerprint anything.
  const statesKey =
    deps.statesKey ??
    loadStatesFpKey({
      rawEnv: ctx.rawEnv,
      keysDir: ctx.env.keysDir,
      warn: (m) => ctx.log('warn', m),
    });
  if (statesKey.length !== 32) throw new Error('K_states must be 32 bytes');
  const registry: RegistryDeps = { ctx, peers: deps.peers ?? ctx.peers, statesKey };
  const dmvGuard = createDmvGuard(ctx);
  const loop = new BackgroundLoop({
    name: 'state registry sync',
    enabled: ctx.env.registrationSyncEnabled,
    intervalMs: ctx.env.registrationSyncIntervalMs,
    run: () => runFederalSync(registry),
    log: ctx.log,
  });

  return {
    name: 'state-registry',
    register(app: FastifyInstance): void {
      const signed = countySignatureCheck(ctx);

      app.post(
        '/dmv/verify',
        { preHandler: signed },
        async (request): Promise<DmvVerifyResponse> => {
          const sender = countyOfThisState(ctx, request);
          const body = parseOrBadRequest(DmvVerifyRequestSchema, request.body);
          requireSameCounty(sender, body.countyId);
          dmvGuard.check(sender);
          const result = await dmvCheck(ctx.pool, body.countyId, body.identity);
          if (result === 'unavailable') throw dmvUnavailable(ctx, body.countyId);
          if (result === 'no_match') dmvGuard.recordNoMatch(sender, '/dmv/verify');
          return { result };
        },
      );

      app.post('/registry', { preHandler: signed }, async (request): Promise<RegistryResponse> => {
        const sender = countyOfThisState(ctx, request);
        const body = parseOrBadRequest(RegistryRequestSchema, request.body);
        requireSameCounty(sender, body.countyId);
        dmvGuard.check(sender);
        const response = await submitToRegistry(registry, body);
        if (response.status === 'rejected' && response.reason === 'dmv_no_match') {
          dmvGuard.recordNoMatch(sender, '/registry');
        }
        ctx.log('info', 'registry submission', {
          countyId: body.countyId,
          applicationId: body.applicationId,
          status: response.status,
        });
        return response;
      });

      app.get(
        '/registry/events',
        { preHandler: signed },
        async (request): Promise<RegistryEventsResponse> => {
          const sender = countyOfThisState(ctx, request);
          const q = parseOrBadRequest(SyncPageQuerySchema, request.query);
          const events = await listRegistryEvents(ctx.pool, sender, q.after, q.limit);
          return { stateId: ctx.tier.id, countyId: sender, events };
        },
      );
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
