// The count extension every tier runs (Phase 5b spec 7.3.1): the public GET /totals and
// GET /results, and a background loop running the count step (step.ts). At federal it is federal's
// own results step, and runForElection is called right after Start the count and after the last
// trustee's shares are uploaded. No new environment variable: ELECTION_SYNC_ENABLED and
// ELECTION_SYNC_INTERVAL_MS drive the loop, as they drive the election follow loop. At a state or
// county it is registered after the follow extension, so one runOnce applies record 5, then counts.
import type { FastifyInstance } from 'fastify';
import { BackgroundLoop } from '../background-loop.js';
import type { TierContext, TierExtension } from '../extension.js';
import type { PeerClient } from '../peer-client.js';
import { registerCountReadRoutes } from './routes.js';
import { CountMemory, runCountSync } from './step.js';

export interface CountExtension extends TierExtension {
  /** One count pass for one election now (federal: after the last share upload). Never throws. */
  runForElection(electionId: string): Promise<void>;
}

export function createCountExtension(
  ctx: TierContext,
  deps: { peers?: PeerClient } = {},
): CountExtension {
  const peers = deps.peers ?? ctx.peers;
  const memory = new CountMemory();
  // Passes asked for explicitly (runOnce: tests, e2e) ignore the per-election back-off; the
  // loop's own timed passes honour it (review F5).
  let explicitPasses = 0;
  const loop = new BackgroundLoop({
    name: 'count',
    enabled: ctx.env.electionSyncEnabled,
    intervalMs: ctx.env.electionSyncIntervalMs,
    run: () => {
      const backoff = explicitPasses === 0;
      if (!backoff) explicitPasses--;
      return runCountSync({ ctx, peers, memory, backoff }).then(() => undefined);
    },
    log: ctx.log,
  });
  return {
    name: 'count',
    register(app: FastifyInstance): void {
      registerCountReadRoutes(app, ctx, memory);
    },
    start: () => loop.start(),
    stop: () => loop.stop(),
    runOnce: () => {
      explicitPasses++;
      return loop.runOnce();
    },
    async runForElection(electionId: string): Promise<void> {
      try {
        await runCountSync({ ctx, peers, memory, electionId });
      } catch (error) {
        ctx.log('error', 'count: run failed', {
          electionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}
