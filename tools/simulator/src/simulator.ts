// createSimulator (DESIGN 20; Phase 4a spec 4.8): the local simulator the demo runs in-process.
// It stands in for many separate people (the federal election admin, each county's registrar,
// the trustees, the simulated voters) and, after first-run setup, uses only the tiers' public
// HTTP APIs. It never opens a database connection: the only way in is the bootstrap callback the
// demo hands over for first-run setup, which returns one-time enrollment codes in memory, and the
// grant callback behind the become-registrar / become-admin test controls (hosting spec 4.4).
// 'local' mode is `npm run demo`; 'public' mode is `npm run host`, the fully open panel of the
// public site, bounded by per-client limits instead of a password (hosting spec 4). With
// `autoApprove` (both demo modes) it also runs the automatic simulated registrar (auto-approve.ts;
// site restructure spec B), which replaced the Approve pending registrations job. Phase 4b adds
// Simulate voting (vote.ts) and Close voting (close.ts), and serves the status twice: v4 at
// /sim/status/v4, and the frozen v3 projection (status-v3.ts) at /sim/status for older sites.
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import {
  listCounties,
  SIM_GRANTS_TOTAL,
  SIM_PUBLIC_KEPT_ELECTIONS,
  SIM_STATUS_FORMAT,
  SIM_VOTE,
  simVoterTarget,
  type JurisdictionsConfig,
  type SimAutoApprovePass,
  type SimJobKind,
  type SimJobView,
  type SimLimits as SimLimitsView,
  type SimMode,
  type SimStatus,
  type SimVotingSummary,
} from '@vs/shared';
import { runVote, SIMULATOR_RETRY, type RetrySchedule } from '@vs/voting-client';
import { AccessGranter } from './access.js';
import { pruneManualCodes } from './approve.js';
import { AutoApprover } from './auto-approve.js';
import { runClose } from './close.js';
import type { AccessGrants, BootstrapCodes, RunVoteFn, SimContext } from './context.js';
import { JobRunner, type JobFn } from './jobs.js';
import { SimLimits, type SimLimitName } from './limits.js';
import { consoleSimLog, type SimLog } from './log.js';
import { releaseMyCode } from './mycode.js';
import type { Random } from './popularity.js';
import { runRandomize } from './randomize.js';
import { runRegister } from './register.js';
import { buildSimServer, type SimRequestInfo } from './server.js';
import { runSetup, setupReady } from './setup.js';
import { toStatusV3 } from './status-v3.js';
import { SimDataError, SimStore, type SimVotesFile } from './store.js';
import { createTierClient } from './tiers.js';
import { runSimulateVoting } from './vote.js';

export interface SimulatorOptions {
  cfg: JurisdictionsConfig;
  configPath: string; // the same config as a file (trustee keygen --config)
  dataDir: string; // sim-data (created 0700)
  trusteesDir: string; // parent of <electionId>/ trustee folders
  instanceId: string; // the demo database this sim-data belongs to
  bootstrap: BootstrapCodes | null; // null: actors must already be in sim-data
  /**
   * 'local' (default, `npm run demo`): today's loopback-only gate for the dev origin, and the dev
   * origin and RP ID for the simulator's own passkeys. 'public' (`npm run host`): the production
   * origin and RP ID, CORS for that origin only, per-client limits (hosting spec 4).
   */
  mode?: SimMode;
  /** Visitors' registrar and admin grants (hosting spec 4.4). null or absent: the become-* routes
   *  answer 503 grants_unavailable and status.access.available is false. */
  access?: AccessGrants | null;
  /** Public mode: every per-client limit times this (default 1; an integer 1-100), the same
   *  factor the hosted demo gives the tiers and the front proxy (--visitor-rate-multiplier). */
  visitorRateMultiplier?: number;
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
  /** The automatic simulated registrar (default off). true: SIM_AUTO_APPROVE timings. An object:
   *  those timings with these overrides (tests). The demo passes true in both modes. */
  autoApprove?:
    boolean | { activeIntervalMs?: number; idleIntervalMs?: number; nudgeMinGapMs?: number };
  /** Simulate voting: voter flows in flight (default SIM_VOTE.concurrency). */
  voteConcurrency?: number;
  /** Simulate voting: the cast and setup-call retry schedule (default SIMULATOR_RETRY). */
  voteRetry?: RetrySchedule;
  /** Simulate voting: how long a new voting key may take to be stored at state and federal
   *  (default SIM_VOTE.keyReadyTimeoutMs). */
  keyReadyTimeoutMs?: number;
  /** Simulate voting's ballot flow (tests): default @vs/voting-client's runVote. */
  runVote?: RunVoteFn;
}

