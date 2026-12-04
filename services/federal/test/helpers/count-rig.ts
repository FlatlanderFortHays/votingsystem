// The federal count rig (Phase 5b spec 10.2): the federal app (election routes + the count
// extension) on the freshly migrated federal test database with a stub PeerClient standing in for
// every state and county, a controllable clock, captured logs, a fake admin session (as in
// elections-rig.ts), and helpers to drive an election to CLOSED through the real admin routes with
// real trustee keys, put known encrypted ballots and their sealed totals into federal's database,
// answer as honest (or not) followers, compute trustees' decryption share files and sign followers'
// result entries. Only ever used against the throwaway cluster `npm test` starts.
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import pg from 'pg';
import {
  addCiphertexts,
  ciphertextFromJson,
  ciphertextToBytes,
  computeDecryptionShare,
  decodeNonIdentityPoint,
  encryptBallot,
  generateTrusteeKey,
  ZERO_CIPHERTEXT,
  type Ciphertext,
  type TrusteeKeyPair,
} from '@vs/crypto/ballot';
import { basisShareTargets } from '@vs/crypto/election';
import {
  bytesToB64u,
  computeActiveSetHash,
  computeEntryHash,
  computeSubmissionSetHash,
  computeTotalsHash,
  selectActiveRefs,
  SIG_TAGS,
  totalsToJson,
  type BallotRef,
  type TotalsRow,
} from '@vs/crypto/ledger';
import {
  buildTierApp,
  createBoardStore,
  createPool,
  createTierContext,
  parseServerEnv,
  runMigrations,
  withTransaction,
  type PeerCallInput,
  type PeerClient,
  type PeerResult,
  type Pool,
  type TierContext,
  type TierIdentity,
} from '@vs/server-core';
import { createCountExtension, type CountExtension } from '@vs/server-core/count';
import {
  ballotStyleSpecFromManifest,
  ElectionDetailSchema,
  getTier,
  listTiers,
  listTrustees,
  RECONCILE_SUMMARY_FORMAT,
  RESULT_FORMAT,
  RESULTS_FORMAT,
  TRUSTEE_SHARES_FORMAT,
  type ContestCounts,
  type CountBasis,
  type CountTotals,
  type ElectionDetail,
  type ElectionManifest,
  type JurisdictionsConfig,
  type ReconcileSummary,
  type ResultBody,
  type SignedElectionRecord,
  type SnapshotDigest,
  type TierElectionStatus,
  type TierKind,
  type TierResults,
  type TrusteeSharesFile,
} from '@vs/shared';
import { superuserUrlFor, testDb } from '@vs/test-harness/env';
import { createFederalElectionExtension } from '../../src/extension.js';
import { FEDERAL_MIGRATION_DIRS } from '../../src/migrations.js';
import { fakeAuth, testIdentities, type LogLine } from './elections-rig.js';

export const T0 = Date.parse('2026-12-01T12:00:00.000Z');
const DAY = 86_400_000;

// ---- a stub PeerClient ----

export type StubAnswer = { status: number; body: unknown } | 'timeout' | 'network';
type Answer = StubAnswer | (() => StubAnswer | Promise<StubAnswer>);

/** Answers peers.call by `${tierId} ${path}`; anything unknown is 404. */
export class StubPeers implements PeerClient {
  readonly answers = new Map<string, Answer>();
  readonly calls: string[] = [];

  set(tierId: string, path: string, answer: Answer): void {
    this.answers.set(`${tierId} ${path}`, answer);
  }

