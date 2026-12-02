// `npm run demo -- [flags]` (DESIGN 17; Phase 4a spec 4.13) and `npm run host` (= `npm run demo --
// --hosted`, hosting spec 2.1). Pure parsing: flags, then the DEMO_PG_PORT, SIM_PORT and
// HOST_PROXY_PORT environment values (a flag wins). Nothing here touches the disk.
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { HOST_PROXY_DEFAULT_PORT, SIM_DEFAULT_PORT } from '@vs/shared';

export const DEFAULT_PG_PORT = 8690;
export const WEB_DEV_PORT = 5173;
export const MAX_VISITOR_RATE_MULTIPLIER = 100;

export const DEMO_USAGE = [
  'usage: npm run demo -- [--no-web] [--no-sim] [--pg-port <n>] [--config <path>] [--stop-on-stdin-end]',
  '       npm run demo -- --reset [--yes]',
  '       npm run host -- [--proxy-port <n>] [--visitor-rate-multiplier <n>] [--pg-port <n>] [--config <path>] [--stop-on-stdin-end]',
  '       npm run host -- --reset [--yes]',
  '  (no flags)            start the local PostgreSQL, all tiers, the simulator and the website',
  '  --reset               show what --reset --yes would delete, and exit',
  '  --reset --yes         delete demo-data/, sim-data/ and trustees/sim-* (hosted: host-data/), and exit',
  '  --no-web              do not start the Vite dev server (not with --hosted)',
  '  --no-sim              do not start the simulator (not with --hosted)',
  `  --pg-port <n>         PostgreSQL port (default DEMO_PG_PORT or ${DEFAULT_PG_PORT})`,
  '  --config <path>       jurisdictions config (default config/jurisdictions.json)',
  '  --stop-on-stdin-end   shut down cleanly when stdin closes (scripted runs; never under systemd)',
  '  --hosted              hosted mode (npm run host): production web mode, data in host-data/,',
  '                        the simulator in public mode and the front proxy for one tunnel hostname',
  `  --proxy-port <n>      hosted only: front proxy port (default HOST_PROXY_PORT or ${HOST_PROXY_DEFAULT_PORT})`,
  `  --visitor-rate-multiplier <n>  hosted only: visitors' rate-limit factor, 1-${MAX_VISITOR_RATE_MULTIPLIER} (default 1)`,
].join('\n');

export class DemoUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DemoUsageError';
  }
}

export type DemoArgs =
  | { mode: 'reset'; confirmed: boolean; hosted: boolean }
  | {
      mode: 'run';
      hosted: boolean;
      web: boolean; // always false when hosted
      sim: boolean; // always true when hosted
      pgPort: number;
      simPort: number;
      proxyPort: number; // HOST_PROXY_DEFAULT_PORT when not hosted (unused)
      visitorRateMultiplier: number; // 1 when not hosted (unused)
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

function multiplier(value: string): number {
  if (!/^\d{1,3}$/.test(value)) {
    throw new DemoUsageError(`--visitor-rate-multiplier must be a whole number, not "${value}"`);
  }
  const n = Number(value);
  if (n < 1 || n > MAX_VISITOR_RATE_MULTIPLIER) {
    throw new DemoUsageError(
      `--visitor-rate-multiplier must be between 1 and ${MAX_VISITOR_RATE_MULTIPLIER}`,
    );
  }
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
        hosted: { type: 'boolean', default: false },
        'no-web': { type: 'boolean', default: false },
        'no-sim': { type: 'boolean', default: false },
        'pg-port': { type: 'string' },
        'proxy-port': { type: 'string' },
        'visitor-rate-multiplier': { type: 'string' },
        config: { type: 'string' },
        'stop-on-stdin-end': { type: 'boolean', default: false },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    throw new DemoUsageError((error as Error).message);
  }
  const hosted = values.hosted;
  if (values.reset) {
    const others = [
      'no-web',
      'no-sim',
      'pg-port',
      'proxy-port',
      'visitor-rate-multiplier',
      'config',
      'stop-on-stdin-end',
    ] as const;
    const extra = others.filter((k) => values[k] !== undefined && values[k] !== false);
    if (extra.length > 0) {
      throw new DemoUsageError(
        `--reset takes only --yes and --hosted (not --${extra.join(', --')})`,
      );
    }
    return { mode: 'reset', confirmed: values.yes, hosted };
  }
  if (values.yes) throw new DemoUsageError('--yes only confirms --reset');
  if (hosted) {
    const devOnly = (['no-web', 'no-sim'] as const).filter((k) => values[k]);
    if (devOnly.length > 0) {
      throw new DemoUsageError(
        `--hosted always runs the simulator and never the web dev server (not --${devOnly.join(', --')})`,
      );
    }
  } else {
    const hostedOnly = (['proxy-port', 'visitor-rate-multiplier'] as const).filter(
      (k) => values[k] !== undefined,
    );
    if (hostedOnly.length > 0) {
      throw new DemoUsageError(`--${hostedOnly.join(', --')} only work with --hosted`);
    }
  }

  const fromEnv = (name: string): number | null => {
    const v = env[name];
    return v !== undefined && v !== '' ? port(v, name) : null;
  };
  const pgPort =
    values['pg-port'] !== undefined
      ? port(values['pg-port'], '--pg-port')
      : (fromEnv('DEMO_PG_PORT') ?? DEFAULT_PG_PORT);
  const simPort = fromEnv('SIM_PORT') ?? SIM_DEFAULT_PORT;
  // HOST_PROXY_PORT is read only in hosted mode (a dev shell may have it set for other reasons).
  const proxyPort = !hosted
    ? HOST_PROXY_DEFAULT_PORT
    : values['proxy-port'] !== undefined
      ? port(values['proxy-port'], '--proxy-port')
      : (fromEnv('HOST_PROXY_PORT') ?? HOST_PROXY_DEFAULT_PORT);
  const visitorRateMultiplier =
    values['visitor-rate-multiplier'] !== undefined
      ? multiplier(values['visitor-rate-multiplier'])
      : 1;
  return {
    mode: 'run',
    hosted,
    web: !hosted && !values['no-web'],
    sim: hosted || !values['no-sim'],
    pgPort,
    simPort,
    proxyPort,
    visitorRateMultiplier,
    configPath: resolve(values.config ?? defaults.configPath),
    stopOnStdinEnd: values['stop-on-stdin-end'],
  };
}
