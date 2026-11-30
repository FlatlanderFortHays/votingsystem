import { runTierService } from '@vs/server-core';
import { stateServiceOptions } from './service-options.js';

try {
  await runTierService('state', { ...stateServiceOptions, installSignalHandlers: true });
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
