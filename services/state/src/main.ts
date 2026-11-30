import { runTierService } from '@vs/server-core';
import { STATE_MIGRATION_DIRS } from './migrations.js';

try {
  await runTierService('state', {
    migrationsDirs: STATE_MIGRATION_DIRS,
    installSignalHandlers: true,
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
