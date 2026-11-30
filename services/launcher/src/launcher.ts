// `npm run dev`: start every tier instance locally, each with only its own credentials.
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { envSuffix, listTiers, type JurisdictionsConfig, type TierKind } from '@vs/shared';
import { REPO_ROOT } from '@vs/shared/node';

export const SERVICE_ENTRY: Record<TierKind, string> = {
  county: join(REPO_ROOT, 'services', 'county', 'src', 'main.ts'),
  state: join(REPO_ROOT, 'services', 'state', 'src', 'main.ts'),
  federal: join(REPO_ROOT, 'services', 'federal', 'src', 'main.ts'),
};

export interface InstancePlan {
  tierId: string;
  kind: TierKind;
  port: number;
  entry: string;
  env: Record<string, string>;
}

// Credentials of every instance live in the merged env; none of them may leak to a child.
// STATES_FP_KEY (K_states) is stripped too and handed back to state tiers only.
const STRIPPED_ENV_RE = [
  /^(MIGRATION_)?DATABASE_URL/,
  /^TIER_SIGNING_KEY/,
  /^(REMOTE_)?TEST_/,
  /^STATES_FP_KEY$/,
];

export function planInstances(
  cfg: JurisdictionsConfig,
  merged: Readonly<Record<string, string | undefined>>,
  options: { configPath: string; keysDir: string; only?: readonly string[] },
): { instances: InstancePlan[]; missing: string[] } {
  const get = (name: string): string | undefined => {
    const v = merged[name];
    return v === undefined || v === '' ? undefined : v;
  };
  let tiers = listTiers(cfg);
  if (options.only !== undefined) {
    const only = new Set(options.only);
    const unknown = [...only].filter((id) => !tiers.some((t) => t.id === id));
    if (unknown.length > 0) throw new Error(`unknown tier id(s) in --only: ${unknown.join(', ')}`);
    tiers = tiers.filter((t) => only.has(t.id));
  }

  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(merged)) {
    if (value === undefined) continue;
    if (STRIPPED_ENV_RE.some((re) => re.test(key))) continue;
    base[key] = value;
  }

  const instances: InstancePlan[] = [];
  const missing: string[] = [];
  for (const tier of tiers) {
    const suffix = envSuffix(tier.id);
    const databaseUrl = get(`DATABASE_URL_${suffix}`);
    if (databaseUrl === undefined) {
      missing.push(`DATABASE_URL_${suffix}`);
      continue;
    }
    const env: Record<string, string> = {
      ...base,
      TIER_ID: tier.id,
      PORT: String(tier.devPort),
      HOST: '127.0.0.1',
      DATABASE_URL: databaseUrl,
      VS_CONFIG_PATH: options.configPath,
      VS_KEYS_DIR: options.keysDir,
    };
    const migrationUrl = get(`MIGRATION_DATABASE_URL_${suffix}`);
    if (migrationUrl !== undefined) env.MIGRATION_DATABASE_URL = migrationUrl;
    const signingKey = get(`TIER_SIGNING_KEY_${suffix}`);
    if (signingKey !== undefined) env.TIER_SIGNING_KEY = signingKey;
    // K_states belongs to the states only: federal and the counties must never hold it.
    const statesKey = get('STATES_FP_KEY');
    if (tier.kind === 'state' && statesKey !== undefined) env.STATES_FP_KEY = statesKey;
    if (env.VS_PEER_MODE === undefined || env.VS_PEER_MODE === '') env.VS_PEER_MODE = 'dev';
    instances.push({
      tierId: tier.id,
      kind: tier.kind,
      port: tier.devPort,
      entry: SERVICE_ENTRY[tier.kind],
      env,
    });
  }
  return { instances, missing };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

const PINO_LEVELS: Record<number, string> = {
  10: 'TRACE',
  20: 'DEBUG',
  30: 'INFO',
  40: 'WARN',
  50: 'ERROR',
  60: 'FATAL',
};

function asRecord(x: unknown): Record<string, unknown> | undefined {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
    ? (x as Record<string, unknown>)
    : undefined;
}

