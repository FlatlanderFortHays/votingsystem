// node --import tsx services/launcher/src/main.ts [--config <path>] [--keys-dir <path>]
//   [--env-file <path> | --no-env-file] [--only <id,id,...>] [--stop-on-stdin-end]
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs, parseEnv } from 'node:util';
import {
  DEFAULT_CONFIG_PATH,
  DEFAULT_KEYS_DIR,
  loadJurisdictionsConfig,
  REPO_ROOT,
} from '@vs/shared/node';
import { planInstances, startLauncher } from './launcher.js';

function readEnvFile(path: string): Record<string, string> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      console.warn(`[launcher] warning: env file ${path} not found; using the environment only`);
      return {};
    }
    throw error;
  }
  const parsed = parseEnv(text);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) if (typeof v === 'string') out[k] = v;
  return out;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      config: { type: 'string', default: DEFAULT_CONFIG_PATH },
      'keys-dir': { type: 'string', default: DEFAULT_KEYS_DIR },
      'env-file': { type: 'string' },
      'no-env-file': { type: 'boolean', default: false },
      only: { type: 'string' },
      'stop-on-stdin-end': { type: 'boolean', default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values['no-env-file'] && values['env-file'] !== undefined) {
    throw new Error('--env-file and --no-env-file cannot be combined');
  }
  const configPath = resolve(values.config);
  const keysDir = resolve(values['keys-dir']);
  const cfg = loadJurisdictionsConfig(configPath);

  const fileEnv = values['no-env-file']
    ? {}
    : readEnvFile(resolve(values['env-file'] ?? join(REPO_ROOT, '.env')));
  // Real environment variables win over the file (never mutate process.env).
  const merged: Record<string, string | undefined> = { ...fileEnv, ...process.env };

  const only =
    values.only === undefined
      ? undefined
      : values.only
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
  const { instances, missing } = planInstances(cfg, merged, { configPath, keysDir, only });
  if (missing.length > 0) {
    console.error('[launcher] missing required environment variables:');
    for (const name of missing) console.error(`  ${name}`);
    return 1;
  }
  if (instances.length === 0) {
    console.error('[launcher] no instances to start');
    return 1;
  }

  const handle = startLauncher(instances);
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('[launcher] stopping...');
    void handle.stop().then(() => process.exit(0));
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) process.on(sig, shutdown);
  if (values['stop-on-stdin-end']) {
    process.stdin.on('end', shutdown);
    process.stdin.on('close', shutdown);
    process.stdin.resume();
  }
  // A child exiting on its own stops the others; `done` then resolves with 1.
  const code = await handle.done;
  return shuttingDown ? 0 : code;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(`[launcher] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
