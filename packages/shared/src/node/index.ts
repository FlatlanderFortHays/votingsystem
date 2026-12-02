// Node-only helpers (file system paths and loaders). Kept out of the browser-safe barrel.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, parseJurisdictionsConfig, type JurisdictionsConfig } from '../config.js';
import {
  StatesFpKeyFileSchema,
  TierKeyFileSchema,
  type StatesFpKeyFile,
  type TierKeyFile,
} from '../keyfile.js';
import { TIER_ID_RE } from '../primitives.js';

export {
  addressBucket,
  CLIENT_IP_HEADER,
  isLoopbackAddress,
  parseClientIp,
  RateLimiter,
} from './rate-limit.js';
export type { RateLimitRule } from './rate-limit.js';

export const REPO_ROOT: string = fileURLToPath(new URL('../../../../', import.meta.url));
export const DEFAULT_CONFIG_PATH: string = join(REPO_ROOT, 'config', 'jurisdictions.json');
// The six-tier fixture every test loads (DESIGN 3). Never used by dev, demo, launcher, CLIs or the
// web build.
export const TEST_CONFIG_PATH: string = join(REPO_ROOT, 'config', 'jurisdictions.test.json');
export const DEFAULT_KEYS_DIR: string = join(REPO_ROOT, 'keys');

function readJson(path: string, what: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new ConfigError(`cannot read ${what} ${path}: ${(error as Error).message}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new ConfigError(`${what} ${path} is not valid JSON: ${(error as Error).message}`);
  }
}

export function loadJurisdictionsConfig(path: string = DEFAULT_CONFIG_PATH): JurisdictionsConfig {
  const json = readJson(path, 'jurisdictions config');
  try {
    return parseJurisdictionsConfig(json);
  } catch (error) {
    throw new ConfigError(`${path}: ${(error as Error).message}`);
  }
}

export function tierKeyPath(keysDir: string, tierId: string): string {
  // The id becomes a file name, so it must never contain path separators or dots.
  if (!TIER_ID_RE.test(tierId)) throw new ConfigError(`invalid tier id "${tierId}"`);
  return join(keysDir, `${tierId}.key`);
}

export function readTierKeyFile(path: string): TierKeyFile {
  const json = readJson(path, 'tier key file');
  const result = TierKeyFileSchema.safeParse(json);
  if (!result.success) {
    // Never echo the file contents: it holds a secret key.
    const fields = [...new Set(result.error.issues.map((i) => i.path.map(String).join('.')))];
    throw new ConfigError(`tier key file ${path} is invalid (fields: ${fields.join(', ')})`);
  }
  return result.data;
}

export const STATES_FP_KEY_FILE = 'states_fp.key'; // '_' keeps it from colliding with a tier id

export function statesFpKeyPath(keysDir: string): string {
  return join(keysDir, STATES_FP_KEY_FILE);
}

/** Same error style as readTierKeyFile: ConfigError naming fields only, never the contents. */
export function readStatesFpKeyFile(path: string): StatesFpKeyFile {
  const json = readJson(path, 'states key file');
  const result = StatesFpKeyFileSchema.safeParse(json);
  if (!result.success) {
    // Never echo the file contents: it holds a secret key.
    const fields = [...new Set(result.error.issues.map((i) => i.path.map(String).join('.')))];
    throw new ConfigError(`states key file ${path} is invalid (fields: ${fields.join(', ')})`);
  }
  return result.data;
}
