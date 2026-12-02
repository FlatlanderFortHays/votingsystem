// Tier keys for the demo (Phase 4a spec 8.2 step 3): create any missing tier key (and K_states)
// exactly like `npm run keys:generate`, then check that every tier's key file matches the public
// key pinned in the config. Key files are never read for anything but that comparison here, and
// never printed. Hosted mode (hosting spec 2.2 step 4) never creates or changes a key: every key
// must already be there (copied from the machine whose public keys the config pins).
import { statSync } from 'node:fs';
import { generateMissingKeys } from '@vs/keys';
import { ConfigError, listTiers, type JurisdictionsConfig } from '@vs/shared';
import {
  loadJurisdictionsConfig,
  readStatesFpKeyFile,
  readTierKeyFile,
  statesFpKeyPath,
  tierKeyPath,
} from '@vs/shared/node';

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

/** Whether keys/states_fp.key exists and is a valid K_states file (read only to validate). */
export function statesFpKeyValid(keysDir: string): boolean {
  try {
    readStatesFpKeyFile(statesFpKeyPath(keysDir));
    return true;
  } catch {
    return false;
  }
}

/** The key files the demo uses: every tier's, then states_fp.key. */
export function keyFilePaths(cfg: JurisdictionsConfig, keysDir: string): string[] {
  return [...listTiers(cfg).map((t) => tierKeyPath(keysDir, t.id)), statesFpKeyPath(keysDir)];
}

/**
 * Key files whose mode gives the group or others any access (mode & 0o077), POSIX only (Windows
 * reports synthetic modes): hosted mode warns about each, without failing. A file that cannot be
 * stat'ed is skipped (the key check reports it).
 */
export function looseKeyFiles(
  paths: readonly string[],
  platform: NodeJS.Platform = process.platform,
  modeOf: (path: string) => number = (p) => statSync(p).mode,
): string[] {
  if (platform === 'win32') return [];
  const loose: string[] = [];
  for (const p of paths) {
    let mode: number;
    try {
      mode = modeOf(p);
    } catch {
      continue;
    }
    if ((mode & 0o077) !== 0) loose.push(p);
  }
  return loose;
}

export const HOSTED_KEYS_HINT =
  'hosted mode never creates keys: copy keys/ from the machine whose public keys are pinned in config/jurisdictions.json';

/**
 * Hosted mode: checks, never creates. Every tier key must exist and match the config and
 * keys/states_fp.key must be valid, else a DemoKeysError naming the problem tier ids (or
 * states_fp).
 */
export function verifyHostedKeys(cfg: JurisdictionsConfig, keysDir: string): void {
  const problems = mismatchedTierKeys(cfg, keysDir);
  if (!statesFpKeyValid(keysDir)) problems.push('states_fp');
  if (problems.length > 0) {
    throw new DemoKeysError(`${HOSTED_KEYS_HINT} (problem: ${problems.join(', ')})`);
  }
}

/**
 * Dev (create, the default): creates missing keys, reloads the config (keys:generate may fill null
 * public keys), checks. Hosted (`create: false`): verifyHostedKeys only, nothing written.
 */
export async function prepareKeys(
  configPath: string,
  keysDir: string,
  out: (line: string) => void,
  options: { create?: boolean } = {},
): Promise<JurisdictionsConfig> {
  if (options.create === false) {
    let cfg: JurisdictionsConfig;
    try {
      cfg = loadJurisdictionsConfig(configPath);
    } catch (error) {
      if (error instanceof ConfigError) throw new DemoKeysError(error.message);
      throw error;
    }
    verifyHostedKeys(cfg, keysDir);
    return cfg;
  }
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
