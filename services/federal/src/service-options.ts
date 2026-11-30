// How the federal tier runs: the common + federal migrations and the cross-state fingerprint
// routes. Federal never loads K_states and holds no PII.
import type { RunTierServiceOptions } from '@vs/server-core';
import { createFederalFingerprintExtension } from './extension.js';
import { FEDERAL_MIGRATION_DIRS } from './migrations.js';

export const federalServiceOptions: Pick<RunTierServiceOptions, 'migrationsDirs' | 'extensions'> = {
  migrationsDirs: FEDERAL_MIGRATION_DIRS,
  extensions: [(ctx) => createFederalFingerprintExtension(ctx)],
};
