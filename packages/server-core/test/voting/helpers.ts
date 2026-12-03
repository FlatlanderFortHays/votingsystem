// Fixtures for the Phase 4b voting tests: a config whose tier keys are fresh identities, federal's
// signed lifecycle and manifest (FederalSim), voting tiers on the harness test databases (pine on
// 'county', aurora on 'state', federal on 'federal'; common migrations), voters with a virtual
// voting passkey, and cast requests built exactly as the browser builds them (encryptBallot, the
// section 10.2 challenge, a WebAuthn assertion). Only ever used against the throwaway cluster.
import assert from 'node:assert/strict';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { decodeNonIdentityPoint, encryptBallot } from '@vs/crypto/ballot';
import { electionRecordHash, manifestHash } from '@vs/crypto/election';
import {
  bytesToB64u,
  computeCastChallenge,
  computeSpoilChallenge,
  computeTrackingCode,
  randomBytes,
} from '@vs/crypto/ledger';
import {
  ballotStyleSpecFromManifest,
  getTier,
  stateRequiresManifest,
  type CastRequestWire,
  type ElectionManifest,
  type JurisdictionsConfig,
  type SpoiledRequest,
} from '@vs/shared';
import { testDb, type TestDbKind } from '@vs/test-harness/env';
import { VirtualAuthenticator, type CeremonyOverrides } from '@vs/virtual-authenticator';
import {
  buildTierApp,
  createBoardStore,
  createPool,
  createTierContext,
  parseServerEnv,
  withTransaction,
  type BoardStore,
  type ExtensionLogLevel,
  type Pool,
  type TierContext,
  type TierExtension,
  type TierIdentity,
} from '../../src/index.js';
import {
  applyElectionRecord,
  ELECTION_LOCK_KEY,
  readElectionHead,
  storeElectionManifest,
} from '../../src/lifecycle/index.js';
import {
  applyRosterChange,
  createVotingExtension,
  lockAlias,
  type RosterEntryBody,
} from '../../src/voting/index.js';
import { resetTestDatabase } from '../helpers/db.js';
import { FederalSim, identityOf, testIdentities } from '../lifecycle/helpers.js';

export const ELECTION = 'vote-test';
/** Inside the FederalSim default window [2026-12-01, 2026-12-08). */
export const T0 = Date.parse('2026-12-01T12:00:00.000Z');
export const ORIGIN = 'http://localhost:5173';
export const RP_ID = 'localhost';

export class Clock {
  ms = T0;
  now = (): Date => new Date(this.ms);
}

export interface World {
  cfg: JurisdictionsConfig;
  identities: Map<string, TierIdentity>;
  clock: Clock;
  sim: FederalSim;
}

export function newWorld(electionId: string = ELECTION): World {
  const { cfg, identities } = testIdentities();
  return {
    cfg,
    identities,
    clock: new Clock(),
    sim: new FederalSim(cfg, identityOf(identities, 'federal'), electionId),
  };
}

export function manifestOf(world: World): ElectionManifest {
  const m = world.sim.manifest;
  if (m === null) throw new Error('the election has no manifest yet');
  return m.manifest;
}

const DB_OF: Record<string, TestDbKind> = { pine: 'county', aurora: 'state', federal: 'federal' };

export interface LogLine {
  level: ExtensionLogLevel;
  message: string;
  data: Record<string, unknown> | undefined;
}

export interface VotingTier {
  id: string;
  ctx: TierContext;
  app: FastifyInstance;
  pool: Pool;
  board: BoardStore;
  logs: LogLine[];
  close(): Promise<void>;
}

/**
 * A tier on a freshly reset test database (common migrations) with the voting extension. `pool`
 * replaces the context's pool (e.g. a proxy that runs a hook before a transaction).
 */
