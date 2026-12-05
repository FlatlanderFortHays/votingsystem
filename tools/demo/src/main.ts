// `npm run demo` (DESIGN 17, 20; Phase 4a spec 8.2): everything on this PC, nothing remote.
//   1. flags (--reset [--yes] handled here and exits);
//   2. every port it will bind must be free;
//   3. missing tier keys created; every key must match the config;
//   4. the local embedded PostgreSQL in demo-data/pg (first run: passwords, bootstrap plan);
//   5. all tiers through the launcher, each with only its own local database URLs;
//   6. the simulator in this process (first-run setup through an in-memory bootstrap callback;
//      Phase 5b: Simulate cheating through an in-memory cheat callback, cheat.ts);
//   7. the Vite dev server (unless --no-web);
//   8. a summary; Ctrl+C (or stdin end with --stop-on-stdin-end) stops everything cleanly.
// It never reads .env and never connects to any database but its own on 127.0.0.1. Every line it
// prints passes through a redactor that removes the generated passwords.
//
// `npm run host` (= --hosted, hosting spec 2.2) runs the same bundle for the public site on one
// Linux server: it refuses root, never creates keys (verify only), keeps its data in host-data/,
// forces production web mode and the hosted bounds on the tiers, runs the simulator in public mode,
// starts no Vite, and finally starts the front proxy that the one tunnel hostname points at.
// SIGTERM (systemd) runs the ordered shutdown: front proxy, simulator, tiers, PostgreSQL. In hosted
// mode PostgreSQL exiting on its own also stops everything (exit 1, so systemd restarts the tree),
// its serious log lines reach the journal, and a storage guard makes the proxy refuse every POST
// while host-data/ is too big or its disk too full.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { planInstances, startLauncher, type LauncherHandle } from '@vs/launcher';
import { DEFAULT_CONFIG_PATH, loadJurisdictionsConfig, REPO_ROOT } from '@vs/shared/node';
import { createSimulator, formatLogLine, type Simulator } from '@vs/simulator';
import { LocalPostgresError, type LocalPostgres } from '@vs/test-harness/postgres';
import { DEMO_USAGE, DemoUsageError, parseDemoArgs, WEB_DEV_PORT } from './args.js';
import { demoCheats } from './cheat.js';
import {
  demoAccessGrants,
  demoBootstrapCodes,
  DemoStateError,
  prepareDatabase,
} from './database.js';
import { hostedTierEnv, localDatabaseUrls, mergedTierEnv, strippedEnv } from './env.js';
import {
  formatHostedSummary,
  hostedPostgresLogLine,
  hostedReadyLine,
  ROOT_REFUSAL,
  runsAsRoot,
} from './hosted.js';
import { DemoKeysError, keyFilePaths, looseKeyFiles, prepareKeys } from './keys.js';
import { demoPaths, hostedPaths } from './paths.js';
import { startFrontProxy, type FrontProxyHandle } from './proxy.js';
import { busyPorts, demoPorts, duplicatePorts, portInUse } from './ports.js';
import { createRedactor, type Redactor } from './redact.js';
import { runResetCommand } from './reset.js';
import { allPasswords, passwordMap } from './secrets.js';
import { startStorageGuard, type StorageGuard } from './storage.js';
import {
  DEMO_STOP_SIGNALS,
  leftoverPostgresHint,
  PG_STOP_TIMEOUT_MS,
  postmasterPidOf,
  withTimeout,
} from './stop.js';
import { formatSummary } from './summary.js';

const HEALTH_TIMEOUT_MS = 180_000;

/** The front proxy's per-client budget per minute, times --visitor-rate-multiplier. */
const PROXY_PER_CLIENT_MAX = 1200;

/** Hosted: how long after PostgreSQL exited a stop must have begun for it to count as asked for
 *  (an interactive Ctrl+C reaches PostgreSQL and this process at about the same time). */
const PG_EXIT_GRACE_MS = 2_000;