export interface Simulator {
  readonly app: FastifyInstance; // the /sim routes (inject() in tests)
  status(): SimStatus;
  /** Runs first-run setup as a job and waits for it (the demo calls this before listen). */
  setup(): Promise<SimJobView>;
  /** Resolves once no job is running. */
  idle(): Promise<void>;
  /** One approval pass now, after any pass in flight, whether or not the loop is enabled. Resolves
   *  to that pass's summary (also recorded as status.autoApprove.lastPass and in totals). Rejects
   *  with an Error once close() has started. */
  runApprovalPass(): Promise<SimAutoApprovePass>;
  /** Binds 127.0.0.1 only. port 0 = ephemeral. Resolves to 'http://127.0.0.1:<port>'. */
  listen(port: number): Promise<string>;
  /** Stops the automatic simulated registrar (aborting and awaiting its pass in flight), then
   *  aborts the running job at its next step (it ends failed with 'interrupted'), waits for it,
   *  closes the server. */
  close(): Promise<void>;
}

/** The newest election's votes files (counts read by the status), when there are any. */
async function loadVotes(sim: SimContext, electionId: string): Promise<void> {
  const files = new Map<string, SimVotesFile>();
  for (const county of listCounties(sim.cfg)) {
    const file = await sim.store.readVotes(electionId, county.id);
    if (file !== null) files.set(county.id, file);
  }
  if (files.size > 0) sim.votes.set(electionId, files);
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
      await loadVotes(sim, newest.electionId);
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
  const mode: SimMode = options.mode ?? 'local';
  const access = options.access ?? null;
  // Public mode: the production origin for the tier client's Origin header and for every passkey
  // the simulator creates (its admin and registrars, the simulated voters).
  const webCfg = mode === 'public' ? cfg.web.production : cfg.web.dev;
  const web = { origin: webCfg.origin, rpId: webCfg.rpId };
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
  const tierFetch = options.fetch ?? fetch;

  const sim: SimContext = {
    cfg,
    configPath: options.configPath,
    trusteesDir: options.trusteesDir,
    instanceId: options.instanceId,
    bootstrap: options.bootstrap,
    mode,
    access,
    web,
    client: createTierClient({
      baseUrl,
      timeoutMs: options.requestTimeoutMs ?? 15_000,
      origin: web.origin,
      ...(options.retryBackoffMs !== undefined ? { backoffBaseMs: options.retryBackoffMs } : {}),
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    }),
    tierUrl: baseUrl,
    fetch: tierFetch,
    vote: {
      concurrency: options.voteConcurrency ?? SIM_VOTE.concurrency,
      retry: options.voteRetry ?? SIMULATOR_RETRY,
      keyReadyPollMs: SIM_VOTE.keyReadyPollMs,
      keyReadyTimeoutMs: options.keyReadyTimeoutMs ?? SIM_VOTE.keyReadyTimeoutMs,
      runVote: options.runVote ?? runVote,
    },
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
    codeRequests: new Map(),
    nudgeApprover: () => undefined,
    election: null,
    votes: new Map(),
  };
  await loadCaches(sim);

  const autoApprove = options.autoApprove ?? false;
  const approver = new AutoApprover(sim, {
    enabled: autoApprove !== false,
    ...(typeof autoApprove === 'object' ? { timings: autoApprove } : {}),
  });
  sim.nudgeApprover = () => approver.nudge();

  // Public mode: per-client limits on the simulator's own clock (tests move it).
  const limits =
    mode === 'public'
      ? new SimLimits(() => now().getTime(), options.visitorRateMultiplier ?? 1)
      : null;
  const granter = new AccessGranter({ cfg, access, store, log, limits });
  await granter.load();
  const limitsView: SimLimitsView | null =
    limits !== null
      ? {
          ...structuredClone(limits.rules),
          grantsTotal: SIM_GRANTS_TOTAL,
          keptElections: SIM_PUBLIC_KEPT_ELECTIONS,
        }
      : null;

  const jobs = new JobRunner({ now, log });
  let boundPort: number | null = null;
  let closing: Promise<void> | null = null;
  // Aborted on close: an interactive tier call (my-code) stops waiting.
  const lifetime = new AbortController();

  /** Peek the limits, start the job (409 job_running), then count it (hosting spec 4.5). */
  const startJob = (
    req: SimRequestInfo,
    kind: SimJobKind,
    extra: readonly SimLimitName[],
    fn: JobFn,
  ): SimJobView => {
    const names: SimLimitName[] = ['jobsPerClient', ...extra];
    if (limits !== null && req.client !== null) limits.peek(req.client, names);
    const view = jobs.start(kind, fn).view;
    if (limits !== null && req.client !== null) limits.hit(req.client, names);
    return view;
  };
  const clientTag = (req: SimRequestInfo): string =>
    limits !== null && req.client !== null ? limits.tag(req.client) : 'local';

  /** Simulate voting's progress for the newest election: counts from its votes files. */
  const votingSummary = (): SimVotingSummary | null => {
    if (sim.election === null) return null;
    const files = sim.votes.get(sim.election.electionId);
    if (files === undefined || files.size === 0) return null;
    return {
      electionId: sim.election.electionId,
      counties: listCounties(cfg)
        .filter((c) => files.has(c.id))
        .map((c) => {
          const voters = files.get(c.id)?.voters ?? [];
          return {
            countyId: c.id,
            target: voters.length,
            voted: voters.filter((v) => v.state === 'voted').length,
          };
        }),
    };
  };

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
      mode,
      // Only the count: each code goes to its applicant's own browser (POST /sim/my-code).
      codesWaiting: sim.manualCodes.size,
      autoApprove: approver.view(),
      access: granter.summary(),
      limits: limitsView === null ? null : structuredClone(limitsView),
      voting: votingSummary(),
    };
  };

  const app = buildSimServer({
    mode,
    origin: web.origin,
    boundPort: () => boundPort,
    routes: {
      // Both status routes share statusPerClient.
      status: (req) => {
        if (limits !== null && req.client !== null) {
          limits.consume(req.client, ['statusPerClient']);
        }
        return toStatusV3(status());
      },
      statusV4: (req) => {
        if (limits !== null && req.client !== null) {
          limits.consume(req.client, ['statusPerClient']);
        }
        return status();
      },
      randomize: (req) =>
        startJob(req, 'randomize', ['randomizePerClient', 'randomizeGlobal'], (control) =>
          runRandomize(sim, control),
        ),
      register: (body, req) =>
        startJob(req, 'register', [], (control) => runRegister(sim, control, body)),
      vote: (req) =>
        startJob(req, 'vote', ['votePerClient', 'voteGlobal'], (control) =>
          runSimulateVoting(sim, control),
        ),
      close: (req) =>
        startJob(req, 'close', ['closePerClient', 'closeGlobal'], (control) =>
          runClose(sim, control),
        ),
      myCode: (body, req) => {
        // Counted on every attempt, a wrong token or a bad body included.
        if (limits !== null && req.client !== null) {
          limits.consume(req.client, ['myCodePerClient']);
        }
        return releaseMyCode(sim, body, lifetime.signal, req.clientIp);
      },
      becomeRegistrar: (body, req) => granter.becomeRegistrar(body, req.client, clientTag(req)),
      becomeAdmin: (body, req) => granter.becomeAdmin(body, req.client, clientTag(req)),
    },
  });

  // Its first pass is due at once; it does nothing until setup signed in a county registrar.
  approver.start();

  return {
    app,
    status,
    async setup() {
      await jobs.idle();
      return jobs.start('setup', (control) => runSetup(sim, control)).finished;
    },
    idle: () => jobs.idle(),
    runApprovalPass() {
      if (closing !== null) {
        return Promise.reject(new Error('the simulator is closing: no more approval passes'));
      }
      return approver.runApprovalPass();
    },
    async listen(port: number) {
      await app.listen({ host: '127.0.0.1', port });
      boundPort = (app.server.address() as AddressInfo).port;
      return `http://127.0.0.1:${boundPort}`;
    },
    close() {
      closing ??= (async () => {
        await approver.close();
        lifetime.abort();
        await jobs.close();
        await store.flush();
        await app.close();
      })();
      return closing;
    },
  };
}
