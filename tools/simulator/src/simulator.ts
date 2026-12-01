// createSimulator (DESIGN 20; Phase 4a spec 4.8): the local simulator the demo runs in-process.
// It stands in for many separate people (the federal election admin, each county's registrar,
// the trustees, the simulated voters) and, after first-run setup, uses only the tiers' public
// HTTP APIs. It never opens a database connection: the only way in is the bootstrap callback the
// demo hands over for first-run setup, which returns one-time enrollment codes in memory.
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import {
  listCounties,
  SIM_STATUS_FORMAT,
  simVoterTarget,
  type JurisdictionsConfig,
  type SimJobView,
  type SimStatus,
} from '@vs/shared';
import { pruneManualCodes, runApprovePending } from './approve.js';
import type { BootstrapCodes, SimContext } from './context.js';
import { JobRunner } from './jobs.js';
import { consoleSimLog, type SimLog } from './log.js';
import type { Random } from './popularity.js';
import { runRandomize } from './randomize.js';
import { runRegister } from './register.js';
import { buildSimServer } from './server.js';
import { runSetup, setupReady } from './setup.js';
import { SimDataError, SimStore } from './store.js';
import { createTierClient } from './tiers.js';

export interface SimulatorOptions {
  cfg: JurisdictionsConfig;
  configPath: string; // the same config as a file (trustee keygen --config)
  dataDir: string; // sim-data (created 0700)
  trusteesDir: string; // parent of <electionId>/ trustee folders
  instanceId: string; // the demo database this sim-data belongs to
  bootstrap: BootstrapCodes | null; // null: actors must already be in sim-data
  tierBaseUrl?: (tierId: string) => string; // default http://127.0.0.1:<devPort>
  log?: SimLog; // default: one "[sim] message k=v" line on stdout/stderr
  now?: () => Date;
  random?: Random; // [0, 1); draw order fixed in spec 7.4
  pollIntervalMs?: number; // default 1000
  registeredTimeoutMs?: number; // default 180_000
  followTimeoutMs?: number; // default 60_000
  requestTimeoutMs?: number; // default 15_000
  retryBackoffMs?: number; // the tier client's backoff base (500 ms * 2^n); tests shorten it
  /** fetch for the tier calls (tests). */
  fetch?: typeof fetch;
}

export interface Simulator {
  readonly app: FastifyInstance; // the /sim routes (inject() in tests)
  status(): SimStatus;
  /** Runs first-run setup as a job and waits for it (the demo calls this before listen). */
  setup(): Promise<SimJobView>;
  /** Resolves once no job is running. */
  idle(): Promise<void>;
  /** Binds 127.0.0.1 only. port 0 = ephemeral. Resolves to 'http://127.0.0.1:<port>'. */
  listen(port: number): Promise<string>;
  /** Stops accepting requests, aborts the running job at its next step (it ends failed with
   *  'interrupted'), waits for it, closes the server. */
  close(): Promise<void>;
}

/** Fills the status caches from sim-data; a problem is logged (file name and code only). */
async function loadCaches(sim: SimContext): Promise<void> {
  try {
    const state = await sim.store.readState();
    if (state !== null && state.instanceId !== sim.instanceId) {
      sim.log('warn', 'sim-data belongs to another demo database', { code: 'sim_data_mismatch' });
      return;
    }
    for (const county of listCounties(sim.cfg)) {
      const file = await sim.store.readVoters(county.id);
      if (file !== null) sim.voters.set(county.id, file.voters);
    }
    const newest = (await sim.store.listElections())[0];
    if (newest !== undefined) {
      sim.election = {
        electionId: newest.electionId,
        includeOptional: newest.includeOptional,
        createdAt: newest.createdAt,
      };
    }
  } catch (error) {
    if (!(error instanceof SimDataError)) throw error;
    sim.log('warn', 'sim-data could not be read', { code: error.code });
  }
}

