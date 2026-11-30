import { fileURLToPath } from 'node:url';
import { COMMON_MIGRATIONS_DIR } from '@vs/server-core';

// State-specific migrations use numbers 0200-0299; the common set (0001-0099) runs first.
export const STATE_MIGRATIONS_DIR: string = fileURLToPath(
  new URL('../migrations/', import.meta.url),
);
export const STATE_MIGRATION_DIRS: readonly string[] = [
  COMMON_MIGRATIONS_DIR,
  STATE_MIGRATIONS_DIR,
];