function formatPino(line: string): string | null {
  if (!line.startsWith('{')) return null;
  let obj: Record<string, unknown> | undefined;
  try {
    obj = asRecord(JSON.parse(line));
  } catch {
    return null;
  }
  if (obj === undefined || typeof obj.level !== 'number' || typeof obj.time !== 'number') {
    return null;
  }
  const t = new Date(obj.time);
  const time = `${pad2(t.getHours())}:${pad2(t.getMinutes())}:${pad2(t.getSeconds())}`;
  const level = PINO_LEVELS[obj.level] ?? String(obj.level);
  const parts = [time, level.padEnd(5), typeof obj.msg === 'string' ? obj.msg : ''];
  const extra: string[] = [];
  if (obj.reqId !== undefined) extra.push(`reqId=${String(obj.reqId)}`);
  const req = asRecord(obj.req);
  if (req?.method !== undefined) extra.push(String(req.method));
  if (req?.url !== undefined) extra.push(String(req.url));
  const res = asRecord(obj.res);
  if (res?.statusCode !== undefined) extra.push(`-> ${String(res.statusCode)}`);
  const err = asRecord(obj.err);
  if (err?.message !== undefined) extra.push(`err=${String(err.message)}`);
  if (extra.length > 0) parts.push(extra.join(' '));
  return parts.join(' ').trimEnd();
}

export function formatLogLine(tierId: string, line: string): string {
  return `[${tierId.padEnd(8)}] ${formatPino(line) ?? line}`;
}

export interface LauncherHandle {
  readonly instances: readonly InstancePlan[];
  ready: Promise<boolean>;
  stop(): Promise<number>;
  // Resolves once every child has stopped, for any reason, with the launcher exit code
  // (1 if a child exited on its own).
  readonly done: Promise<number>;
}

const HEALTH_POLL_MS = 500;
const STOP_GRACE_MS = 5_000;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function startLauncher(
  instances: readonly InstancePlan[],
  options: { healthTimeoutMs?: number; out?: (line: string) => void } = {},
): LauncherHandle {
  const out = options.out ?? ((line: string) => console.log(line));
  const healthTimeoutMs = options.healthTimeoutMs ?? 60_000;
  const children = new Map<string, ChildProcess>();
  const exited = new Set<string>();
  let stopping = false;
  let exitCode = 0;
  let stopPromise: Promise<number> | null = null;
  let resolveDone: (code: number) => void = () => undefined;
  const done = new Promise<number>((r) => {
    resolveDone = r;
  });

  const stop = (): Promise<number> => {
    if (stopPromise) return stopPromise;
    stopping = true;
    stopPromise = (async () => {
      const waits: Promise<void>[] = [];
      for (const [id, child] of children) {
        if (exited.has(id)) continue;
        waits.push(
          new Promise<void>((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) return resolve();
            child.once('exit', () => resolve());
            // On Windows this terminates the process; its DB connections drop with it.
            child.kill();
            setTimeout(() => {
              if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
            }, STOP_GRACE_MS).unref();
          }),
        );
      }
      await Promise.all(waits);
      resolveDone(exitCode);
      return exitCode;
    })();
    return stopPromise;
  };

  for (const inst of instances) {
    const child = spawn(process.execPath, ['--import', 'tsx', inst.entry], {
      cwd: REPO_ROOT,
      env: inst.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });
    children.set(inst.tierId, child);
    for (const stream of [child.stdout, child.stderr]) {
      if (stream === null) continue;
      createInterface({ input: stream }).on('line', (line) =>
        out(formatLogLine(inst.tierId, line)),
      );
    }
    child.on('error', (error) =>
      out(`[launcher] ${inst.tierId} failed to start: ${error.message}`),
    );
    child.on('exit', (code, signal) => {
      exited.add(inst.tierId);
      if (stopping) return;
      out(`[launcher] ${inst.tierId} exited with code ${code ?? signal ?? 'unknown'}`);
      exitCode = 1;
      void stop();
    });
  }

  const ready = (async (): Promise<boolean> => {
    const deadline = Date.now() + healthTimeoutMs;
    const healthy = new Set<string>();
    while (!stopping) {
      await Promise.all(
        instances
          .filter((i) => !healthy.has(i.tierId))
          .map(async (i) => {
            try {
              const res = await fetch(`http://127.0.0.1:${i.port}/health`, {
                signal: AbortSignal.timeout(2_000),
              });
              await res.body?.cancel();
              if (res.ok) healthy.add(i.tierId);
            } catch {
              // not up yet
            }
          }),
      );
      if (healthy.size === instances.length) {
        out(`[launcher] ready: ${healthy.size}/${instances.length} instances healthy`);
        return true;
      }
      if (Date.now() >= deadline) {
        const waiting = instances.filter((i) => !healthy.has(i.tierId)).map((i) => i.tierId);
        out(
          `[launcher] WARNING: not healthy after ${Math.round(healthTimeoutMs / 1000)}s: ${waiting.join(', ')}`,
        );
        return false;
      }
      await sleep(HEALTH_POLL_MS);
    }
    return false;
  })();

  return { instances, ready, stop, done };
}
