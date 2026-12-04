// The county's Phase 4b voting tests: pine (county, the real AuthService, the shared ballot routes
// and the county voting routes), aurora (state) and federal (both roster receivers) on the harness
// test databases, listening on 127.0.0.1:0 with peer URLs that follow each tier's current port.
// Federal's signed lifecycle comes from an in-memory ElectionSim, applied at each tier by the real
// follow loop (runElectionSync) through a PeerClient stub that serves federal's public election
// routes from the sim; pine's follow pass runs the county's close hook. Voters enroll and sign in
// with a virtual login passkey, and create their voting passkey with a separate one.
// Phase 5a: a sim with `year` set signs a version 2 manifest for that year (else version 1, a 2026
// election), and each voter's registration is for one year (default 2026).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance, FastifyServerOptions, LightMyRequestResponse } from 'fastify';
import {
  decodeNonIdentityPoint,
  encryptBallot,
  generateTrusteeKey,
  type TrusteeKeyPair,
} from '@vs/crypto/ballot';
import {
  buildElectionRecord,
  buildManifest,
  electionRecordHash,
  manifestHash,
  signElectionRecord,
  signManifest,
} from '@vs/crypto/election';
import {
  bytesToB64u,
  computeCastChallenge,
  computeSpoilChallenge,
  computeTrackingCode,
  randomBytes,
} from '@vs/crypto/ledger';
import { FEDERAL_MIGRATION_DIRS } from '@vs/federal/migrations';
import {
  buildTierApp,
  createBoardStore,
  createPool,
  createTierContext,
  parseServerEnv,
  withTransaction,
  type AuthService,
  type ExtensionLogLevel,
  type PeerCallInput,
  type PeerClient,
  type PeerResult,
  type Pool,
  type TierContext,
  type TierExtension,
  type TierIdentity,
} from '@vs/server-core';
import { createAuthService } from '@vs/server-core/auth';
import {
  applyElectionRecord,
  ELECTION_LOCK_KEY,
  readElectionHead,
  runElectionSync,
  storeElectionManifest,
  type RecordAppliedHook,
} from '@vs/server-core/lifecycle';
import { createVotingExtension } from '@vs/server-core/voting';
import {
  ballotStyleSpecFromManifest,
  calendarYear,
  getTier,
  LEGACY_REGISTRATION_YEAR,
  listTrustees,
  LoginVerifyResponseSchema,
  MyBallotResponseSchema,
  nextElectionState,
  PasskeyRegisterOptionsResponseSchema,
  stateRequiresManifest,
  VotingKeyOptionsResponseSchema,
  type CastRequestWire,
  type SpoiledRequest,
  type ElectionManifest,
  type ElectionState,
  type JurisdictionsConfig,
  type MyBallotResponse,
  type SignedElectionRecord,
  type SignedManifest,
  type VotingKeyOptionsResponse,
} from '@vs/shared';
import { STATE_MIGRATION_DIRS } from '@vs/state/migrations';
import { testDb, type TestDbKind } from '@vs/test-harness/env';
import { VirtualAuthenticator, type CeremonyOverrides } from '@vs/virtual-authenticator';

type CreationOptions = Parameters<VirtualAuthenticator['createCredential']>[0];
type RequestOptions = Parameters<VirtualAuthenticator['getAssertion']>[0];
import { COUNTY_MIGRATION_DIRS } from '../../src/migrations.js';
import { createCountyVotingExtension } from '../../src/voting/extension.js';
import { resetAndMigrate, testConfig } from './tiers.js';

export const ELECTION = 'vote-county';
export const T0 = Date.parse('2026-12-01T12:00:00.000Z');
export const OPENS_AT = '2026-12-01T00:00:00.000Z';
export const CLOSES_AT = '2026-12-08T00:00:00.000Z';
export const ORIGIN = 'http://localhost:5173';
export const RP_ID = 'localhost';

export class Clock {
  ms = T0;
  now = (): Date => new Date(this.ms);
}

// ---- federal, simulated ----