async function main(): Promise<number> {
  let redact: Redactor = createRedactor([]);
  const out = (line: string): void => console.log(redact(line));
  const err = (line: string): void => console.error(redact(line));

  let args;
  try {
    args = parseDemoArgs(process.argv.slice(2), process.env, { configPath: DEFAULT_CONFIG_PATH });
  } catch (error) {
    if (!(error instanceof DemoUsageError)) throw error;
    err(`[demo] ${error.message}`);
    err(DEMO_USAGE);
    return 1;
  }
  const paths = args.hosted ? hostedPaths(REPO_ROOT) : demoPaths(REPO_ROOT);
  if (args.mode === 'reset') return runResetCommand(paths, args.confirmed, out);
  if (args.hosted && runsAsRoot()) {
    err(ROOT_REFUSAL);
    return 1;
  }

  // ---- shutdown, whatever has started so far ----
  let proxy: FrontProxyHandle | null = null;
  let storageGuard: StorageGuard | null = null;
  let pg: LocalPostgres | null = null;
  let launcher: LauncherHandle | null = null;
  let sim: Simulator | null = null;
  let web: ChildProcess | null = null;
  let stopping: Promise<number> | null = null;
  const shutdown = (code: number): Promise<number> => {
    stopping ??= (async () => {
      // Set now, so that whatever ends the process from here on reports this code.
      process.exitCode = code;
      out('[demo] stopping...');
      storageGuard?.stop();
      try {
        await proxy?.close();
      } catch (error) {
        err(`[demo] stopping the front proxy failed: ${(error as Error).message}`);
      }
      try {
        await sim?.close();
      } catch (error) {
        err(`[demo] stopping the simulator failed: ${(error as Error).message}`);
      }
      if (web !== null && web.exitCode === null && web.signalCode === null) web.kill();
      await launcher?.stop();
      try {
        if (pg !== null && (await withTimeout(pg.stop(), PG_STOP_TIMEOUT_MS)) === 'timeout') {
          err('[demo] PostgreSQL did not stop in time; it recovers on the next start');
        }
      } catch (error) {
        err(`[demo] stopping PostgreSQL failed: ${(error as Error).message}`);
      }
      out('[demo] stopped');
      return code;
    })();
    return stopping;
  };
  let resolveExit: (code: number) => void = () => undefined;
  const exit = new Promise<number>((r) => {
    resolveExit = r;
  });
  // A signal during start-up is acted on at the next step (each step checks), so nothing that
  // starts after the shutdown is left running.
  let started = false;
  let stopRequested = false;
  let signalStop: () => void = () => undefined;
  const stopSignal = new Promise<null>((r) => {
    signalStop = () => r(null);
  });
  const onSignal = (): void => {
    if (started) {
      void shutdown(0).then(resolveExit);
      return;
    }
    stopRequested = true;
    signalStop();
    // The simulator's first-run setup may be running: abort it now (it ends 'interrupted')
    // rather than letting it retry tiers that the same Ctrl+C may already have stopped.
    if (sim !== null) sim.close().catch(() => undefined); // shutdown() reports a failure
  };
  /** Start-up checkpoint: the exit code when a stop was asked for, else null. */
  const checkpoint = async (): Promise<number | null> => {
    if (stopping !== null) return stopping;
    if (stopRequested) return shutdown(0);
    return null;
  };
  // embedded-postgres registers its own SIGINT/SIGTERM exit hook (exit-hook) that stops every
  // cluster and exits the process at once, before the tiers and the simulator have stopped. The
  // demo stops everything itself, in order, so it takes those signals over.
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.removeAllListeners(sig);
  for (const sig of DEMO_STOP_SIGNALS) process.on(sig, onSignal);
  if (args.stopOnStdinEnd) {
    process.stdin.on('end', onSignal);
    process.stdin.on('close', onSignal);
    process.stdin.resume();
  }
  const fail = async (message: string): Promise<number> => {
    err(`[demo] ${message}`);
    return shutdown(1);
  };

  try {
    // ---- 2. ports ----
    const cfgForPorts = loadJurisdictionsConfig(args.configPath);
    const uses = demoPorts(cfgForPorts, {
      pgPort: args.pgPort,
      simPort: args.simPort,
      sim: args.sim,
      web: args.web,
      webPort: WEB_DEV_PORT,
      proxyPort: args.hosted ? args.proxyPort : null,
    });
    const dups = duplicatePorts(uses);
    if (dups.length > 0) return await fail(dups.join('; '));
    const busy = await busyPorts(uses);
    if (busy.length > 0) {
      for (const b of busy)
        err(`[demo] port ${b.port} (${b.label}) is already in use on 127.0.0.1`);
      if (existsSync(paths.postmasterPid) && busy.some((b) => b.port === args.pgPort)) {
        let pid: number | null = null;
        try {
          pid = postmasterPidOf(readFileSync(paths.postmasterPid, 'utf8'));
        } catch {
          // unreadable: the hint names no pid
        }
        for (const line of leftoverPostgresHint(pid, paths.command)) err(line);
      }
      return await fail(`stop whatever uses those ports, then run ${paths.command} again`);
    }
    if (existsSync(paths.postmasterPid) && !(await portInUse(args.pgPort))) {
      const pidFile = `${paths.dataName}/pg/postmaster.pid`;
      out(
        `[demo] note: ${pidFile} is left over from a run that did not stop cleanly. ` +
          'PostgreSQL normally recovers by itself; if it does not start, make sure no postgres ' +
          `process is left (${args.hosted ? 'ps' : 'Task Manager'}), delete ${pidFile} and run ${paths.command} again.`,
      );
    }

    // ---- 3. keys (hosted: verify only, never create) ----
    const cfg = await prepareKeys(args.configPath, paths.keys, out, { create: !args.hosted });
    if (args.hosted) {
      for (const file of looseKeyFiles(keyFilePaths(cfg, paths.keys))) {
        out(
          `[demo] warning: ${file} can be read by other users; run chmod 600 on it (and chmod 700 on keys/)`,
        );
      }
    }
    let stop = await checkpoint();
    if (stop !== null) return stop;

    // ---- 4. PostgreSQL ----
    out(`[demo] starting the local PostgreSQL on 127.0.0.1:${args.pgPort}`);
    const db = await prepareDatabase(paths, cfg, args.pgPort, out, {
      onSecrets: (secrets) => {
        redact = createRedactor(allPasswords(secrets));
      },
      // Hosted (systemd): the journal must say why the database failed (FATAL/PANIC only).
      ...(args.hosted
        ? {
            onPostgresLog: (line: string) => {
              const keep = hostedPostgresLogLine(line);
              if (keep !== null) err(keep);
            },
          }
        : {}),
    });
    pg = db.pg;
    if (args.hosted) {
      // Tiers swallow pool errors and would answer 500 for ever: stop everything instead, with
      // exit 1, so systemd's Restart=on-failure restarts the whole tree (PostgreSQL recovers from
      // its WAL).
      void db.pg.exited.then(() => {
        setTimeout(() => {
          if (stopping !== null) return;
          err('[demo] PostgreSQL stopped on its own; stopping everything');
          void shutdown(1).then(resolveExit);
        }, PG_EXIT_GRACE_MS).unref();
      });
    }
    stop = await checkpoint();
    if (stop !== null) return stop;
    const urls = localDatabaseUrls(cfg, passwordMap(db.secrets), args.pgPort);

    // ---- 5. tiers ----
    const merged = args.hosted
      ? hostedTierEnv(process.env, urls, { visitorRateMultiplier: args.visitorRateMultiplier })
      : mergedTierEnv(process.env, urls);
    const { instances, missing } = planInstances(cfg, merged, {
      configPath: args.configPath,
      keysDir: paths.keys,
    });
    if (missing.length > 0) return await fail(`no database URL for ${missing.join(', ')}`);
    out(`[demo] starting ${instances.length} tiers`);
    launcher = startLauncher(instances, { healthTimeoutMs: HEALTH_TIMEOUT_MS, out });
    const running = launcher;
    void running.done.then((code) => {
      // A tier exiting on its own stops everything (exit 1); a stop we asked for does not.
      if (stopping === null && code !== 0) {
        err('[demo] a tier stopped on its own; stopping everything');
        void shutdown(1).then(resolveExit);
      }
    });
    const ready = await Promise.race([running.ready, stopSignal]);
    stop = await checkpoint();
    if (stop !== null) return stop;
    if (ready !== true) return await fail('the tiers did not all become healthy');

    // ---- 6. simulator ----
    if (args.sim) {
      sim = await createSimulator({
        cfg,
        configPath: args.configPath,
        dataDir: paths.simData,
        trusteesDir: paths.trustees,
        instanceId: db.info.instanceId,
        bootstrap: demoBootstrapCodes(cfg, urls, { keysDir: paths.keys }),
        // Visitors' "Become a registrar / election admin" grants (hosting spec 2.10, 4.4).
        access: demoAccessGrants(cfg, urls, { keysDir: paths.keys }),
        // Phase 5b: Simulate cheating's insider (the tier's owner role and signing key), in both
        // modes; its errors never pass through.
        cheat: demoCheats(cfg, urls, {
          keysDir: paths.keys,
          webOrigin: args.hosted ? cfg.web.production.origin : cfg.web.dev.origin,
        }),
        mode: args.hosted ? 'public' : 'local',
        // A class behind one NAT address (runbook): the same factor as the tiers and the proxy.
        ...(args.hosted ? { visitorRateMultiplier: args.visitorRateMultiplier } : {}),
        // The automatic simulated registrar (site restructure B): applications from the website
        // are approved within seconds, in both modes.
        autoApprove: true,
        // The default sink's format, through the redactor.
        log: (level, message, data) => {
          const line = redact(formatLogLine(message, data));
          if (level === 'info') console.log(line);
          else console.error(line);
        },
      });
      stop = await checkpoint();
      if (stop !== null) return stop;
      out('[demo] simulator: first-run setup (its own admin and registrar passkeys)');
      const setup = await sim.setup();
      if (setup.state === 'failed' && setup.error !== null && !stopRequested) {
        err(`[demo] simulator setup failed: ${setup.error.code}: ${setup.error.message}`);
        err('[demo] the demo keeps running; the test-controls panel shows the problem');
      }
      stop = await checkpoint();
      if (stop !== null) return stop;
      await sim.listen(args.simPort);
    }

    // ---- 7. web ----
    if (args.web) {
      const child = spawn(process.execPath, [paths.viteBin], {
        cwd: paths.webDir,
        env: { ...strippedEnv(process.env), SIM_PORT: String(args.simPort) },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      });
      web = child;
      for (const stream of [child.stdout, child.stderr]) {
        if (stream !== null) {
          createInterface({ input: stream }).on('line', (l) => out(`[web] ${l}`));
        }
      }
      child.on('error', (error) => err(`[web] could not start Vite: ${error.message}`));
      child.on('exit', (code) => {
        if (stopping === null) err(`[web] the Vite dev server exited (code ${code ?? 'none'})`);
      });
    }

    // ---- 7h. the front proxy (hosted): the one door from the tunnel ----
    if (args.hosted) {
      const guard = startStorageGuard({
        dir: paths.demoData,
        name: paths.dataName,
        resetCommand: `${paths.command} -- --reset --yes`,
        log: out,
      });
      storageGuard = guard;
      await guard.check();
      proxy = await startFrontProxy({
        cfg,
        webOrigin: cfg.web.production.origin,
        port: args.proxyPort,
        simPort: args.simPort,
        limits: { perClientMax: PROXY_PER_CLIENT_MAX * args.visitorRateMultiplier },
        storageLow: guard.low,
        log: out,
      });
      stop = await checkpoint();
      if (stop !== null) return stop;
      for (const line of formatHostedSummary(cfg, {
        proxyPort: proxy.port,
        webOrigin: cfg.web.production.origin,
        simPort: args.simPort,
        pgPort: args.pgPort,
        pgDir: paths.pgDir,
        visitorRateMultiplier: args.visitorRateMultiplier,
      })) {
        out(line);
      }
      out(hostedReadyLine(proxy.port, instances.length));
      started = true;
      stop = await checkpoint();
      if (stop !== null) return stop;
      return exit;
    }

    // ---- 8. summary ----
    for (const line of formatSummary(cfg, {
      web: args.web,
      webOrigin: cfg.web.dev.origin,
      sim: args.sim,
      simPort: args.simPort,
      pgPort: args.pgPort,
      pgDir: paths.pgDir,
    })) {
      out(line);
    }
    started = true;
    stop = await checkpoint();
    if (stop !== null) return stop;
  } catch (error) {
    if (error instanceof LocalPostgresError) {
      for (const line of error.log.slice(-30)) err(`[postgres] ${line}`);
      return await fail(`${error.message}`);
    }
    if (error instanceof DemoKeysError || error instanceof DemoStateError) {
      return await fail(error.message);
    }
    return await fail(error instanceof Error ? error.message : String(error));
  }

  // ---- 9. run until Ctrl+C (or a tier exits) ----
  return exit;
}

// Exit through the event loop (not process.exit, which would skip embedded-postgres's async exit
// hook); a lingering handle cannot keep the process alive for more than a few seconds.
function finish(code: number): void {
  process.exitCode = code;
  process.stdin.pause();
  setTimeout(() => process.exit(code), 5_000).unref();
}

main().then(finish, (error: unknown) => {
  console.error(`[demo] unexpected ${error instanceof Error ? error.name : 'error'}`);
  finish(1);
});
