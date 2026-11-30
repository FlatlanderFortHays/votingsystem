// How a state tier runs: the common + state migrations, the DMV seed (owner role, right after the
// migrations) and the registry extension (DMV check, registry, events, the federal sync loop). The
// extension refuses to start without K_states.
import type { RunTierServiceOptions } from '@vs/server-core';
import { createStateRegistryExtension, stateAfterMigrations } from './extension.js';
import { STATE_MIGRATION_DIRS } from './migrations.js';

export const stateServiceOptions: Pick<
  RunTierServiceOptions,
  'migrationsDirs' | 'extensions' | 'afterMigrations'
> = {
  migrationsDirs: STATE_MIGRATION_DIRS,
  extensions: [(ctx) => createStateRegistryExtension(ctx)],
  afterMigrations: stateAfterMigrations,
};
