import { runTierService } from '@vs/server-core';
import { COUNTY_MIGRATION_DIRS } from './migrations.js';

try {
  await runTierService('county', {
    migrationsDirs: COUNTY_MIGRATION_DIRS,
    installSignalHandlers: true,
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