export async function startVotingTier(
  world: World,
  tierId: 'pine' | 'aurora' | 'federal',
  o: {
    env?: Record<string, string>;
    reset?: boolean;
    extensions?: (ctx: TierContext) => TierExtension[];
    logger?: Parameters<typeof buildTierApp>[0]['logger'];
    wrapPool?: (pool: Pool) => Pool;
  } = {},
): Promise<VotingTier> {
  const kind = DB_OF[tierId]!;
  const pool = o.reset === false ? createPool(testDb(kind).app, 4) : await resetTestDatabase(kind);
  const identity = identityOf(world.identities, tierId);
  const board = createBoardStore(identity);
  const logs: LogLine[] = [];
  const ctxPool = o.wrapPool ? o.wrapPool(pool) : pool;
  const ctx = createTierContext({
    tier: getTier(world.cfg, tierId),
    jurisdictions: world.cfg,
    identity,
    pool: ctxPool,
    board,
    env: parseServerEnv({
      TIER_ID: tierId,
      DATABASE_URL: testDb(kind).app,
      RATE_LIMIT_MULTIPLIER: '1000',
      ...o.env,
    }),
    now: world.clock.now,
    log: (level, message, data) => logs.push({ level, message, data }),
  });
  const extensions = o.extensions
    ? o.extensions(ctx)
    : [createVotingExtension(ctx, { rosterReceiver: tierId !== 'pine' })];
  const app = buildTierApp({
    tier: ctx.tier,
    jurisdictions: world.cfg,
    identity,
    pool: ctxPool,
    board,
    reconciler: null,
    logger: o.logger ?? false,
    webMode: ctx.env.webMode,
    extensions,
  });
  await app.ready();
  return {
    id: tierId,
    ctx,
    app,
    pool,
    board,
    logs,
    async close() {
      await app.close();
      await pool.end();
    },
  };
}

/** Applies every sim record this tier has not applied yet (manifest before the step needing it). */
export async function applySim(
  tier: { pool: Pool; board: BoardStore },
  sim: FederalSim,
): Promise<void> {
  await withTransaction(tier.pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [ELECTION_LOCK_KEY]);
    const head = await readElectionHead(client, sim.electionId);
    let manifestStored = head?.manifest != null;
    for (const signed of sim.records) {
      if (signed.record.seq <= (head?.last?.seq ?? 0)) continue;
      if (!manifestStored && sim.manifest !== null && stateRequiresManifest(signed.record.to)) {
        await storeElectionManifest(client, tier.board, {
          signed: sim.manifest,
          manifestHash: manifestHash(sim.manifest.manifest),
          storedAt: new Date(),
        });
        manifestStored = true;
      }
      await applyElectionRecord(client, tier.board, {
        signed,
        recordHash: electionRecordHash(signed.record),
        appliedAt: new Date(),
      });
    }
    if (!manifestStored && sim.manifest !== null && sim.state === 'KEY_CEREMONY') {
      await storeElectionManifest(client, tier.board, {
        signed: sim.manifest,
        manifestHash: manifestHash(sim.manifest.manifest),
        storedAt: new Date(),
      });
    }
  });
}

export function randomAlias(): string {
  return bytesToB64u(randomBytes(16));
}

export interface VotingKey {
  credentialId: string;
  publicKey: string; // b64u COSE
}

/** A voter: an alias and a virtual authenticator holding their voting passkeys. */
export class Voter {
  readonly va = new VirtualAuthenticator({ origin: ORIGIN, rpId: RP_ID });
  readonly keys: VotingKey[] = [];

  constructor(readonly alias: string = randomAlias()) {}

  newKey(): VotingKey {
    const response = this.va.createCredential({
      rp: { id: RP_ID, name: 'VotingSystem' },
      user: { id: bytesToB64u(randomBytes(32)), name: 'Vote key', displayName: 'Vote key' },
      challenge: bytesToB64u(randomBytes(32)),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
    });
    const stored = this.va.credentials.find((c) => c.credentialId === response.id);
    if (stored === undefined) throw new Error('no stored credential');
    const key = { credentialId: response.id, publicKey: bytesToB64u(stored.publicKeyCose) };
    this.keys.push(key);
    return key;
  }

  get key(): VotingKey {
    const k = this.keys.at(-1);
    if (k === undefined) throw new Error('the voter has no voting key yet');
    return k;
  }

  rosterBody(electionId: string, countyId = 'pine', key: VotingKey = this.key): RosterEntryBody {
    return {
      electionId,
      countyId,
      alias: this.alias,
      credentials: [{ credentialId: key.credentialId, publicKey: key.publicKey, algorithm: -7 }],
    };
  }
}

/** Stores the voter's current key in a tier's roster (as the county or a receiver would). */
export async function addRosterKey(
  tier: { pool: Pool; board: BoardStore },
  body: RosterEntryBody,
  countyBoardSeq: number | null = null,
): Promise<{ boardSeq: number; countyBoardSeq: number }> {
  return withTransaction(tier.pool, async (client) => {
    await lockAlias(client, body.electionId, body.alias);
    return applyRosterChange(
      client,
      tier.board,
      { body, countyBoardSeq, accepted: ['KEY_CEREMONY', 'OPEN'] },
      new Date(),
    );
  });
}

export type Choices = Record<string, string>;

