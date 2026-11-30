// `npm run keys:generate -- [--config <path>] [--keys-dir <path>]`
// Creates any missing tier key and the states' fingerprint key (keys/states_fp.key), and pins each
// tier's public key in the config. Never prints a secret key.
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_CONFIG_PATH, DEFAULT_KEYS_DIR } from '@vs/shared/node';
import { generateMissingKeys } from './keys.js';

try {
  const { values } = parseArgs({
    options: {
      config: { type: 'string', default: DEFAULT_CONFIG_PATH },
      'keys-dir': { type: 'string', default: DEFAULT_KEYS_DIR },
    },
    strict: true,
    allowPositionals: false,
  });
  const configPath = resolve(values.config);
  const keysDir = resolve(values['keys-dir']);
  const result = await generateMissingKeys({ configPath, keysDir });
  console.log(`keys directory: ${keysDir}`);
  console.log(`created:  ${result.created.length > 0 ? result.created.join(', ') : '(none)'}`);
  console.log(`existing: ${result.existing.length > 0 ? result.existing.join(', ') : '(none)'}`);
  console.log(`states fingerprint key: ${result.statesKey}`);
  console.log(
    result.configUpdated
      ? `config updated with public keys: ${configPath}`
      : `config unchanged: ${configPath}`,
  );
} catch (error) {
  console.error(`keys:generate: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
