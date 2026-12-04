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
// Phase 5a: New election with the form's values (create.ts; Randomize is New with a random draw),
// Start next year (next-year.ts), the simulated DMV check-in and "Lost your passkey?"
// (check-in.ts), registration per year with renewals (register.ts), the demo year (demo-year.ts)
// and the v5 status at /sim/status/v5; v4 and v3 are frozen projections of it (status-v4.ts).
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import {
  drawElectionForm,
  electionFormIssues,
  listCounties,
  SIM_GRANTS_TOTAL,
  SIM_PUBLIC_KEPT_ELECTIONS,
  SIM_STATUS_MAX_ELECTIONS,
  SIM_STATUS_V5_FORMAT,
  SIM_VOTE,
  SimCreateElectionRequestSchema,
  simVoterTarget,
  type JurisdictionsConfig,
  type SimAutoApprovePass,
  type SimElectionForm,
  type SimElectionView,
  type SimJobKindV5,
  type SimJobView,
  type SimJobViewV5,
  type SimLimitsV5,
  type SimMode,
  type SimStatus,
  type SimStatusV5,
} from '@vs/shared';
import { runVote, SIMULATOR_RETRY, type RetrySchedule } from '@vs/voting-client';
import { AccessGranter } from './access.js';
import { pruneManualCodes } from './approve.js';
import { AutoApprover } from './auto-approve.js';
import { checkInsWaiting, recordCheckIn, recoveryCheckIn } from './check-in.js';
import { runClose } from './close.js';
import {
  SIM_VOTES_CACHED_AT_START,
  type AccessGrants,
  type BootstrapCodes,
  type RunVoteFn,
  type SimContext,
} from './context.js';
import { runCreate } from './create.js';
import { calendarYearView, refreshYear, refreshYearAtStartup } from './demo-year.js';
import { JobRunner, type JobFn } from './jobs.js';
import { SimLimits, type SimLimitName } from './limits.js';
import { consoleSimLog, type SimLog } from './log.js';
import { releaseMyCode } from './mycode.js';
import { runNextYear } from './next-year.js';
import type { Random } from './popularity.js';
import { registeredFor, runRegister } from './register.js';
import { buildSimServer, parseBody, SimHttpError, type SimRequestInfo } from './server.js';
import { runSetup, setupReady } from './setup.js';
import { toStatusV3 } from './status-v3.js';
import { toJobViewV4, toStatusV4 } from './status-v4.js';
import { SimDataError, SimStore, type SimVotesFile } from './store.js';
import { createTierClient, TierError } from './tiers.js';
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
  /** The frozen v4 document (GET /sim/status/v4), projected from statusV5(). */
  status(): SimStatus;
  /** The v5 document (GET /sim/status/v5; Phase 5a). */
  statusV5(): SimStatusV5;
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

