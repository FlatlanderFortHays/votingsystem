// Starts one tier instance: config, identity, migrations, pool, binding, reconciler, HTTP.
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { getTier, peersForCounty, type TierKind } from '@vs/shared';
import { loadJurisdictionsConfig } from '@vs/shared/node';
import { buildTierApp } from './app.js';
import { createBoardStore } from './board.js';
import { createPool, type Pool } from './db.js';
import { parseServerEnv } from './env.js';
import { loadTierIdentity } from './identity.js';
import { runMigrations } from './migrations.js';
import { Reconciler } from './reconcile/reconciler.js';
import { bindDatabaseToTier } from './tier-binding.js';

export interface TierServiceHandle {
  app: FastifyInstance;
  port: number;
  reconciler: Reconciler | null;
  close(): Promise<void>;
}

export async function runTierService(
  kind: TierKind,
  options: {
    migrationsDirs: readonly string[];
    env?: NodeJS.ProcessEnv;
    installSignalHandlers?: boolean;
  },
): Promise<TierServiceHandle> {
  const env = parseServerEnv(options.env ?? process.env);
  const cfg = loadJurisdictionsConfig(env.configPath);
  const tier = getTier(cfg, env.tierId);
  if (tier.kind !== kind) {
    throw new Error(`tier "${tier.id}" is a ${tier.kind} tier, not a ${kind} tier`);
  }
  // Messages before the app logger exists go to stderr, so stdout stays pino JSON only.
  const early = (m: string): void => {
    if (env.logLevel !== 'silent') console.error(`[${tier.id}] ${m}`);
  };
  const identity = await loadTierIdentity({
    tierId: tier.id,
    kind,
    keysDir: env.keysDir,
    envSecretKey: env.tierSigningKey,
    expectedPublicKey: tier.publicKey,
    warn: (m) => early(`warning: ${m}`),
  });

  const peerIds = [...new Set(tier.scope.flatMap((c) => peersForCounty(cfg, tier.id, c)))];
  const peerUrls = new Map<string, string>();
  for (const id of peerIds) {
    const peer = getTier(cfg, id);
    if (env.peerMode === 'dev') {
      peerUrls.set(id, `http://127.0.0.1:${peer.devPort}`);
    } else {
      if (peer.publicUrl === null) {
        throw new Error(`VS_PEER_MODE=public but peer ${id} has no publicUrl in the config`);
      }
      peerUrls.set(id, peer.publicUrl.replace(/\/+$/, ''));
    }
  }

  if (env.migrationDatabaseUrl !== null) {
    const ownerPool = createPool(env.migrationDatabaseUrl, 1);
    try {
      await runMigrations(ownerPool, { dirs: options.migrationsDirs, log: early });
    } finally {
      await ownerPool.end();
    }
  }

  let pool: Pool | null = null;
  let app: FastifyInstance | null = null;
  let reconciler: Reconciler | null = null;
  try {
    const appPool = createPool(env.databaseUrl, env.dbPoolMax, (err) =>
      app?.log.warn({ err }, 'idle database client error'),
    );
    pool = appPool;
    await bindDatabaseToTier(appPool, tier.id, kind);
    const board = createBoardStore(identity);
    if (env.reconcileEnabled) {
      reconciler = new Reconciler({
        tierId: tier.id,
        jurisdictions: cfg,
        pool: appPool,
        board,
        peerBaseUrl: (id) => {
          const url = peerUrls.get(id);
          if (url === undefined) throw new Error(`no URL for peer ${id}`);
          return url;
        },
        intervalMs: env.reconcileIntervalMs,
        graceMs: env.reconcileGraceMs,
        unreachableMs: env.reconcileUnreachableMs,
        peerTimeoutMs: env.peerTimeoutMs,
        log: (level, message, data) => app?.log[level](data ?? {}, message),
      });
    }
    const tierApp = buildTierApp({
      tier,
      jurisdictions: cfg,
      identity,
      pool: appPool,
      board,
      reconciler,
      logger: { level: env.logLevel },
    });
    app = tierApp;
    await tierApp.listen({ host: env.host, port: env.port ?? tier.devPort });
    const port = (tierApp.server.address() as AddressInfo).port;
    reconciler?.start();
    const shownHost = env.host.includes(':') ? `[${env.host}]` : env.host;
    tierApp.log.info(`listening on http://${shownHost}:${port} as ${kind}:${tier.id}`);

    let closing: Promise<void> | null = null;
    const close = (): Promise<void> => {
      closing ??= (async () => {
        await reconciler?.stop();
        await tierApp.close();
        await appPool.end();
      })();
      return closing;
    };
    if (options.installSignalHandlers) {
      const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
      if (process.platform === 'win32') signals.push('SIGBREAK');
      for (const signal of signals) {
        process.once(signal, () => {
          close().then(
            () => process.exit(0),
            (error: unknown) => {
              console.error(error instanceof Error ? error.message : error);
              process.exit(1);
            },
          );
        });
      }
    }
    return { app: tierApp, port, reconciler, close };
  } catch (error) {
    await reconciler?.stop().catch(() => undefined);
    await app?.close().catch(() => undefined);
    await pool?.end().catch(() => undefined);
    throw error;
  }
}