/** Federal's signed lifecycle records and manifest for one election (as the real federal signs). */
export class ElectionSim {
  readonly records: SignedElectionRecord[] = [];
  manifest: SignedManifest | null = null;
  readonly trustees: TrusteeKeyPair[];
  /** Phase 5a: set before OPEN for a version 2 manifest of this year (null: version 1, 2026). */
  year: number | null = null;
  /** Phase 5a: the free election name of a version 2 manifest (null: the template's title). */
  title: string | null = null;

  constructor(
    readonly cfg: JurisdictionsConfig,
    readonly signer: TierIdentity,
    readonly electionId: string = ELECTION,
  ) {
    this.trustees = listTrustees(cfg).map((t) => generateTrusteeKey(electionId, t.id));
  }

  get state(): ElectionState | null {
    return this.records.at(-1)?.record.to ?? null;
  }

  get manifestHash(): string | null {
    return this.manifest === null ? null : manifestHash(this.manifest.manifest);
  }

  step(): this {
    const prev = this.records.at(-1)?.record ?? null;
    const next = nextElectionState(prev?.to ?? null);
    if (next === null) throw new Error('the lifecycle is over');
    if (next === 'OPEN' && this.manifest === null) {
      this.manifest = signManifest(
        buildManifest(this.cfg, {
          electionId: this.electionId,
          opensAt: OPENS_AT,
          closesAt: CLOSES_AT,
          trustees: this.trustees.map((t) => t.json),
          ...(this.year !== null ? { year: this.year } : {}),
          ...(this.year !== null && this.title !== null ? { title: this.title } : {}),
        }),
        this.signer,
      );
    }
    const seq = (prev?.seq ?? 0) + 1;
    this.records.push(
      signElectionRecord(
        buildElectionRecord({
          electionId: this.electionId,
          prev,
          at: new Date(Date.parse(OPENS_AT) + seq * 60_000).toISOString(),
          manifestHash: stateRequiresManifest(next) ? this.manifestHash : null,
        }),
        this.signer,
      ),
    );
    return this;
  }

  advanceTo(state: ElectionState): this {
    while (this.state !== state) this.step();
    return this;
  }

  get manifestValue(): ElectionManifest {
    if (this.manifest === null) throw new Error('no manifest yet');
    return this.manifest.manifest;
  }

  detail(): unknown {
    const first = this.records[0]!;
    const last = this.records.at(-1)!;
    return {
      electionId: this.electionId,
      title: this.cfg.ballotTemplate.title,
      includeOptional: [],
      state: last.record.to,
      createdAt: first.record.at,
      updatedAt: last.record.at,
      trustees: listTrustees(this.cfg).map((t) => {
        const k = this.trustees.find((x) => x.trusteeId === t.id);
        return { trusteeId: t.id, key: k?.json ?? null, uploadedAt: first.record.at };
      }),
      manifest: this.manifest,
      manifestHash: this.manifestHash,
      records: structuredClone(this.records),
    };
  }
}

