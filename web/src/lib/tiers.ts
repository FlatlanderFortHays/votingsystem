// Where the browser sends each tier's and the simulator's requests. Pure: takes the config and
// the API target as arguments, so tests run under plain Node (no Vite, no JSON import).
import { findTier, type JurisdictionsConfig } from '@vs/shared';

/** 'dev': the Vite dev server proxies /api/... and /sim locally. 'production': the built site. */
export type ApiMode = 'dev' | 'production';

/**
 * Where requests go. `apiOrigin` (the build-time VITE_VS_API_ORIGIN, hosting spec 5.1) is used
 * only in production: the hosted demo's front proxy serves the same paths as the Vite dev proxy.
 */
export interface ApiTarget {
  mode: ApiMode;
  apiOrigin: string | null;
  /**
   * Set when a production build that has an API origin is opened at another origin than the
   * site's own (e.g. a Cloudflare Pages per-deployment URL): the API answers only the site's
   * origin, so this copy makes no API call and links to the site instead (review F4).
   */
  siteUrl?: string;
}

/**
 * The API target of this page. `apiOrigin` is the build's (VITE_VS_API_ORIGIN, already parsed).
 * The tiers, the simulator and the front proxy grant CORS (and passkeys) only to `siteOrigin`, so
 * from any other page origin every call would fail as "could not be reached": such a page gets no
 * API origin and `siteUrl` instead.
 */
export function resolveApiTarget(o: {
  dev: boolean;
  apiOrigin: string | null;
  pageOrigin: string;
  siteOrigin: string;
}): ApiTarget {
  if (o.dev) return { mode: 'dev', apiOrigin: null };
  if (o.apiOrigin !== null && o.pageOrigin !== o.siteOrigin) {
    return { mode: 'production', apiOrigin: null, siteUrl: `${o.siteOrigin}/` };
  }
  return { mode: 'production', apiOrigin: o.apiOrigin };
}

/** The tier cannot be reached from this build (no API origin and no publicUrl). */
export class TierNotDeployedError extends Error {
  readonly tierId: string;
  constructor(tierId: string) {
    super(`The tier "${tierId}" is not deployed yet.`);
    this.name = 'TierNotDeployedError';
    this.tierId = tierId;
  }
}

/** Shown instead of NOT_DEPLOYED_MESSAGE on a copy of the site served from another address. */
export const WRONG_SITE_MESSAGE =
  "This copy of the website is served from another address, and the demo's servers answer only " +
  'the main site. Open the main site to use the demo:';

export const NOT_DEPLOYED_MESSAGE =
  'This build of the website has no API origin, so it cannot reach the tier servers. Run ' +
  'everything locally with `npm run demo` (tier servers, simulator and website) to try this page.';

/**
 * Base URL (no trailing slash) for one tier:
 * dev: '/api/federal' | '/api/state/<id>' | '/api/county/<id>' (the Vite proxy);
 * production with an API origin: the same path under that origin (publicUrl ignored);
 * production without one: the tier's publicUrl, else TierNotDeployedError.
 */
export function tierBaseUrl(cfg: JurisdictionsConfig, tierId: string, target: ApiTarget): string {
  const tier = findTier(cfg, tierId);
  if (tier === undefined) throw new Error(`unknown tier "${tierId}"`);
  const path = tier.kind === 'federal' ? '/api/federal' : `/api/${tier.kind}/${tier.id}`;
  if (target.mode === 'dev') return path;
  if (target.apiOrigin !== null) return `${target.apiOrigin}${path}`;
  if (tier.publicUrl === null) throw new TierNotDeployedError(tier.id);
  return tier.publicUrl.replace(/\/+$/, '');
}

/** True when the browser can reach this tier from this build. */
export function isTierDeployed(
  cfg: JurisdictionsConfig,
  tierId: string,
  target: ApiTarget,
): boolean {
  try {
    tierBaseUrl(cfg, tierId, target);
    return true;
  } catch {
    return false;
  }
}

/**
 * The origin prefix for the simulator's SIM_PATHS ('/sim/...'): '' (same origin, the Vite proxy)
 * in dev, the API origin in production, null when this build has none (no /sim request at all).
 */
export function simOrigin(target: ApiTarget): string | null {
  if (target.mode === 'dev') return '';
  return target.apiOrigin;
}

/** '/sim' | `${apiOrigin}/sim` | null (hosting spec 5.2). */
export function simBaseUrl(target: ApiTarget): string | null {
  const origin = simOrigin(target);
  return origin === null ? null : `${origin}/sim`;
}

export interface CountyChoice {
  id: string;
  name: string;
  stateId: string;
  stateName: string;
}

/** Every county, in config order, with its state. */
export function countyChoices(cfg: JurisdictionsConfig): CountyChoice[] {
  return cfg.states.flatMap((s) =>
    s.counties.map((c) => ({ id: c.id, name: c.name, stateId: s.id, stateName: s.name })),
  );
}

export function countyName(cfg: JurisdictionsConfig, countyId: string): string {
  return countyChoices(cfg).find((c) => c.id === countyId)?.name ?? countyId;
}

/** The name of the state a county belongs to ('the state' when the county is unknown). */
export function stateNameOfCounty(cfg: JurisdictionsConfig, countyId: string): string {
  return countyChoices(cfg).find((c) => c.id === countyId)?.stateName ?? 'the state';
}
