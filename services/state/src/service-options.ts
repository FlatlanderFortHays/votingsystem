// How a state tier runs: the common + state migrations, the DMV seed (owner role, right after the
// migrations), the registry extension (DMV check, registry, events, the federal sync loop) and the
// election follow loop (Phase 3: verifies and applies federal's signed lifecycle records and
// manifest against the federal key pinned in config), and the public GET /counts (Phase 4a: the
// registry's registered voters per county; DESIGN 11.4, 15), and voting (Phase 4b: the shared
// ballot routes and POST /roster from its counties; DESIGN 10). The registry extension refuses to
// start without K_states. No auth routes are mounted at a state.
import type { RunTierServiceOptions } from '@vs/server-core';
import { createCountExtension } from '@vs/server-core/count';
import { createCountsExtension } from '@vs/server-core/counts';
import { createElectionFollowExtension } from '@vs/server-core/lifecycle';
import { createVotingExtension } from '@vs/server-core/voting';
import { stateRegisteredVoters } from './counts.js';
import { createStateRegistryExtension, stateAfterMigrations } from './extension.js';
import { STATE_MIGRATION_DIRS } from './migrations.js';

export const stateServiceOptions: Pick<
  RunTierServiceOptions,
  'migrationsDirs' | 'extensions' | 'afterMigrations'
> = {
  migrationsDirs: STATE_MIGRATION_DIRS,
  extensions: [
    (ctx) => [
      createStateRegistryExtension(ctx),
      createElectionFollowExtension(ctx),
      // Phase 5b: after the follow loop, so one runOnce applies record 5, then counts.
      createCountExtension(ctx),
      createCountsExtension(ctx, { registeredVoters: stateRegisteredVoters }),
      createVotingExtension(ctx, { rosterReceiver: true }),
    ],
  ],
  afterMigrations: stateAfterMigrations,
};