/** One election's votes files (counts read by the status), when there are any. */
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
    sim.elections = await sim.store.loadIndex();
    for (const entry of sim.elections.slice(0, SIM_VOTES_CACHED_AT_START)) {
      await loadVotes(sim, entry.electionId);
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

  const store = new SimStore(options.dataDir, cfg.ballotTemplate);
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
    elections: [],
    votes: new Map(),
    year: calendarYearView(now()),
    checkIns: new Map(),
    recoveryVehicles: new Map(),
  };
  await loadCaches(sim);
  await refreshYearAtStartup(sim);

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
  const limitsView: SimLimitsV5 | null =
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
    kind: SimJobKindV5,
    extra: readonly SimLimitName[],
    fn: JobFn,
  ): SimJobViewV5 => {
    const names: SimLimitName[] = ['jobsPerClient', ...extra];
    if (limits !== null && req.client !== null) limits.peek(req.client, names);
    const view = jobs.start(kind, fn).view;
    if (limits !== null && req.client !== null) limits.hit(req.client, names);
    return view;
  };
  /** A v4 job view for the routes the deployed site calls (never null for those kinds). */
  const v4 = (view: SimJobViewV5): SimJobView => {
    const out = toJobViewV4(view);
    if (out === null) throw new Error(`no v4 view for a ${view.kind} job`);
    return out;
  };
  const clientTag = (req: SimRequestInfo): string =>
    limits !== null && req.client !== null ? limits.tag(req.client) : 'local';
  /** The demo year at a job's start where the job does not read it itself (failure: logged). */
  const refreshQuietly = async (signal: AbortSignal): Promise<void> => {
    try {
      await refreshYear(sim, signal, { maxTries: 1, timeoutMs: 5_000 });
    } catch (error) {
      if (!(error instanceof TierError)) throw error;
      sim.log('warn', 'demo year not read', { code: error.errorCode ?? error.code });
    }
  };
  /** 400 unknown_election: a vote or close request naming an election the simulator did not make. */
  const knownElection = (electionId: string | undefined): void => {
    if (electionId !== undefined && !sim.elections.some((e) => e.electionId === electionId)) {
      throw new SimHttpError(400, 'unknown_election', `${electionId} is not a simulator election`);
    }
  };
  const startCreate = (
    req: SimRequestInfo,
    form: SimElectionForm | ((year: number) => SimElectionForm),
  ): SimJobViewV5 =>
    startJob(req, 'create', ['randomizePerClient', 'randomizeGlobal'], (control) =>
      runCreate(sim, control, form),
    );

  /** One election's Simulate voting progress: counts from its cached votes files, else null. */
  const votingOf = (electionId: string): SimElectionView['voting'] => {
    const files = sim.votes.get(electionId);
    if (files === undefined || files.size === 0) return null;
    return {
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

  const statusV5 = (): SimStatusV5 => {
    pruneManualCodes(sim);
    const counties = listCounties(cfg);
    const current = sim.year.current;
    return {
      format: SIM_STATUS_V5_FORMAT,
      mode,
      ready: setupReady(sim),
      setup: {
        admin: sim.admin?.loggedIn === true,
        registrars: counties.map((c) => ({
          countyId: c.id,
          ready: sim.registrars.get(c.id)?.loggedIn === true,
        })),
      },
      year: structuredClone(sim.year),
      elections: sim.elections.slice(0, SIM_STATUS_MAX_ELECTIONS).map((e) => ({
        electionId: e.electionId,
        title: e.title,
        year: e.year,
        createdAt: e.createdAt,
        teams: structuredClone(e.teams),
        voting: votingOf(e.electionId),
      })),
      voters: counties.map((c) => {
        const list = sim.voters.get(c.id) ?? [];
        return {
          countyId: c.id,
          defaultTarget: simVoterTarget(c.population),
          simulated: list.length,
          enrolled: list.filter((v) => v.credential !== null).length,
          registered: list.filter((v) => registeredFor(v, current, false)).length,
        };
      }),
      job: jobs.view(),
      // Only the count: each code goes to its applicant's own browser (POST /sim/my-code).
      codesWaiting: sim.manualCodes.size,
      checkInsWaiting: checkInsWaiting(sim),
      autoApprove: approver.view(),
      access: granter.summary(),
      limits: limitsView === null ? null : structuredClone(limitsView),
    };
  };
  const status = (): SimStatus => toStatusV4(statusV5(), sim.elections[0] ?? null);
  const countStatus = (req: SimRequestInfo): void => {
    // Every status version shares statusPerClient.
    if (limits !== null && req.client !== null) limits.consume(req.client, ['statusPerClient']);
  };

  const app = buildSimServer({
    mode,
    origin: web.origin,
    boundPort: () => boundPort,
    routes: {
      status: (req) => {
        countStatus(req);
        return toStatusV3(status());
      },
      statusV4: (req) => {
        countStatus(req);
        return status();
      },
      statusV5: (req) => {
        countStatus(req);
        return statusV5();
      },
      // Randomize is New election with a random draw (the year read in the job's step 2).
      randomize: (req) => v4(startCreate(req, (year) => drawElectionForm(cfg, year, sim.random))),
      createElection: (body, req) => {
        // Checked before any limit: a refused form costs the visitor nothing.
        const form = parseBody(SimCreateElectionRequestSchema, body);
        const issues = electionFormIssues(cfg, form);
        if (issues.length > 0) {
          const message = issues.map((i) => `${i.field}: ${i.message}`).join('; ');
          throw new SimHttpError(400, 'bad_request', message.slice(0, 500));
        }
        return startCreate(req, form);
      },
      register: (body, req) =>
        v4(startJob(req, 'register', [], (control) => runRegister(sim, control, body))),
      vote: (body, req) => {
        knownElection(body.electionId);
        return v4(
          startJob(req, 'vote', ['votePerClient', 'voteGlobal'], async (control) => {
            await refreshQuietly(control.signal);
            return runSimulateVoting(sim, control, body);
          }),
        );
      },
      close: (body, req) => {
        knownElection(body.electionId);
        return v4(
          startJob(req, 'close', ['closePerClient', 'closeGlobal'], async (control) => {
            await refreshQuietly(control.signal);
            return runClose(sim, control, body);
          }),
        );
      },
      nextYear: (body, req) =>
        startJob(req, 'next_year', ['nextYearPerClient', 'nextYearGlobal'], (control) =>
          runNextYear(sim, control, body),
        ),
      myCode: (body, req) => {
        // Counted on every attempt, a wrong token or a bad body included.
        if (limits !== null && req.client !== null) {
          limits.consume(req.client, ['myCodePerClient']);
        }
        return releaseMyCode(sim, body, lifetime.signal, req.clientIp);
      },
      checkIn: (body, req) => {
        if (limits !== null && req.client !== null) {
          limits.consume(req.client, ['checkInPerClient']);
        }
        return recordCheckIn(sim, body, lifetime.signal, req.clientIp, clientTag(req));
      },
      recoveryCheckIn: (body, req) => {
        if (limits !== null && req.client !== null) {
          limits.consume(req.client, ['recoveryPerClient']);
        }
        return recoveryCheckIn(sim, body, lifetime.signal, req.clientIp, clientTag(req));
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
    statusV5,
    async setup() {
      await jobs.idle();
      return v4(await jobs.start('setup', (control) => runSetup(sim, control)).finished);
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
