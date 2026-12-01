import type { JurisdictionsConfig } from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';

export const cfg: JurisdictionsConfig = loadJurisdictionsConfig(TEST_CONFIG_PATH);

/** The repo config with a public URL for every tier except `undeployed`. */
export function deployedConfig(undeployed: readonly string[] = []): JurisdictionsConfig {
  const c = structuredClone(cfg);
  const url = (id: string) => (undeployed.includes(id) ? null : `https://${id}.tiers.example/`);
  c.federal.publicUrl = url(c.federal.id);
  for (const s of c.states) {
    s.publicUrl = url(s.id);
    for (const county of s.counties) county.publicUrl = url(county.id);
  }
  return c;
}

export function firstCounty(): string {
  const id = cfg.states[0]?.counties[0]?.id;
  if (id === undefined) throw new Error('config has no county');
  return id;
}
