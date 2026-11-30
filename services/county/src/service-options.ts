// How a county tier runs: the common + county migrations, the passkey/session routes (authn) and
// voter registration (applications, registrar portal, the county sync loop) sharing one AuthService.
import type { RunTierServiceOptions } from '@vs/server-core';
import { createAuthService } from '@vs/server-core/auth';
import { createCountyRegistrationExtension } from './extension.js';
import { COUNTY_MIGRATION_DIRS } from './migrations.js';

export const countyServiceOptions: Pick<RunTierServiceOptions, 'migrationsDirs' | 'extensions'> = {
  migrationsDirs: COUNTY_MIGRATION_DIRS,
  extensions: [
    (ctx) => {
      const auth = createAuthService(ctx);
      return [auth.extension, createCountyRegistrationExtension(ctx, { auth })];
    },
  ],
};