/** A PeerClient that answers federal's GET /elections and /elections/:id from the sims. */
export function federalStub(sims: () => readonly ElectionSim[]): PeerClient {
  return {
    async call<T>(_peerId: string, input: PeerCallInput<T>): Promise<PeerResult<T>> {
      let body: unknown;
      if (input.path === '/demo-year') {
        // Phase 5a: federal's year records (none here; the tests store years directly).
        const year = calendarYear(new Date());
        body = {
          format: 'vs-demo-year-status/v1',
          tier: 'federal',
          enabled: false,
          calendarYear: year,
          currentYear: year,
          records: [],
        };
      } else if (input.path === '/elections') {
        body = {
          tier: 'federal',
          elections: sims().map((s) => {
            const d = s.detail() as Record<string, unknown>;
            return {
              electionId: s.electionId,
              state: d.state,
              manifestHash: d.manifestHash,
              createdAt: d.createdAt,
              updatedAt: d.updatedAt,
            };
          }),
        };
      } else {
        const id = decodeURIComponent(input.path.replace(/^\/elections\//, ''));
        const sim = sims().find((s) => s.electionId === id);
        if (sim === undefined) {
          return {
            ok: false,
            kind: 'http',
            status: 404,
            errorCode: 'unknown_election',
            message: '404',
          };
        }
        body = sim.detail();
      }
      const parsed = input.schema.safeParse(body);
      if (!parsed.success) {
        return { ok: false, kind: 'bad_response', status: 200, errorCode: null, message: 'shape' };
      }
      return { ok: true, status: 200, body: parsed.data };
    },
  };
}

// ---- tiers ----

export interface LogLine {
  level: ExtensionLogLevel;
  message: string;
  data: Record<string, unknown> | undefined;
}

export interface VTier {
  id: 'pine' | 'aurora' | 'federal';
  ctx: TierContext;
  app: FastifyInstance;
  pool: Pool;
  extensions: TierExtension[];
  logs: LogLine[];
  close(): Promise<void>;
}

const DB: Record<VTier['id'], TestDbKind> = { pine: 'county', aurora: 'state', federal: 'federal' };

export interface VotingTiersOptions {
  pineEnv?: Record<string, string>;
  pineLogger?: FastifyServerOptions['logger'];
  /** Wraps pine's context pool (e.g. to inject a failure). */
  wrapPinePool?: (pool: Pool) => Pool;
}

export interface VotingTiers {
  cfg: JurisdictionsConfig;
  identities: Map<string, TierIdentity>;
  clock: Clock;
  sims: ElectionSim[];
  pine: VTier;
  aurora: VTier | null;
  federal: VTier | null;
  auth: AuthService;
  closeHook: RecordAppliedHook;
  /** A sim for a new election (not yet applied anywhere). */
  newSim(electionId?: string): ElectionSim;
  /** One follow pass at every running tier (pine with the close hook). */
  syncAll(): Promise<void>;
  startAurora(): Promise<VTier>;
  startFederal(): Promise<VTier>;
  stopAurora(): Promise<void>;
  stopFederal(): Promise<void>;
  /** Another pine app on the same database (e.g. with real rate limits); closed with the rest. */
  extraPine(env: Record<string, string>): Promise<VTier>;
  close(): Promise<void>;
}

export async function startVotingTiers(o: VotingTiersOptions = {}): Promise<VotingTiers> {
  const { cfg, identities } = testConfig();
  const identity = (id: string): TierIdentity => {
    const i = identities.get(id);
    if (!i) throw new Error(`no identity for ${id}`);
    return i;
  };
  const clock = new Clock();
  const ports = new Map<string, number>();
  await resetAndMigrate('county', COUNTY_MIGRATION_DIRS);
  await resetAndMigrate('state', STATE_MIGRATION_DIRS);
  await resetAndMigrate('federal', FEDERAL_MIGRATION_DIRS);
  const extra: VTier[] = [];

  async function startTier(
    id: VTier['id'],
    make: (ctx: TierContext) => TierExtension[],
    t: {
      env?: Record<string, string>;
      logger?: FastifyServerOptions['logger'];
      wrap?: (p: Pool) => Pool;
      listen?: boolean;
    } = {},
  ): Promise<VTier> {
    const env = parseServerEnv({
      TIER_ID: id,
      DATABASE_URL: testDb(DB[id]).app,
      RATE_LIMIT_MULTIPLIER: '1000',
      REGISTRATION_SYNC_ENABLED: 'false',
      ELECTION_SYNC_ENABLED: 'false',
      ROSTER_PUSH_ENABLED: 'false',
      PEER_TIMEOUT_MS: '2000',
      ...t.env,
    });
    const pool = createPool(env.databaseUrl, 3);
    const ctxPool = t.wrap ? t.wrap(pool) : pool;
    const board = createBoardStore(identity(id));
    const logs: LogLine[] = [];
    const ctx = createTierContext({
      tier: getTier(cfg, id),
      jurisdictions: cfg,
      identity: identity(id),
      pool: ctxPool,
      board,
      env,
      peerBaseUrl: (peer) => {
        const port = ports.get(peer);
        if (port === undefined) throw new Error(`no URL for peer ${peer}`);
        return `http://127.0.0.1:${port}`;
      },
      now: clock.now,
      log: (level, message, data) => logs.push({ level, message, data }),
    });
    const extensions = make(ctx);
    const app = buildTierApp({
      tier: ctx.tier,
      jurisdictions: cfg,
      identity: identity(id),
      pool: ctxPool,
      board,
      reconciler: null,
      logger: t.logger ?? false,
      webMode: env.webMode,
      extensions,
      env,
      now: clock.now,
    });
    if (t.listen === false) {
      await app.ready();
    } else {
      await app.listen({ host: '127.0.0.1', port: 0 });
      ports.set(id, (app.server.address() as AddressInfo).port);
    }
    let closed = false;
    return {
      id,
      ctx,
      app,
      pool,
      extensions,
      logs,
      async close() {
        if (closed) return;
        closed = true;
        if (t.listen !== false) ports.delete(id);
        for (const ext of [...extensions].reverse()) await ext.stop?.();
        await app.close();
        await pool.end();
      },
    };
  }

  const holder: { auth?: AuthService; hook?: RecordAppliedHook } = {};
  const makePine = (ctx: TierContext): TierExtension[] => {
    const auth = createAuthService(ctx);
    const voting = createCountyVotingExtension(ctx, { auth });
    holder.auth ??= auth;
    holder.hook ??= voting.onRecordApplied;
    return [
      auth.extension,
      createVotingExtension(ctx, { rosterReceiver: false }),
      voting.extension,
    ];
  };
  const receiver = (ctx: TierContext): TierExtension[] => [
    createVotingExtension(ctx, { rosterReceiver: true }),
  ];
  const pine = await startTier('pine', makePine, {
    ...(o.pineEnv ? { env: o.pineEnv } : {}),
    ...(o.pineLogger !== undefined ? { logger: o.pineLogger } : {}),
    ...(o.wrapPinePool ? { wrap: o.wrapPinePool } : {}),
  });
  const sims: ElectionSim[] = [];
  const peers = federalStub(() => sims);

  const tiers: VotingTiers = {
    cfg,
    identities,
    clock,
    sims,
    pine,
    aurora: null,
    federal: null,
    auth: holder.auth!,
    closeHook: holder.hook!,
    newSim(electionId = ELECTION) {
      const sim = new ElectionSim(cfg, identity('federal'), electionId);
      sims.push(sim);
      return sim;
    },
    async syncAll() {
      const pineReport = await runElectionSync({
        ctx: pine.ctx,
        peers,
        onRecordApplied: tiers.closeHook,
      });
      assert.deepEqual(pineReport.refused, [], JSON.stringify(pineReport.refused));
      for (const t of [tiers.aurora, tiers.federal]) {
        if (t === null) continue;
        if (t.id === 'federal') {
          await applyAtFederal(t, sims);
          continue;
        }
        const r = await runElectionSync({ ctx: t.ctx, peers });
        assert.deepEqual(r.refused, [], JSON.stringify(r.refused));
      }
    },
    async startAurora() {
      tiers.aurora = await startTier('aurora', receiver);
      return tiers.aurora;
    },
    async startFederal() {
      tiers.federal = await startTier('federal', receiver);
      return tiers.federal;
    },
    async stopAurora() {
      await tiers.aurora?.close();
      tiers.aurora = null;
    },
    async stopFederal() {
      await tiers.federal?.close();
      tiers.federal = null;
    },
    async extraPine(env) {
      const t = await startTier('pine', makePine, { env, listen: false });
      extra.push(t);
      return t;
    },
    async close() {
      for (const t of extra) await t.close();
      await pine.close();
      await tiers.stopAurora();
      await tiers.stopFederal();
    },
  };
  await tiers.startAurora();
  await tiers.startFederal();
  return tiers;
}

/** Federal follows no one: its own lifecycle is applied with the same store functions. */
async function applyAtFederal(t: VTier, sims: readonly ElectionSim[]): Promise<void> {
  for (const sim of sims) {
    await withTransaction(t.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [ELECTION_LOCK_KEY]);
      const head = await readElectionHead(client, sim.electionId);
      let stored = head?.manifest != null;
      for (const signed of sim.records) {
        if (signed.record.seq <= (head?.last?.seq ?? 0)) continue;
        if (!stored && sim.manifest !== null && stateRequiresManifest(signed.record.to)) {
          await storeElectionManifest(client, t.ctx.board, {
            signed: sim.manifest,
            manifestHash: manifestHash(sim.manifest.manifest),
            storedAt: new Date(),
          });
          stored = true;
        }
        await applyElectionRecord(client, t.ctx.board, {
          signed,
          recordHash: electionRecordHash(signed.record),
          appliedAt: new Date(),
        });
      }
    });
  }
}

