// Tier keys for the demo (Phase 4a spec 8.2 step 3): create any missing tier key (and K_states)
// exactly like `npm run keys:generate`, then check that every tier's key file matches the public
// key pinned in the config. Key files are never read for anything but that comparison here, and
// never printed.
import { generateMissingKeys } from '@vs/keys';
import { ConfigError, listTiers, type JurisdictionsConfig } from '@vs/shared';
import { loadJurisdictionsConfig, readTierKeyFile, tierKeyPath } from '@vs/shared/node';

export class DemoKeysError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DemoKeysError';
  }
}

/** Tier ids whose key file's public key differs from the config's (or is missing / unreadable). */
export function mismatchedTierKeys(cfg: JurisdictionsConfig, keysDir: string): string[] {
  const bad: string[] = [];
  for (const tier of listTiers(cfg)) {
    try {
      const file = readTierKeyFile(tierKeyPath(keysDir, tier.id));
      if (file.tierId !== tier.id || file.publicKey !== tier.publicKey) bad.push(tier.id);
    } catch {
      bad.push(tier.id);
    }
  }
  return bad;
}

/** Creates missing keys, reloads the config (keys:generate may fill null public keys), checks. */
export async function prepareKeys(
  configPath: string,
  keysDir: string,
  out: (line: string) => void,
): Promise<JurisdictionsConfig> {
  try {
    const result = await generateMissingKeys({ configPath, keysDir });
    if (result.created.length > 0) out(`[demo] created ${result.created.length} missing tier keys`);
  } catch (error) {
    if (error instanceof ConfigError) {
      throw new DemoKeysError(`your keys/ was not made for this config: ${error.message}`);
    }
    throw error;
  }
  const cfg = loadJurisdictionsConfig(configPath);
  const bad = mismatchedTierKeys(cfg, keysDir);
  if (bad.length > 0) {
    throw new DemoKeysError(
      `your keys/ was not made for this config (tier ${bad.join(', ')}): its public key differs from the config's`,
    );
  }
  return cfg;
}
