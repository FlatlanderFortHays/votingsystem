import type { BallotStyleSpec } from './ballot.js';
import { ConfigError, type JurisdictionsConfig } from './config.js';
import type { TierKind } from './primitives.js';

export interface TierInfo {
  id: string;
  kind: TierKind;
  name: string;
  database: string;
  devPort: number;
  publicUrl: string | null;
  publicKey: string | null; // base64url, or null before keys:generate
  stateId: string | null; // county: its state; state: itself; federal: null
  scope: readonly string[]; // county ids whose ballots this tier holds (DESIGN 3)
}

// Order: federal, then each state in config order followed by its counties in config order.
export function listTiers(cfg: JurisdictionsConfig): TierInfo[] {
  const endpoint = (e: JurisdictionsConfig['federal']) => ({
    id: e.id,
    name: e.name,
    database: e.database,
    devPort: e.devPort,
    publicUrl: e.publicUrl,
    publicKey: e.publicKey,
  });
  const tiers: TierInfo[] = [
    { ...endpoint(cfg.federal), kind: 'federal', stateId: null, scope: listCountyIds(cfg) },
  ];
  for (const state of cfg.states) {
    tiers.push({
      ...endpoint(state),
      kind: 'state',
      stateId: state.id,
      scope: state.counties.map((c) => c.id),
    });
    for (const county of state.counties) {
      tiers.push({ ...endpoint(county), kind: 'county', stateId: state.id, scope: [county.id] });
    }
  }
  return tiers;
}

export function findTier(cfg: JurisdictionsConfig, tierId: string): TierInfo | undefined {
  return listTiers(cfg).find((t) => t.id === tierId);
}

export function getTier(cfg: JurisdictionsConfig, tierId: string): TierInfo {
  const tier = findTier(cfg, tierId);
  if (!tier) throw new ConfigError(`unknown tier "${tierId}"`);
  return tier;
}

export function listCountyIds(cfg: JurisdictionsConfig): string[] {
  return cfg.states.flatMap((s) => s.counties.map((c) => c.id));
}

export function stateOfCounty(cfg: JurisdictionsConfig, countyId: string): string {
  for (const state of cfg.states) {
    if (state.counties.some((c) => c.id === countyId)) return state.id;
  }
  throw new ConfigError(`unknown county "${countyId}"`);
}

// The two other tiers that hold `countyId`:
//   county tier: [stateId, federalId]; state tier: [countyId, federalId]; federal: [countyId, stateId].
export function peersForCounty(
  cfg: JurisdictionsConfig,
  tierId: string,
  countyId: string,
): [string, string] {
  const tier = getTier(cfg, tierId);
  if (!tier.scope.includes(countyId)) {
    throw new ConfigError(`county "${countyId}" is not in the scope of tier "${tierId}"`);
  }
  const stateId = stateOfCounty(cfg, countyId);
  const federalId = cfg.federal.id;
  switch (tier.kind) {
    case 'county':
      return [stateId, federalId];
    case 'state':
      return [countyId, federalId];
    case 'federal':
      return [countyId, stateId];
  }
}

export function envSuffix(tierId: string): string {
  return tierId.toUpperCase().replace(/-/g, '_');
}

export function webSettings(
  cfg: JurisdictionsConfig,
  mode: 'dev' | 'production',
): { origin: string; rpId: string } {
  const w = cfg.web[mode];
  return { origin: w.origin, rpId: w.rpId };
}

// Demo ballot style: styleId = countyId; contests in level order federal, state, county.
export function demoBallotStyleSpec(cfg: JurisdictionsConfig, countyId: string): BallotStyleSpec {
  const stateId = stateOfCounty(cfg, countyId);
  const contests = [cfg.federal.id, stateId, countyId].flatMap((jurisdiction) =>
    cfg.demoElection.contests
      .filter((c) => c.jurisdiction === jurisdiction)
      .map((c) => ({
        contestId: c.contestId,
        selections: c.selections,
        options: c.options.map((o) => o.optionId),
      })),
  );
  return { styleId: countyId, countyId, contests };
}