// ---- HTTP ----

export function post(
  app: FastifyInstance,
  url: string,
  body: unknown,
  token?: string,
  extra: { remoteAddress?: string; headers?: Record<string, string> } = {},
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'POST',
    url,
    payload: JSON.stringify(body),
    headers: {
      'content-type': 'application/json',
      ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
      ...extra.headers,
    },
    ...(extra.remoteAddress !== undefined ? { remoteAddress: extra.remoteAddress } : {}),
  });
}

export function get(
  app: FastifyInstance,
  url: string,
  token?: string,
  extra: { remoteAddress?: string } = {},
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'GET',
    url,
    headers: token !== undefined ? { authorization: `Bearer ${token}` } : {},
    ...(extra.remoteAddress !== undefined ? { remoteAddress: extra.remoteAddress } : {}),
  });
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

// ---- voters ----

export interface TestVoter {
  principalId: string;
  token: string;
  /** The sign-in passkey (never used for a ballot). */
  loginVa: VirtualAuthenticator;
  loginCredentialId: string;
  /** Holds only this voter's voting passkeys. */
  votingVa: VirtualAuthenticator;
}

let licence = 1000;

/** A pine voter with a sign-in passkey, a session and (unless `status` says otherwise) a registration. */
export async function newVoter(
  h: VotingTiers,
  o: { status?: 'registered' | 'pending_review' | null; year?: number } = {},
): Promise<TestVoter> {
  const { pine, auth } = h;
  const { principalId, code } = await withTransaction(pine.pool, async (client) => {
    const p = await auth.createPrincipal(client, { role: 'voter' });
    const issued = await auth.issueEnrollmentCode(client, {
      principalId: p.principalId,
      purpose: 'initial',
    });
    return { principalId: p.principalId, code: issued.code };
  });
  const loginVa = new VirtualAuthenticator({ origin: ORIGIN });
  const options = PasskeyRegisterOptionsResponseSchema.parse(
    expectOk(await post(pine.app, '/passkeys/register/options', { enrollmentCode: code })),
  );
  const created = loginVa.createCredential(options.options as unknown as CreationOptions);
  expectOk(
    await post(pine.app, '/passkeys/register/verify', {
      challengeId: options.challengeId,
      response: created,
    }),
  );
  const token = await login(h, loginVa);
  const status = o.status === undefined ? 'registered' : o.status;
  if (status !== null) {
    licence++;
    await pine.pool.query(
      `INSERT INTO applications (id, county_id, status, reason, given_name, family_name,
         date_of_birth, address_line1, city, postal_code, licence_number, ssn4, status_token_hash,
         submitted_at, updated_at, decided_at, statewide_id, principal_id, registration_year)
       VALUES ($1, 'pine', $2, $3, 'Avery', 'Ashdown', '1970-01-01', '1 Maple St', 'Pine Falls',
         '12345', $4, '1234', $5, $6, $6, $6, $7, $8, $9)`,
      [
        randomUUID(),
        status,
        status === 'pending_review' ? 'same_name_and_dob' : null,
        `AU0${String(licence).padStart(7, '0')}`,
        Buffer.from(randomBytes(32)),
        h.clock.now(),
        `0123-4567-89AB-${String(licence).padStart(4, '0').slice(-4)}`,
        principalId,
        o.year ?? LEGACY_REGISTRATION_YEAR,
      ],
    );
  }
  return {
    principalId,
    token,
    loginVa,
    loginCredentialId: created.id,
    votingVa: new VirtualAuthenticator({ origin: ORIGIN }),
  };
}