/** The first option of every contest of the county's style (or `pick` where given). */
export function choicesFor(
  manifest: ElectionManifest,
  countyId: string,
  pick: Choices = {},
): Choices {
  const style = ballotStyleSpecFromManifest(manifest, countyId);
  const out: Choices = {};
  for (const c of style.contests) out[c.contestId] = pick[c.contestId] ?? c.options[0]!;
  return out;
}

/** Signs (alias, seq, tc of req.ballot) with the voter's key and returns the finished request. */
export function signCast(
  voter: Voter,
  req: Omit<CastRequestWire, 'tc' | 'webauthn'> & Partial<CastRequestWire>,
  o: { key?: VotingKey; overrides?: CeremonyOverrides; signSeq?: number; keepTc?: boolean } = {},
): CastRequestWire {
  const tcBytes = computeTrackingCode(req.ballot);
  const tc = o.keepTc && req.tc !== undefined ? req.tc : bytesToB64u(tcBytes);
  const challenge = computeCastChallenge({
    electionId: req.electionId,
    alias: req.alias,
    seq: o.signSeq ?? req.seq,
    tc: tcBytes,
  });
  const key = o.key ?? voter.key;
  const a = voter.va.signChallenge(challenge, {
    credentialId: key.credentialId,
    rpId: RP_ID,
    ...o.overrides,
  });
  return {
    electionId: req.electionId,
    countyId: req.countyId,
    alias: req.alias,
    seq: req.seq,
    ballot: req.ballot,
    tc,
    webauthn: {
      credentialId: key.credentialId,
      authenticatorData: a.response.authenticatorData,
      clientDataJSON: a.response.clientDataJSON,
      signature: a.response.signature,
    },
  };
}

/**
 * The audit's spoil request for the ballot of `req` (a cast request that is never sent): the
 * ciphertexts, the tc and the voter's assertion over computeSpoilChallenge (DESIGN 8.5).
 */
export function signSpoil(
  voter: Voter,
  req: Pick<CastRequestWire, 'electionId' | 'countyId' | 'alias' | 'ballot'>,
  o: { key?: VotingKey; overrides?: CeremonyOverrides; alias?: string } = {},
): SpoiledRequest {
  const tcBytes = computeTrackingCode(req.ballot);
  const alias = o.alias ?? req.alias;
  const challenge = computeSpoilChallenge({ electionId: req.electionId, alias, tc: tcBytes });
  const key = o.key ?? voter.key;
  const a = voter.va.signChallenge(challenge, {
    credentialId: key.credentialId,
    rpId: RP_ID,
    ...o.overrides,
  });
  return {
    electionId: req.electionId,
    countyId: req.countyId,
    alias,
    ballot: req.ballot,
    tc: bytesToB64u(tcBytes),
    webauthn: {
      credentialId: key.credentialId,
      authenticatorData: a.response.authenticatorData,
      clientDataJSON: a.response.clientDataJSON,
      signature: a.response.signature,
    },
  };
}

/** A fresh, valid cast request: encrypted in "the browser" and signed by the voter's key. */
export function makeCast(
  world: World,
  voter: Voter,
  o: { seq: number; countyId?: string; choices?: Choices; electionId?: string },
): CastRequestWire {
  const manifest = manifestOf(world);
  const countyId = o.countyId ?? 'pine';
  const style = ballotStyleSpecFromManifest(manifest, countyId);
  const choices = choicesFor(manifest, countyId, o.choices);
  const electionId = o.electionId ?? manifest.electionId;
  const { ballot } = encryptBallot({
    electionId,
    jointKey: decodeNonIdentityPoint(manifest.jointKey),
    alias: voter.alias,
    style,
    choices: Object.fromEntries(Object.entries(choices).map(([k, v]) => [k, [v]])),
  });
  return signCast(voter, { electionId, countyId, alias: voter.alias, seq: o.seq, ballot });
}

// ---- HTTP ----

export function post(
  app: FastifyInstance,
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'POST',
    url,
    payload: JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...headers },
  });
}

export function get(
  app: FastifyInstance,
  url: string,
  headers: Record<string, string> = {},
): Promise<LightMyRequestResponse> {
  return app.inject({ method: 'GET', url, headers });
}

export function expectError(res: LightMyRequestResponse, status: number, error: string): void {
  assert.equal(
    res.statusCode,
    status,
    `expected ${status} ${error}, got ${res.statusCode} ${res.body}`,
  );
  assert.equal((res.json() as { error: string }).error, error, res.body);
}

export function expectOk(res: LightMyRequestResponse): unknown {
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
}
