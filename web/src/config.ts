// The only module that imports the config JSON or reads import.meta.env. Everything else takes the
// config and the API target as arguments, so web/test runs under plain Node.
import rawConfig from '../../config/jurisdictions.json';
import { parseJurisdictionsConfig, type JurisdictionsConfig } from '@vs/shared';
import { parseApiOrigin } from './lib/api-origin.js';
import { resolveApiTarget, type ApiMode, type ApiTarget } from './lib/tiers.js';

export const appConfig: JurisdictionsConfig = parseJurisdictionsConfig(rawConfig);

/** Dev server: Vite proxy paths. Built site: the API origin (or each tier's publicUrl). */
export const apiMode: ApiMode = import.meta.env.DEV ? 'dev' : 'production';

function safeApiOrigin(value: string | undefined): string | null {
  try {
    return parseApiOrigin(value);
  } catch {
    return null; // the build already refused a bad value; never trust one at run time
  }
}

/**
 * Where this page sends its requests. The hosted demo's API origin comes from the build-time
 * variable VITE_VS_API_ORIGIN (hosting spec 5.1); it is ignored on the dev server (the Vite proxy
 * serves the same paths), and on any page origin but the site's own (review F4).
 */
export const apiTarget: ApiTarget = resolveApiTarget({
  dev: apiMode === 'dev',
  apiOrigin: import.meta.env.DEV ? null : safeApiOrigin(import.meta.env.VITE_VS_API_ORIGIN),
  pageOrigin: window.location.origin,
  siteOrigin: appConfig.web.production.origin,
});

/** Null: not deployed (or not here); see apiTarget. */
export const apiOrigin: string | null = apiTarget.apiOrigin;
