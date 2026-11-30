// Tier signing keys (keys/<tierId>.key), the states' shared fingerprint key K_states
// (keys/states_fp.key) and the public keys pinned in config/jurisdictions.json.
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import {
  b64uToBytes,
  bytesToB64u,
  ed25519Keygen,
  ed25519PublicKey,
  randomBytes,
} from '@vs/crypto/ledger';
import {
  ConfigError,
  listTiers,
  parseJurisdictionsConfig,
  type StatesFpKeyFile,
  type TierKeyFile,
  type TierInfo,
} from '@vs/shared';
import {
  readStatesFpKeyFile,
  readTierKeyFile,
  statesFpKeyPath,
  tierKeyPath,
} from '@vs/shared/node';

export interface GenerateKeysResult {
  created: string[]; // tier ids
  existing: string[]; // tier ids
  configUpdated: boolean;
  statesKey: 'created' | 'existing';
}

interface RawEndpoint {
  id: string;
  publicKey: string | null;
}
interface RawConfig {
  federal: RawEndpoint;
  states: (RawEndpoint & { counties: RawEndpoint[] })[];
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function rawEndpoints(raw: RawConfig): RawEndpoint[] {
  return [raw.federal, ...raw.states.flatMap((s) => [s, ...s.counties])];
}

export async function generateMissingKeys(options: {
  configPath: string;
  keysDir: string;
  now?: () => Date;
  log?: (m: string) => void;
}): Promise<GenerateKeysResult> {
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => undefined);

  // Keep the raw object for writing back: the zod output does not preserve key order.
  const text = await readFile(options.configPath, 'utf8');
  let raw: RawConfig;
  try {
    raw = JSON.parse(text) as RawConfig;
  } catch (error) {
    throw new ConfigError(`${options.configPath} is not valid JSON: ${(error as Error).message}`);
  }
  const cfg = parseJurisdictionsConfig(raw);
  const tiers = listTiers(cfg);

  await mkdir(options.keysDir, { recursive: true, mode: 0o700 });

  // Pass 1: validate everything before writing anything.
  const fileKeys = new Map<string, string>();
  const missing: TierInfo[] = [];
  for (const tier of tiers) {
    const path = tierKeyPath(options.keysDir, tier.id);
    if (!(await exists(path))) {
      missing.push(tier);
      continue;
    }
    const file = readTierKeyFile(path);
    if (file.tierId !== tier.id) {
      throw new ConfigError(`${path} belongs to tier "${file.tierId}", not "${tier.id}"`);
    }
    const derived = bytesToB64u(ed25519PublicKey(b64uToBytes(file.secretKey, 32)));
    if (derived !== file.publicKey) {
      throw new ConfigError(`${path}: publicKey does not match its secret key`);
    }
    if (tier.publicKey !== null && tier.publicKey !== file.publicKey) {
      throw new ConfigError(
        `config has a different public key for ${tier.id}; set it to null to accept the local key`,
      );
    }
    fileKeys.set(tier.id, file.publicKey);
  }
  // An existing K_states file must be valid too (readStatesFpKeyFile never echoes its contents).
  const statesPath = statesFpKeyPath(options.keysDir);
  const statesKeyExists = await exists(statesPath);
  if (statesKeyExists) readStatesFpKeyFile(statesPath);

  // Pass 2: create missing key files (never overwrite: flag wx).
  const created: string[] = [];
  for (const tier of missing) {
    const pair = ed25519Keygen();
    const file: TierKeyFile = {
      format: 'vs-tier-key/v1',
      tierId: tier.id,
      algorithm: 'Ed25519',
      secretKey: bytesToB64u(pair.secretKey),
      publicKey: bytesToB64u(pair.publicKey),
      createdAt: now().toISOString(),
    };
    await writeFile(tierKeyPath(options.keysDir, tier.id), JSON.stringify(file, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
    });
    fileKeys.set(tier.id, file.publicKey);
    created.push(tier.id);
    log(`created key for ${tier.id}`);
  }
  if (!statesKeyExists) {
    const file: StatesFpKeyFile = {
      format: 'vs-states-fp-key/v1',
      algorithm: 'HMAC-SHA256',
      secretKey: bytesToB64u(randomBytes(32)),
      createdAt: now().toISOString(),
    };
    await writeFile(statesPath, JSON.stringify(file, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    log('created the states fingerprint key');
  }

  // Pass 3: fill null public keys in the config.
  let changed = false;
  for (const endpoint of rawEndpoints(raw)) {
    if (endpoint.publicKey === null) {
      const key = fileKeys.get(endpoint.id);
      if (key !== undefined) {
        endpoint.publicKey = key;
        changed = true;
      }
    }
  }
  if (changed) {
    await writeFile(options.configPath, JSON.stringify(raw, null, 2) + '\n', 'utf8');
    log(`updated public keys in ${options.configPath}`);
  }

  const existing = tiers.map((t) => t.id).filter((id) => !created.includes(id));
  return {
    created,
    existing,
    configUpdated: changed,
    statesKey: statesKeyExists ? 'existing' : 'created',
  };
}
