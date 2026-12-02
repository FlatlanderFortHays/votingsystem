// Shared helpers for the simulator's unit tests: the six-tier fixture, temp sim-data and trustees
// folders, a simulator whose tier calls go to a stub fetch (or nowhere), and inject() requests
// that carry the right Host by default.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LightMyRequestResponse } from 'fastify';
import type { JurisdictionsConfig } from '@vs/shared';
import { loadJurisdictionsConfig, TEST_CONFIG_PATH } from '@vs/shared/node';
import { createSimulator, type Simulator, type SimulatorOptions } from '../src/index.js';

export const WEB_ORIGIN = 'http://localhost:5173';
/** The fixture's production web origin (the public mode's only allowed Origin). */
export const PROD_ORIGIN = 'https://votingsystem-61a.pages.dev';
/** A synthetic client address (documentation prefix 2001:db8::/32), one /64 per n. */
export const clientIp = (n: number): string => `2001:db8:${n.toString(16)}::1`;

export function fixtureConfig(): JurisdictionsConfig {
  return loadJurisdictionsConfig(TEST_CONFIG_PATH);
}

export interface TempRoot {
  root: string;
  dataDir: string;
  trusteesDir: string;
  remove(): Promise<void>;
}

export async function tempRoot(): Promise<TempRoot> {
  const root = await mkdtemp(join(tmpdir(), 'vs-sim-test-'));
  return {
    root,
    dataDir: join(root, 'sim-data'),
    trusteesDir: join(root, 'trustees'),
    remove: () => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  };
}

/** A fetch that never reaches anything (every tier unreachable at once). */
export const unreachableFetch: typeof fetch = async () => {
  throw new TypeError('fetch failed');
};

export interface TestSim {
  sim: Simulator;
  port: number;
  dirs: TempRoot;
  logs: string[];
  close(): Promise<void>;
}

/** A listening simulator on an ephemeral port with a capturing log. */
export async function startTestSim(
  overrides: Partial<SimulatorOptions> = {},
  dirs?: TempRoot,
): Promise<TestSim> {
  const d = dirs ?? (await tempRoot());
  const logs: string[] = [];
  const cfg = overrides.cfg ?? fixtureConfig();
  const sim = await createSimulator({
    cfg,
    configPath: TEST_CONFIG_PATH,
    dataDir: d.dataDir,
    trusteesDir: d.trusteesDir,
    instanceId: 'test-instance',
    bootstrap: null,
    fetch: unreachableFetch,
    requestTimeoutMs: 2_000,
    retryBackoffMs: 5,
    pollIntervalMs: 20,
    registeredTimeoutMs: 2_000,
    followTimeoutMs: 2_000,
    log: (level, message, data) => logs.push(`${level} ${message} ${JSON.stringify(data ?? {})}`),
    ...overrides,
  });
  const url = await sim.listen(0);
  const port = Number(new URL(url).port);
  return {
    sim,
    port,
    dirs: d,
    logs,
    async close() {
      await sim.close();
      if (dirs === undefined) await d.remove();
    },
  };
}

export interface SimRequest {
  method?: string;
  path: string;
  host?: string | null; // default 127.0.0.1:<port>; null = no Host header override
  origin?: string | null; // default: WEB_ORIGIN for POST, none for GET
  contentType?: string | null; // default application/json for POST
  body?: unknown; // object -> JSON; string -> raw
  clientIp?: string | null; // cf-connecting-ip (the front proxy's); default none
  headers?: Record<string, string>; // extra headers
}

export function simRequest(t: TestSim, r: SimRequest): Promise<LightMyRequestResponse> {
  const method = r.method ?? 'GET';
  const headers: Record<string, string> = {};
  const host = r.host === undefined ? `127.0.0.1:${t.port}` : r.host;
  if (host !== null) headers.host = host;
  const origin = r.origin === undefined ? (method === 'POST' ? WEB_ORIGIN : null) : r.origin;
  if (origin !== null) headers.origin = origin;
  const contentType =
    r.contentType === undefined ? (method === 'POST' ? 'application/json' : null) : r.contentType;
  if (contentType !== null) headers['content-type'] = contentType;
  if (r.clientIp !== undefined && r.clientIp !== null) headers['cf-connecting-ip'] = r.clientIp;
  Object.assign(headers, r.headers ?? {});
  const payload =
    r.body === undefined
      ? method === 'POST'
        ? '{}'
        : undefined
      : typeof r.body === 'string'
        ? r.body
        : JSON.stringify(r.body);
  return t.sim.app.inject({
    method: method as 'GET',
    url: r.path,
    headers,
    ...(payload !== undefined ? { payload } : {}),
  });
}

/** A request as the front proxy forwards it from the public site: production Origin (on every
 *  request, as a cross-origin fetch sends it) and a cf-connecting-ip. */
export function publicRequest(
  t: TestSim,
  r: SimRequest & { client?: number },
): Promise<LightMyRequestResponse> {
  return simRequest(t, {
    origin: PROD_ORIGIN,
    clientIp: clientIp(r.client ?? 1),
    ...r,
  });
}

/** A mutable clock for `now` (the public limits and code expiry follow it). */
export function testClock(start: Date): { now: () => Date; advance(ms: number): void } {
  let t = start.getTime();
  return {
    now: () => new Date(t),
    advance: (ms) => {
      t += ms;
    },
  };
}

/** Asserts no access-control-* header in an answer. */
export function corsHeaders(res: LightMyRequestResponse): string[] {
  return Object.keys(res.headers).filter((h) => h.toLowerCase().startsWith('access-control-'));
}

export async function waitFor(
  check: () => boolean,
  timeoutMs = 10_000,
  stepMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, stepMs));
  }
}
