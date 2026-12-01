// How a state tier runs: the common + state migrations, the DMV seed (owner role, right after the
// migrations), the registry extension (DMV check, registry, events, the federal sync loop) and the
// election follow loop (Phase 3: verifies and applies federal's signed lifecycle records and
// manifest against the federal key pinned in config). The registry extension refuses to start
// without K_states. No auth routes are mounted at a state.
import type { RunTierServiceOptions } from '@vs/server-core';
import { createElectionFollowExtension } from '@vs/server-core/lifecycle';
import { createStateRegistryExtension, stateAfterMigrations } from './extension.js';
import { STATE_MIGRATION_DIRS } from './migrations.js';

export const stateServiceOptions: Pick<
  RunTierServiceOptions,
  'migrationsDirs' | 'extensions' | 'afterMigrations'
> = {
  migrationsDirs: STATE_MIGRATION_DIRS,
  extensions: [(ctx) => [createStateRegistryExtension(ctx), createElectionFollowExtension(ctx)]],
  afterMigrations: stateAfterMigrations,
};
