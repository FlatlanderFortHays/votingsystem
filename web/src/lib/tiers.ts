// Where the browser sends each tier's requests. Pure: takes the config and the mode as arguments,
// so tests run under plain Node (no Vite, no JSON import).
import { findTier, type JurisdictionsConfig } from '@vs/shared';

/** 'dev': the Vite dev server proxies /api/... to the local tiers. 'production': tier publicUrl. */
export type ApiMode = 'dev' | 'production';

/** The tier has no public URL yet (config `publicUrl: null`), so the public site cannot reach it. */
export class TierNotDeployedError extends Error {
  readonly tierId: string;
  constructor(tierId: string) {
    super(`The tier "${tierId}" is not deployed yet.`);
    this.name = 'TierNotDeployedError';
    this.tierId = tierId;
  }
}

export const NOT_DEPLOYED_MESSAGE =
  'The tier servers are not deployed yet. Run the project locally (`npm run dev` and ' +
  '`npm run dev --workspace web`) to try this page.';

/** Base URL (no trailing slash) for one tier. Throws TierNotDeployedError in production mode. */
export function tierBaseUrl(cfg: JurisdictionsConfig, tierId: string, mode: ApiMode): string {
  const tier = findTier(cfg, tierId);
  if (tier === undefined) throw new Error(`unknown tier "${tierId}"`);
  if (mode === 'dev') {
    return tier.kind === 'federal' ? '/api/federal' : `/api/${tier.kind}/${tier.id}`;
  }
  if (tier.publicUrl === null) throw new TierNotDeployedError(tier.id);
  return tier.publicUrl.replace(/\/+$/, '');
}

/** True when the browser can reach this tier in this mode. */
export function isTierDeployed(cfg: JurisdictionsConfig, tierId: string, mode: ApiMode): boolean {
  try {
    tierBaseUrl(cfg, tierId, mode);
    return true;
  } catch {
    return false;
  }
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
