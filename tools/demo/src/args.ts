// `npm run demo -- [flags]` (DESIGN 17; Phase 4a spec 4.13). Pure parsing: flags, then the
// DEMO_PG_PORT and SIM_PORT environment values (a flag wins). Nothing here touches the disk.
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { SIM_DEFAULT_PORT } from '@vs/shared';

export const DEFAULT_PG_PORT = 8690;
export const WEB_DEV_PORT = 5173;

export const DEMO_USAGE = [
  'usage: npm run demo -- [--no-web] [--no-sim] [--pg-port <n>] [--config <path>] [--stop-on-stdin-end]',
  '       npm run demo -- --reset [--yes]',
  '  (no flags)            start the local PostgreSQL, all tiers, the simulator and the website',
  '  --reset               show what --reset --yes would delete, and exit',
  '  --reset --yes         delete demo-data/, sim-data/ and trustees/sim-*, and exit',
  '  --no-web              do not start the Vite dev server',
  '  --no-sim              do not start the simulator',
  `  --pg-port <n>         PostgreSQL port (default DEMO_PG_PORT or ${DEFAULT_PG_PORT})`,
  '  --config <path>       jurisdictions config (default config/jurisdictions.json)',
  '  --stop-on-stdin-end   shut down cleanly when stdin closes (scripted runs)',
].join('\n');

export class DemoUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DemoUsageError';
  }
}

export type DemoArgs =
  | { mode: 'reset'; confirmed: boolean }
  | {
      mode: 'run';
      web: boolean;
      sim: boolean;
      pgPort: number;
      simPort: number;
      configPath: string;
      stopOnStdinEnd: boolean;
    };

function port(value: string, name: string): number {
  if (!/^\d{1,5}$/.test(value)) {
    throw new DemoUsageError(`${name} must be a port number, not "${value}"`);
  }
  const n = Number(value);
  if (n < 1 || n > 65_535) throw new DemoUsageError(`${name} must be between 1 and 65535`);
  return n;
}

export function parseDemoArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  defaults: { configPath: string },
): DemoArgs {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        reset: { type: 'boolean', default: false },
        yes: { type: 'boolean', default: false },
        'no-web': { type: 'boolean', default: false },
        'no-sim': { type: 'boolean', default: false },
        'pg-port': { type: 'string' },
        config: { type: 'string' },
        'stop-on-stdin-end': { type: 'boolean', default: false },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    throw new DemoUsageError((error as Error).message);
  }
  if (values.reset) {
    const others = ['no-web', 'no-sim', 'pg-port', 'config', 'stop-on-stdin-end'] as const;
    const extra = others.filter((k) => values[k] !== undefined && values[k] !== false);
    if (extra.length > 0) {
      throw new DemoUsageError(`--reset takes only --yes (not --${extra.join(', --')})`);
    }
    return { mode: 'reset', confirmed: values.yes };
  }
  if (values.yes) throw new DemoUsageError('--yes only confirms --reset');

  const pgFromEnv = env.DEMO_PG_PORT;
  const pgPort =
    values['pg-port'] !== undefined
      ? port(values['pg-port'], '--pg-port')
      : pgFromEnv !== undefined && pgFromEnv !== ''
        ? port(pgFromEnv, 'DEMO_PG_PORT')
        : DEFAULT_PG_PORT;
  const simFromEnv = env.SIM_PORT;
  const simPort =
    simFromEnv !== undefined && simFromEnv !== '' ? port(simFromEnv, 'SIM_PORT') : SIM_DEFAULT_PORT;
  return {
    mode: 'run',
    web: !values['no-web'],
    sim: !values['no-sim'],
    pgPort,
    simPort,
    configPath: resolve(values.config ?? defaults.configPath),
    stopOnStdinEnd: values['stop-on-stdin-end'],
  };
}
