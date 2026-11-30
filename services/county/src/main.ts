import { runTierService } from '@vs/server-core';
import { countyServiceOptions } from './service-options.js';

try {
  await runTierService('county', { ...countyServiceOptions, installSignalHandlers: true });
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