export async function login(h: VotingTiers, va: VirtualAuthenticator): Promise<string> {
  const options = expectOk(await post(h.pine.app, '/login/options', {})) as {
    challengeId: string;
    options: RequestOptions;
  };
  const res = await post(h.pine.app, '/login/verify', {
    challengeId: options.challengeId,
    response: va.getAssertion(options.options),
  });
  return LoginVerifyResponseSchema.parse(expectOk(res)).token;
}

export async function myBallot(
  h: VotingTiers,
  voter: TestVoter,
  electionId: string = ELECTION,
): Promise<MyBallotResponse> {
  return MyBallotResponseSchema.parse(
    expectOk(await get(h.pine.app, `/me/ballot?election=${electionId}`, voter.token)),
  );
}

export async function votingKeyOptions(
  h: VotingTiers,
  voter: TestVoter,
  electionId: string = ELECTION,
): Promise<VotingKeyOptionsResponse> {
  return VotingKeyOptionsResponseSchema.parse(
    expectOk(await post(h.pine.app, '/me/voting-key/options', { electionId }, voter.token)),
  );
}

/** options -> the voter's voting authenticator -> verify; returns the raw verify answer. */
export async function createVotingKey(
  h: VotingTiers,
  voter: TestVoter,
  o: { electionId?: string; overrides?: CeremonyOverrides; token?: string } = {},
): Promise<{ res: LightMyRequestResponse; credentialId: string }> {
  const options = await votingKeyOptions(h, voter, o.electionId);
  const response = voter.votingVa.createCredential(
    options.options as unknown as CreationOptions,
    o.overrides,
  );
  const res = await post(
    h.pine.app,
    '/me/voting-key/verify',
    { challengeId: options.challengeId, response },
    o.token ?? voter.token,
  );
  return { res, credentialId: response.id };
}