  async call<T>(peerId: string, input: PeerCallInput<T>): Promise<PeerResult<T>> {
    const key = `${peerId} ${input.path}`;
    this.calls.push(key);
    const found = this.answers.get(key);
    const answer: StubAnswer =
      found === undefined
        ? { status: 404, body: { error: 'not_found' } }
        : typeof found === 'function'
          ? await found()
          : found;
    if (answer === 'timeout' || answer === 'network') {
      return { ok: false, kind: answer, status: null, errorCode: null, message: answer };
    }
    if (!(input.okStatuses ?? [200, 201]).includes(answer.status)) {
      return { ok: false, kind: 'http', status: answer.status, errorCode: null, message: 'http' };
    }
    const parsed = input.schema.safeParse(JSON.parse(JSON.stringify(answer.body)));
    if (!parsed.success) {
      return {
        ok: false,
        kind: 'bad_response',
        status: answer.status,
        errorCode: null,
        message: 'shape',
      };
    }
    return { ok: true, status: answer.status, body: parsed.data };
  }
}

// ---- ballots ----

export interface CountyData {
  countyId: string;
  refs: BallotRef[];
  rows: TotalsRow[];
  totals: CountTotals;
  expected: ContestCounts;
  ballots: number;
}

/** `n` encrypted ballots for `countyId` (ballot i picks option (i + shift + contest) mod n). */
export function castCounty(
  manifest: ElectionManifest,
  countyId: string,
  n: number,
  shift = 0,
): CountyData {
  const style = ballotStyleSpecFromManifest(manifest, countyId);
  const jointKey = decodeNonIdentityPoint(manifest.jointKey);
  const sums = new Map<string, Ciphertext>();
  const counts = new Map<string, number>();
  const refs: BallotRef[] = [];
  for (let i = 0; i < n; i++) {
    const choices: Record<string, string[]> = {};
    style.contests.forEach((c, ci) => {
      const o = c.options[(i + shift + ci) % c.options.length]!;
      choices[c.contestId] = [o];
      counts.set(`${c.contestId}/${o}`, (counts.get(`${c.contestId}/${o}`) ?? 0) + 1);
    });
    const alias = bytesToB64u(randomBytes(16));
    const { ballot } = encryptBallot({
      electionId: manifest.electionId,
      jointKey,
      alias,
      style,
      choices,
    });
    for (const contest of ballot.contests) {
      for (const sel of contest.selections) {
        const key = `${contest.contestId}/${sel.optionId}`;
        sums.set(key, addCiphertexts(sums.get(key) ?? ZERO_CIPHERTEXT, ciphertextFromJson(sel)));
      }
    }
    refs.push({ alias, seq: 1, tc: Uint8Array.from(randomBytes(32)) });
  }
  const rows: TotalsRow[] = [...sums].map(([key, ct]) => {
    const [contestId, optionId] = key.split('/') as [string, string];
    const b = ciphertextToBytes(ct);
    return { contestId, optionId, alpha: b.alpha, beta: b.beta, ballotCount: n };
  });
  return {
    countyId,
    refs,
    rows,
    totals: totalsToJson(manifest.electionId, countyId, rows),
    expected: style.contests.map((c) => ({
      contestId: c.contestId,
      options: c.options.map((o) => ({
        optionId: o,
        count: counts.get(`${c.contestId}/${o}`) ?? 0,
      })),
    })),
    ballots: n,
  };
}

export function digestOf(electionId: string, d: CountyData): SnapshotDigest {
  return {
    ballotCount: selectActiveRefs(d.refs).length,
    submissionCount: d.refs.length,
    activeSetHash: bytesToB64u(computeActiveSetHash(electionId, d.countyId, d.refs)),
    submissionSetHash: bytesToB64u(computeSubmissionSetHash(electionId, d.countyId, d.refs)),
    totalsHash: bytesToB64u(computeTotalsHash(electionId, d.countyId, d.rows)),
  };
}

