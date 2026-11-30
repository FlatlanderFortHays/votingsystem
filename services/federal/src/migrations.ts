import { fileURLToPath } from 'node:url';
import { COMMON_MIGRATIONS_DIR } from '@vs/server-core';

// Federal-specific migrations use numbers 0300-0399; the common set (0001-0099) runs first.
export const FEDERAL_MIGRATIONS_DIR: string = fileURLToPath(
  new URL('../migrations/', import.meta.url),
);
export const FEDERAL_MIGRATION_DIRS: readonly string[] = [
  COMMON_MIGRATIONS_DIR,
  FEDERAL_MIGRATIONS_DIR,
];
