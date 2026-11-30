import { runTierService } from '@vs/server-core';
import { federalServiceOptions } from './service-options.js';

try {
  await runTierService('federal', { ...federalServiceOptions, installSignalHandlers: true });
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