export async function createSimulator(options: SimulatorOptions): Promise<Simulator> {
  const cfg = options.cfg;
  const log = options.log ?? consoleSimLog;
  const now = options.now ?? ((): Date => new Date());
  const web = { origin: cfg.web.dev.origin, rpId: cfg.web.dev.rpId };
  const tierPorts = new Map<string, number>();
  for (const s of cfg.states) {
    tierPorts.set(s.id, s.devPort);
    for (const c of s.counties) tierPorts.set(c.id, c.devPort);
  }
  tierPorts.set(cfg.federal.id, cfg.federal.devPort);
  const baseUrl =
    options.tierBaseUrl ??
    ((tierId: string): string => {
      const port = tierPorts.get(tierId);
      if (port === undefined) throw new Error(`unknown tier ${tierId}`);
      return `http://127.0.0.1:${port}`;
    });

  const store = new SimStore(options.dataDir);
  await store.ensureDirs();

  const sim: SimContext = {
    cfg,
    configPath: options.configPath,
    trusteesDir: options.trusteesDir,
    instanceId: options.instanceId,
    bootstrap: options.bootstrap,
    web,
    client: createTierClient({
      baseUrl,
      timeoutMs: options.requestTimeoutMs ?? 15_000,
      origin: web.origin,
      ...(options.retryBackoffMs !== undefined ? { backoffBaseMs: options.retryBackoffMs } : {}),
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    }),
    store,
    log,
    now,
    random: options.random ?? Math.random,
    pollIntervalMs: options.pollIntervalMs ?? 1000,
    registeredTimeoutMs: options.registeredTimeoutMs ?? 180_000,
    followTimeoutMs: options.followTimeoutMs ?? 60_000,
    admin: null,
    registrars: new Map(),
    voters: new Map(),
    manualCodes: new Map(),
    election: null,
  };
  await loadCaches(sim);

  const jobs = new JobRunner({ now, log });
  let boundPort: number | null = null;
  let closing: Promise<void> | null = null;

  const status = (): SimStatus => {
    pruneManualCodes(sim);
    const counties = listCounties(cfg);
    return {
      format: SIM_STATUS_FORMAT,
      ready: setupReady(sim),
      setup: {
        admin: sim.admin?.loggedIn === true,
        registrars: counties.map((c) => ({
          countyId: c.id,
          ready: sim.registrars.get(c.id)?.loggedIn === true,
        })),
      },
      election: sim.election === null ? null : structuredClone(sim.election),
      voters: counties.map((c) => {
        const list = sim.voters.get(c.id) ?? [];
        return {
          countyId: c.id,
          defaultTarget: simVoterTarget(c.population),
          simulated: list.length,
          enrolled: list.filter((v) => v.status === 'enrolled').length,
        };
      }),
      job: jobs.view(),
      manualCodes: [...sim.manualCodes.values()]
        .sort((a, b) => a.expiresAt.localeCompare(b.expiresAt))
        .slice(0, 1000)
        .map((m) => ({ ...m })),
    };
  };

  const app = buildSimServer({
    origin: web.origin,
    boundPort: () => boundPort,
    routes: {
      status,
      randomize: () => jobs.start('randomize', (control) => runRandomize(sim, control)).view,
      register: (body) => jobs.start('register', (control) => runRegister(sim, control, body)).view,
      approvePending: () =>
        jobs.start('approve_pending', (control) => runApprovePending(sim, control)).view,
    },
  });

  return {
    app,
    status,
    async setup() {
      await jobs.idle();
      return jobs.start('setup', (control) => runSetup(sim, control)).finished;
    },
    idle: () => jobs.idle(),
    async listen(port: number) {
      await app.listen({ host: '127.0.0.1', port });
      boundPort = (app.server.address() as AddressInfo).port;
      return `http://127.0.0.1:${boundPort}`;
    },
    close() {
      closing ??= (async () => {
        await jobs.close();
        await store.flush();
        await app.close();
      })();
      return closing;
    },
  };
}
