// Phase 2 extension hook: a tier service adds routes and background loops (registration, passkeys,
// fingerprints) without server-core knowing about them. Each service builds its extensions from a
// TierContext, which carries everything a route module needs.
import type { FastifyInstance } from 'fastify';
import { webSettings, type JurisdictionsConfig, type TierInfo } from '@vs/shared';
import type { BoardStore } from './board.js';
import type { Pool } from './db.js';
import type { ServerEnv } from './env.js';
import type { TierIdentity } from './identity.js';
import { createPeerClient, type PeerClient } from './peer-client.js';

export type ExtensionLogLevel = 'debug' | 'info' | 'warn' | 'error';
/** Never pass PII, tokens or codes in `data`. */
export type ExtensionLog = (
  level: ExtensionLogLevel,
  message: string,
  data?: Record<string, unknown>,
) => void;

export interface TierContext {
  readonly tier: TierInfo;
  readonly jurisdictions: JurisdictionsConfig;
  readonly identity: TierIdentity;
  /** The app-role pool. */
  readonly pool: Pool;
  readonly board: BoardStore;
  readonly env: ServerEnv;
  /** The env the service was started with (e.g. the state extension reads STATES_FP_KEY here). */
  readonly rawEnv: Readonly<Record<string, string | undefined>>;
  /** webSettings(jurisdictions, env.webMode): WebAuthn RP ID / origin and the CORS origin. */
  readonly web: { readonly origin: string; readonly rpId: string };
  /** Signs as this tier. */
  readonly peers: PeerClient;
  /** Throws for a tier this one never talks to. */
  peerBaseUrl(tierId: string): string;
  now(): Date;
  log: ExtensionLog;
}

export interface TierExtension {
  readonly name: string;
  /** Add routes/hooks. Called once by buildTierApp, after the core routes. */
  register(app: FastifyInstance): void;
  /** After the server listens (start background loops here). */
  start?(): void;
  /** Before the server closes; must await any in-flight background run. */
  stop?(): Promise<void>;
  /** One pass of the background work, now (tests and e2e). Never throws. */
  runOnce?(): Promise<void>;
}

export type TierExtensionFactory = (
  ctx: TierContext,
) => TierExtension | readonly TierExtension[] | Promise<TierExtension | readonly TierExtension[]>;

export interface MigrationHookContext {
  readonly tier: TierInfo;
  readonly jurisdictions: JurisdictionsConfig;
  log(message: string): void;
}

/** Runs with the owner pool right after migrations; skipped (with a warning) without MIGRATION_DATABASE_URL. */
export type AfterMigrationsHook = (ownerPool: Pool, ctx: MigrationHookContext) => Promise<void>;

export interface CreateTierContextInput {
  tier: TierInfo;
  jurisdictions: JurisdictionsConfig;
  identity: TierIdentity;
  pool: Pool;
  board: BoardStore;
  env: ServerEnv;
  rawEnv?: Readonly<Record<string, string | undefined>>; // default {}
  peerBaseUrl?: (tierId: string) => string; // default: throws `no URL for peer <id>`
  fetch?: typeof fetch; // passed to the PeerClient
  now?: () => Date; // default () => new Date()
  log?: ExtensionLog; // default no-op
}

export function createTierContext(input: CreateTierContextInput): TierContext {
  const peerBaseUrl =
    input.peerBaseUrl ??
    ((tierId: string): string => {
      throw new Error(`no URL for peer ${tierId}`);
    });
  const now = input.now ?? ((): Date => new Date());
  const log: ExtensionLog = input.log ?? ((): void => undefined);
  const peerOptions: Parameters<typeof createPeerClient>[0] = {
    identity: input.identity,
    peerBaseUrl,
    timeoutMs: input.env.peerTimeoutMs,
  };
  if (input.fetch !== undefined) peerOptions.fetch = input.fetch;
  const web = webSettings(input.jurisdictions, input.env.webMode);
  return {
    tier: input.tier,
    jurisdictions: input.jurisdictions,
    identity: input.identity,
    pool: input.pool,
    board: input.board,
    env: input.env,
    rawEnv: input.rawEnv ?? {},
    web: Object.freeze({ origin: web.origin, rpId: web.rpId }),
    peers: createPeerClient(peerOptions),
    peerBaseUrl,
    now,
    log,
  };
}
