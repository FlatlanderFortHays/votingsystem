// How a county tier runs: the common + county migrations, the passkey/session routes (authn),
// voter registration (applications, registrar portal, the county sync loop) sharing one
// AuthService, and the election follow loop (Phase 3: verifies and applies federal's signed
// lifecycle records and manifest against the federal key pinned in config), and the public
// GET /counts (Phase 4a: its own registered applications per county; DESIGN 11.4, 15), and voting
// (Phase 4b: the shared ballot routes, the voter's alias and voting passkey, the roster push loop,
// and the alias-link deletion inside the follow loop's CLOSED apply; DESIGN 10). The auth layer
// gets the county's hooks: a code cancelled after too many wrong passphrases is recorded on its
// application (DESIGN 6).
import type { RunTierServiceOptions } from '@vs/server-core';
import { createAuthService } from '@vs/server-core/auth';
import { createCountExtension } from '@vs/server-core/count';
import { createCountsExtension } from '@vs/server-core/counts';
import { createElectionFollowExtension } from '@vs/server-core/lifecycle';
import { createVotingExtension } from '@vs/server-core/voting';
import { countyRegisteredVoters } from './counts.js';
import { countyAuthHooks } from './registration/code-events.js';
import { createCountyRegistrationExtension } from './extension.js';
import { COUNTY_MIGRATION_DIRS } from './migrations.js';
import { createCountyVotingExtension } from './voting/extension.js';

export const countyServiceOptions: Pick<RunTierServiceOptions, 'migrationsDirs' | 'extensions'> = {
  migrationsDirs: COUNTY_MIGRATION_DIRS,
  extensions: [
    (ctx) => {
      const auth = createAuthService(ctx, countyAuthHooks(ctx));
      const voting = createCountyVotingExtension(ctx, { auth });
      return [
        auth.extension,
        createCountyRegistrationExtension(ctx, { auth }),
        createElectionFollowExtension(ctx, { onRecordApplied: voting.onRecordApplied }),
        // Phase 5b: after the follow loop, so one runOnce applies record 5, then counts.
        createCountExtension(ctx),
        createCountsExtension(ctx, { registeredVoters: countyRegisteredVoters }),
        createVotingExtension(ctx, { rosterReceiver: false }),
        voting.extension,
      ];
    },
  ],
};
