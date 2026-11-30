// Environment contract between `npm test` (run.ts) and the test files it starts.
import { envSuffix } from '@vs/shared';

export type TestDbKind = 'county' | 'state' | 'federal';

export interface TestDbUrls {
  database: string;
  app: string;
  owner: string;
}

function requireVar(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set (run the tests through npm test)`);
  }
  return value;
}

function databaseOf(url: string): string {
  return decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
}

export function underHarness(): boolean {
  return process.env.VS_TEST === '1';
}

export function testDb(kind: TestDbKind): TestDbUrls {
  const suffix = kind.toUpperCase();
  const app = requireVar(`TEST_DATABASE_URL_${suffix}`);
  const owner = requireVar(`TEST_MIGRATION_DATABASE_URL_${suffix}`);
  return { database: databaseOf(app), app, owner };
}

export function demoDb(tierId: string): TestDbUrls {
  const suffix = envSuffix(tierId);
  const app = requireVar(`TEST_DEMO_DATABASE_URL_${suffix}`);
  const owner = requireVar(`TEST_DEMO_MIGRATION_DATABASE_URL_${suffix}`);
  return { database: databaseOf(app), app, owner };
}

export function superuserUrl(): string {
  return requireVar('TEST_PG_SUPERUSER_URL');
}

export function superuserUrlFor(database: string): string {
  const url = new URL(superuserUrl());
  url.pathname = `/${encodeURIComponent(database)}`;
  return url.toString();
}
