import { fileURLToPath } from 'node:url';
import { COMMON_MIGRATIONS_DIR } from '@vs/server-core';

// County-specific migrations use numbers 0100-0199; the common set (0001-0099) runs first.
export const COUNTY_MIGRATIONS_DIR: string = fileURLToPath(
  new URL('../migrations/', import.meta.url),
);
export const COUNTY_MIGRATION_DIRS: readonly string[] = [
  COMMON_MIGRATIONS_DIR,
  COUNTY_MIGRATIONS_DIR,
];
