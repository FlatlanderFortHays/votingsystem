// How a county tier runs: the common + county migrations, the passkey/session routes (authn),
// voter registration (applications, registrar portal, the county sync loop) sharing one
// AuthService, and the election follow loop (Phase 3: verifies and applies federal's signed
// lifecycle records and manifest against the federal key pinned in config), and the public
// GET /counts (Phase 4a: its own registered applications per county; DESIGN 11.4, 15).
import type { RunTierServiceOptions } from '@vs/server-core';
import { createAuthService } from '@vs/server-core/auth';
import { createCountsExtension } from '@vs/server-core/counts';
import { createElectionFollowExtension } from '@vs/server-core/lifecycle';
import { countyRegisteredVoters } from './counts.js';
import { createCountyRegistrationExtension } from './extension.js';
import { COUNTY_MIGRATION_DIRS } from './migrations.js';

export const countyServiceOptions: Pick<RunTierServiceOptions, 'migrationsDirs' | 'extensions'> = {
  migrationsDirs: COUNTY_MIGRATION_DIRS,
  extensions: [
    (ctx) => {
      const auth = createAuthService(ctx);
      return [
        auth.extension,
        createCountyRegistrationExtension(ctx, { auth }),
        createElectionFollowExtension(ctx),
        createCountsExtension(ctx, { registeredVoters: countyRegisteredVoters }),
      ];
    },
  ],
};
