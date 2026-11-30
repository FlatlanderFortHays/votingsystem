import { runTierService } from '@vs/server-core';
import { FEDERAL_MIGRATION_DIRS } from './migrations.js';

try {
  await runTierService('federal', {
    migrationsDirs: FEDERAL_MIGRATION_DIRS,
    installSignalHandlers: true,
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