/** A cast request exactly as the browser builds it, signed with the voter's voting key. */
/** The audit's spoil request for a ballot of `req` (never cast), signed by the voting key. */
export function makeSpoil(voter: TestVoter, req: CastRequestWire): SpoiledRequest {
  const tc = computeTrackingCode(req.ballot);
  const a = voter.votingVa.signChallenge(
    computeSpoilChallenge({ electionId: req.electionId, alias: req.alias, tc }),
    { credentialId: req.webauthn.credentialId, rpId: RP_ID },
  );
  return {
    electionId: req.electionId,
    countyId: req.countyId,
    alias: req.alias,
    ballot: req.ballot,
    tc: bytesToB64u(tc),
    webauthn: {
      credentialId: req.webauthn.credentialId,
      authenticatorData: a.response.authenticatorData,
      clientDataJSON: a.response.clientDataJSON,
      signature: a.response.signature,
    },
  };
}

export function makeCast(
  sim: ElectionSim,
  voter: TestVoter,
  o: { alias: string; seq: number; credentialId: string },
): CastRequestWire {
  const manifest = sim.manifestValue;
  const style = ballotStyleSpecFromManifest(manifest, 'pine');
  const { ballot } = encryptBallot({
    electionId: sim.electionId,
    jointKey: decodeNonIdentityPoint(manifest.jointKey),
    alias: o.alias,
    style,
    choices: Object.fromEntries(style.contests.map((c) => [c.contestId, [c.options[0]!]])),
  });
  const tc = computeTrackingCode(ballot);
  const a = voter.votingVa.signChallenge(
    computeCastChallenge({ electionId: sim.electionId, alias: o.alias, seq: o.seq, tc }),
    { credentialId: o.credentialId, rpId: RP_ID },
  );
  return {
    electionId: sim.electionId,
    countyId: 'pine',
    alias: o.alias,
    seq: o.seq,
    ballot,
    tc: bytesToB64u(tc),
    webauthn: {
      credentialId: o.credentialId,
      authenticatorData: a.response.authenticatorData,
      clientDataJSON: a.response.clientDataJSON,
      signature: a.response.signature,
    },
  };
}
