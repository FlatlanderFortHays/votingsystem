// How the federal tier runs: the common + federal migrations, the cross-state fingerprint routes,
// the passkey/session routes for election admins (authn; the database holds admins only) and the
// election lifecycle (Phase 3: public election reads, admin actions, the key ceremony and the
// federal-signed manifest), sharing one AuthService, and the public GET /counts (Phase 4a;
// registeredVoters is null: federal holds fingerprints without counties; DESIGN 11.4, 15), and
// voting (Phase 4b: the shared ballot routes and POST /roster from every county; DESIGN 10), and the
// count (Phase 5b: start-count, shares, certify, federal's own results; DESIGN 12).
// Federal never loads K_states, holds no PII and follows no one: it signs the lifecycle records
// every other tier verifies.
import type { RunTierServiceOptions } from '@vs/server-core';
import { createAuthService } from '@vs/server-core/auth';
import { createCountExtension } from '@vs/server-core/count';
import { createCountsExtension } from '@vs/server-core/counts';
import { createVotingExtension } from '@vs/server-core/voting';
import { createFederalElectionExtension, createFederalFingerprintExtension } from './extension.js';
import { FEDERAL_MIGRATION_DIRS } from './migrations.js';

export const federalServiceOptions: Pick<RunTierServiceOptions, 'migrationsDirs' | 'extensions'> = {
  migrationsDirs: FEDERAL_MIGRATION_DIRS,
  extensions: [
    (ctx) => {
      const auth = createAuthService(ctx);
      // Phase 5b: federal's count (its own results loop, GET /totals and /results); the election
      // routes use the same extension for start-count, the share upload and certify.
      const count = createCountExtension(ctx);
      return [
        createFederalFingerprintExtension(ctx),
        auth.extension,
        createFederalElectionExtension(ctx, { auth, count }),
        createCountsExtension(ctx, { registeredVoters: null }),
        createVotingExtension(ctx, { rosterReceiver: true }),
        count,
      ];
    },
  ],
};