/** Federal's ballots and totals for one county, as intake would have stored them. */
export async function loadCounty(
  pool: Pool,
  ctx: TierContext,
  electionId: string,
  d: CountyData,
): Promise<void> {
  await withTransaction(pool, async (client) => {
    for (const ref of d.refs) {
      const entry = await ctx.board.append(client, 'ballot_cast', {
        electionId,
        countyId: d.countyId,
        alias: ref.alias,
        seq: ref.seq,
        tc: bytesToB64u(ref.tc),
      });
      await client.query(
        `INSERT INTO ballots (election_id, county_id, alias, seq, tc, request, board_seq)
         VALUES ($1, $2, $3, $4, $5, '{"test": true}'::jsonb, $6)`,
        [electionId, d.countyId, ref.alias, ref.seq, Buffer.from(ref.tc), entry.seq],
      );
    }
    for (const r of d.rows) {
      await client.query(
        `INSERT INTO totals (election_id, county_id, contest_id, option_id, alpha, beta, ballot_count)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          electionId,
          d.countyId,
          r.contestId,
          r.optionId,
          Buffer.from(r.alpha),
          Buffer.from(r.beta),
          r.ballotCount,
        ],
      );
    }
  });
}

// ---- the rig ----

export interface ClosedElection {
  id: string;
  detail: ElectionDetail;
  manifest: ElectionManifest;
  manifestHash: string;
  record4: SignedElectionRecord;
  keys: TrusteeKeyPair[];
  /** The honest ballots of every county (what the followers hold unless a test says otherwise). */
  data: Map<string, CountyData>;
}

export interface CountRig {
  cfg: JurisdictionsConfig;
  identities: Map<string, TierIdentity>;
  ctx: TierContext;
  app: FastifyInstance;
  pool: Pool;
  db: pg.Client;
  logs: LogLine[];
  clock: { ms: number };
  peers: StubPeers;
  count: CountExtension;
  authorization: string;
  principalId: string;
  inject(
    method: 'GET' | 'POST',
    url: string,
    options?: { authorization?: string | null; body?: unknown },
  ): Promise<LightMyRequestResponse>;
  /** Create .. close through the admin routes; federal's database holds `federalData` or the honest data. */
  closedElection(
    id: string,
    ballots: Partial<Record<string, number>>,
    federalData?: (honest: CountyData, manifest: ElectionManifest) => CountyData,
  ): Promise<ClosedElection>;
  /** Every state and county answers as an honest, CLOSED follower holding `el.data`. */
  honestFollowers(el: ClosedElection): void;
  /** One follower's GET /reconcile/summary over `data` for the counties given. */
  serveSummary(el: ClosedElection, tierId: string, data: readonly CountyData[]): void;
  /** One trustee's shares file for the basis. */
  sharesFile(
    el: ClosedElection,
    trusteeId: string,
    basis: CountBasis,
    basisHash: string,
  ): TrusteeSharesFile;
  /** A tier's GET /results with `bodies` as validly signed result entries (by `signer`). */
  tierResults(
    el: ClosedElection,
    tierId: string,
    basisHash: string | null,
    bodies: ResultBody[],
    o?: { signer?: TierIdentity; status?: 'none' | 'accepted' | 'refused'; reason?: string },
  ): TierResults;
  close(): Promise<void>;
}

export async function startCountRig(
  options: { env?: Record<string, string> } = {},
): Promise<CountRig> {
  const { cfg, identities } = testIdentities();
  const federal = identities.get('federal')!;
  const owner = new pg.Client({ connectionString: testDb('federal').owner });
  await owner.connect();
  try {
    await owner.query('DROP SCHEMA public CASCADE');
    await owner.query('CREATE SCHEMA public');
  } finally {
    await owner.end();
  }
  const ownerPool = createPool(testDb('federal').owner, 1);
  try {
    await runMigrations(ownerPool, { dirs: FEDERAL_MIGRATION_DIRS });
  } finally {
    await ownerPool.end();
  }
  const env = parseServerEnv({
    TIER_ID: 'federal',
    DATABASE_URL: testDb('federal').app,
    RATE_LIMIT_MULTIPLIER: '100',
    ELECTION_SYNC_ENABLED: 'false',
    ...options.env,
  });
  const pool = createPool(env.databaseUrl, 3);
  const tier = getTier(cfg, 'federal');
  const logs: LogLine[] = [];
  const clock = { ms: T0 };
  const ctx = createTierContext({
    tier,
    jurisdictions: cfg,
    identity: federal,
    pool,
    board: createBoardStore(federal),
    env,
    now: () => new Date(clock.ms),
    log: (level, message, data) => logs.push({ level, message, data }),
  });
  const peers = new StubPeers();
  const count = createCountExtension(ctx, { peers });
  const app = buildTierApp({
    tier,
    jurisdictions: cfg,
    identity: federal,
    pool,
    board: ctx.board,
    reconciler: null,
    logger: false,
    extensions: [
      createFederalElectionExtension(ctx, { auth: fakeAuth(tier.id), count, peers }),
      count,
    ],
    env,
    now: () => new Date(clock.ms),
  });
  await app.ready();
  const db = new pg.Client({ connectionString: superuserUrlFor(testDb('federal').database) });
  await db.connect();
  const principalId = randomUUID();
  await pool.query(
    'INSERT INTO principals (id, role, county_id, user_handle, label) VALUES ($1, $2, $3, $4, $5)',
    [principalId, 'admin', 'federal', randomBytes(32), `federal-admin-${principalId.slice(0, 8)}`],
  );
  const authorization = `Bearer fake-admin-${principalId}`;

  const inject: CountRig['inject'] = (method, url, o = {}) => {
    const headers: Record<string, string> = {};
    const auth = o.authorization === undefined ? authorization : o.authorization;
    if (auth !== null) headers.authorization = auth;
    return app.inject({
      method,
      url,
      headers,
      ...(o.body !== undefined ? { payload: o.body as Record<string, unknown> } : {}),
    });
  };
  const ok = async (res: Promise<LightMyRequestResponse>): Promise<ElectionDetail> => {
    const r = await res;
    if (r.statusCode >= 300) throw new Error(`${r.statusCode} ${r.body}`);
    return ElectionDetailSchema.parse(r.json());
  };
  const elections = new Map<string, ClosedElection>();

  const rig: CountRig = {
    cfg,
    identities,
    ctx,
    app,
    pool,
    db,
    logs,
    clock,
    peers,
    count,
    authorization,
    principalId,
    inject,
    async closedElection(id, ballots, federalData) {
      await ok(inject('POST', '/elections', { body: { electionId: id } }));
      await ok(inject('POST', `/elections/${id}/start-ceremony`, { body: {} }));
      const keys = listTrustees(cfg).map((t) => generateTrusteeKey(id, t.id));
      for (const k of keys) await ok(inject('POST', `/elections/${id}/trustees`, { body: k.json }));
      await ok(
        inject('POST', `/elections/${id}/finalize`, {
          body: {
            opensAt: new Date(clock.ms).toISOString(),
            closesAt: new Date(clock.ms + 7 * DAY).toISOString(),
          },
        }),
      );
      const open = await ok(inject('POST', `/elections/${id}/open`, { body: {} }));
      const manifest = open.manifest!.manifest;
      const data = new Map<string, CountyData>();
      for (const style of manifest.ballotStyles) {
        const honest = castCounty(manifest, style.countyId, ballots[style.countyId] ?? 0);
        data.set(style.countyId, honest);
        await loadCounty(pool, ctx, id, federalData ? federalData(honest, manifest) : honest);
      }
      clock.ms += 60_000;
      const detail = await ok(
        inject('POST', `/elections/${id}/close`, { body: { confirm: true } }),
      );
      clock.ms += 60_000;
      const el: ClosedElection = {
        id,
        detail,
        manifest,
        manifestHash: detail.manifestHash!,
        record4: detail.records[3]!,
        keys,
        data,
      };
      elections.set(id, el);
      return el;
    },
    honestFollowers(el) {
      for (const t of listTiers(cfg)) {
        if (t.kind === 'federal') continue;
        const status: TierElectionStatus = {
          tier: t.id,
          electionId: el.id,
          state: 'CLOSED',
          manifestHash: el.manifestHash,
          lastRecord: el.record4,
          lastRecordBoardSeq: 9,
          updatedAt: new Date(clock.ms).toISOString(),
        };
        peers.set(t.id, `/election-status/${el.id}`, { status: 200, body: status });
        rig.serveSummary(
          el,
          t.id,
          t.scope.map((c) => el.data.get(c)!),
        );
      }
    },
    serveSummary(el, tierId, data) {
      const t = getTier(cfg, tierId);
      const summary: ReconcileSummary = {
        format: RECONCILE_SUMMARY_FORMAT,
        tier: tierId,
        kind: t.kind as TierKind,
        electionId: el.id,
        asOf: new Date(clock.ms).toISOString(),
        counties: data.map((d) => ({
          snapshot: {
            tier: tierId,
            electionId: el.id,
            countyId: d.countyId,
            ...digestOf(el.id, d),
            asOf: new Date(clock.ms).toISOString(),
          },
          rosterAliases: d.ballots,
        })),
      };
      peers.set(tierId, `/reconcile/summary?election=${el.id}`, { status: 200, body: summary });
    },
    sharesFile(el, trusteeId, basis, basisHash) {
      const key = el.keys.find((k) => k.trusteeId === trusteeId)!;
      const jointKey = decodeNonIdentityPoint(el.manifest.jointKey);
      return {
        format: TRUSTEE_SHARES_FORMAT,
        electionId: el.id,
        trusteeId,
        basisHash,
        shares: basisShareTargets(basis).map((t) =>
          computeDecryptionShare({
            electionId: el.id,
            jointKey,
            trusteeId,
            secret: key.secret,
            countyId: t.countyId,
            contestId: t.contestId,
            optionId: t.optionId,
            ciphertext: t.ciphertext,
          }),
        ),
        createdAt: new Date(clock.ms).toISOString(),
      };
    },
    tierResults(el, tierId, basisHash, bodies, o = {}) {
      const t = getTier(cfg, tierId);
      const signer = o.signer ?? identities.get(tierId)!;
      let prevHash: Uint8Array = randomBytes(32);
      const results = bodies.map((body, i) => {
        const seq = 100 + i;
        const entryHash = computeEntryHash({ prevHash, seq, entryType: 'result', body });
        const sig = signer.sign(SIG_TAGS.boardEntry, entryHash);
        const wire = {
          seq,
          prevHash: bytesToB64u(prevHash),
          entryType: 'result' as const,
          body,
          entryHash: bytesToB64u(entryHash),
          sig: bytesToB64u(sig),
          createdAt: new Date(clock.ms).toISOString(),
        };
        prevHash = entryHash;
        return wire;
      });
      const status = o.status ?? (basisHash === null ? 'none' : 'accepted');
      return {
        format: RESULTS_FORMAT,
        tier: tierId,
        kind: t.kind,
        electionId: el.id,
        state: 'TALLYING',
        basis:
          status === 'none'
            ? { status, basisHash: null, reason: null, detail: null, checks: [] }
            : status === 'accepted'
              ? { status, basisHash, reason: null, detail: null, checks: [] }
              : {
                  status,
                  basisHash,
                  reason: o.reason ?? 'basis_misstates_self',
                  detail: null,
                  checks: [],
                },
        shares: [],
        results,
      };
    },
    async close() {
      await app.close();
      await pool.end();
      await db.end();
    },
  };
  return rig;
}

/** A counted result body for a county (its numbers given). */
export function countedBody(
  electionId: string,
  tierId: string,
  basisHash: string,
  countyId: string,
  totalsHash: string,
  ballotCount: number,
  contests: ContestCounts,
): ResultBody {
  return {
    format: RESULT_FORMAT,
    electionId,
    countyId,
    tier: tierId,
    basisHash,
    status: 'counted',
    totalsHash,
    ballotCount,
    contests,
    reason: null,
  };
}
