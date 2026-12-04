// Fixtures for the lifecycle tests (Phase 3 spec 16.2): a test config whose tier keys are fresh
// random identities, a simulated federal that signs lifecycle records and a manifest with
// @vs/crypto/election exactly as the real federal does, a stub federal HTTP server (node:http on
// 127.0.0.1:0) serving /elections and /elections/:id from a mutable fixture, and a follower
// TierContext on the state or county test database whose peerBaseUrl('federal') is the stub.
// Trustees are config.trustees (Phase 4a), and the manifest's contests are the ballot template
// with the optional options the simulated create request included.
// Only ever used against the throwaway cluster `npm test` starts.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { generateTrusteeKey, type TrusteeKeyPair } from '@vs/crypto/ballot';
import {
  buildElectionRecord,
  buildManifest,
  manifestHash,
  signElectionRecord,
  signManifest,
  type TaggedSigner,
} from '@vs/crypto/election';
import {
  calendarYear,
  getTier,
  listTiers,
  listTrustees,
  nextElectionState,
  stateRequiresManifest,
  type ElectionRecord,
  type ElectionState,
  type JurisdictionsConfig,
  type OptionLabelRef,
  type OptionRef,
  type SignedElectionRecord,
  type SignedManifest,
} from '@vs/shared';
import { superuserUrlFor, testDb, type TestDbKind } from '@vs/test-harness/env';
import {
  createBoardStore,
  createPeerClient,
  createTierContext,
  parseServerEnv,
  type ExtensionLogLevel,
  type Pool,
  type TierContext,
  type TierIdentity,
} from '../../src/index.js';
import { resetTestDatabase } from '../helpers/db.js';
import { randomIdentity, repoConfig, withPublicKeys } from '../helpers/fixtures.js';

export const ELECTION_ID = 'phase3-test';
export const T0 = Date.parse('2026-12-01T00:00:00.000Z');
export const OPENS_AT = '2026-12-01T00:00:00.000Z';
export const CLOSES_AT = '2026-12-08T00:00:00.000Z';

/** A random signing identity for every tier and the repo config with those public keys. */
export function testIdentities(): {
  cfg: JurisdictionsConfig;
  identities: Map<string, TierIdentity>;
} {
  const base = repoConfig();
  const identities = new Map<string, TierIdentity>();
  const keys: Record<string, string> = {};
  for (const t of listTiers(base)) {
    const id = randomIdentity(t.id, t.kind);
    identities.set(t.id, id);
    keys[t.id] = id.publicKeyB64u;
  }
  return { cfg: withPublicKeys(base, keys), identities };
}

export function identityOf(ids: Map<string, TierIdentity>, tierId: string): TierIdentity {
  const id = ids.get(tierId);
  if (!id) throw new Error(`no identity for ${tierId}`);
  return id;
}

/** One trustee key per configured trustee (config.trustees order) for one election. */
export function trusteeKeys(cfg: JurisdictionsConfig, electionId: string): TrusteeKeyPair[] {
  return listTrustees(cfg).map((t) => generateTrusteeKey(electionId, t.id));
}

/**
 * Federal as the followers see it: signed records (a hash chain) and a signed manifest, built with
 * the same helpers the real federal uses. Tests tamper with copies of what it produces.
 */
export class FederalSim {
  readonly records: SignedElectionRecord[] = [];
  manifest: SignedManifest | null = null;
  readonly trustees: TrusteeKeyPair[];
  /** The create request's optional options (ElectionDetail.includeOptional; finalize uses it). */
  includeOptional: OptionRef[] = [];
  /** Phase 5a: finalize a version 2 manifest (year, name, team names) instead of version 1. */
  v2: { year: number; title?: string; optionLabels?: OptionLabelRef[] } | null = null;

  constructor(
    readonly cfg: JurisdictionsConfig,
    readonly signer: TaggedSigner,
    readonly electionId: string = ELECTION_ID,
  ) {
    this.trustees = trusteeKeys(cfg, electionId);
  }

  get state(): ElectionState | null {
    return this.records.at(-1)?.record.to ?? null;
  }

  get manifestHash(): string | null {
    return this.manifest === null ? null : manifestHash(this.manifest.manifest);
  }

  /** The next record, unsigned (tests that forge a record start here). */
  nextRecord(overrides: Partial<{ at: string; manifestHash: string | null }> = {}): ElectionRecord {
    const prev = this.records.at(-1)?.record ?? null;
    const seq = (prev?.seq ?? 0) + 1;
    const next = nextElectionState(prev?.to ?? null);
    const needsManifest = next !== null && stateRequiresManifest(next);
    return buildElectionRecord({
      electionId: this.electionId,
      prev,
      at: overrides.at ?? new Date(T0 + seq * 60_000).toISOString(),
      manifestHash:
        overrides.manifestHash !== undefined
          ? overrides.manifestHash
          : needsManifest
            ? this.manifestHash
            : null,
    });
  }

  /** Signs and appends the next record. */
  step(): SignedElectionRecord {
    const signed = signElectionRecord(this.nextRecord(), this.signer);
    this.records.push(signed);
    return signed;
  }

  /** Steps until `state` is reached, finalizing the manifest in KEY_CEREMONY when needed. */
  advanceTo(state: ElectionState): this {
    while (this.state !== state) {
      if (this.state === 'KEY_CEREMONY' && this.manifest === null) this.finalize();
      this.step();
    }
    return this;
  }

  finalize(window: { opensAt?: string; closesAt?: string } = {}): SignedManifest {
    const manifest = buildManifest(this.cfg, {
      electionId: this.electionId,
      opensAt: window.opensAt ?? OPENS_AT,
      closesAt: window.closesAt ?? CLOSES_AT,
      trustees: this.trustees.map((t) => t.json),
      includeOptional: this.includeOptional,
      ...(this.v2 === null
        ? {}
        : {
            year: this.v2.year,
            ...(this.v2.title !== undefined ? { title: this.v2.title } : {}),
            ...(this.v2.optionLabels !== undefined ? { optionLabels: this.v2.optionLabels } : {}),
          }),
    });
    this.manifest = signManifest(manifest, this.signer);
    return this.manifest;
  }

  /** GET /elections/:id as federal answers it (a plain object tests may change). */
  detail(): Record<string, unknown> & { records: unknown[]; manifest: unknown } {
    const first = this.records[0];
    if (first === undefined) throw new Error('no record yet');
    const last = this.records.at(-1)!;
    return {
      electionId: this.electionId,
      title: this.v2?.title ?? this.cfg.ballotTemplate.title,
      includeOptional: structuredClone(this.includeOptional),
      state: last.record.to,
      createdAt: first.record.at,
      updatedAt: last.record.at,
      trustees: listTrustees(this.cfg).map((t) => {
        const k = this.trustees.find((x) => x.trusteeId === t.id);
        return { trusteeId: t.id, key: k?.json ?? null, uploadedAt: k ? first.record.at : null };
      }),
      manifest: this.manifest,
      manifestHash: this.manifestHash,
      records: structuredClone(this.records),
    };
  }
}

/** A copy of a record with fields changed, re-signed by `signer` (a validly signed forgery). */
export function resign(
  record: ElectionRecord,
  signer: TaggedSigner,
  changes: Partial<ElectionRecord> = {},
): SignedElectionRecord {
  return signElectionRecord({ ...record, ...changes }, signer);
}

/**
 * A stub federal: /elections and /elections/:id from `details`, /demo-year (Phase 5a) from
 * `yearRecords` (or `yearStatus` served as is), or `fail` as the HTTP status.
 */
export interface StubFederal {
  readonly port: number;
  /** The signed year records GET /demo-year lists (any shape: forged ones too). */
  yearRecords: unknown[];
  /** When set, GET /demo-year answers exactly this body. */
  yearStatus: unknown;
  /** Raw detail bodies by election id (any shape: forged and malformed ones too). */
  details: Map<string, unknown>;
  /** Override the summary state, e.g. CLOSED so followers fetch the detail. */
  forceState: string | null;
  /** Ids served at /elections/:id but left out of /elections (federal's list is bounded). */
  unlisted: Set<string>;
  /** Answer every request with this status. */
  fail: number | null;
  /** Paths requested, in order. */
  readonly calls: string[];
  close(): Promise<void>;
}

// Listed under the id it is served at (a detail for another election is served as asked).
function summaryOf(electionId: string, detail: unknown, forceState: string | null): unknown {
  const d = detail as Record<string, unknown>;
  return {
    electionId,
    state: forceState ?? d.state,
    manifestHash: d.manifestHash ?? null,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
}

export async function startStubFederal(): Promise<StubFederal> {
  const stub = {
    port: 0,
    yearRecords: [] as unknown[],
    yearStatus: undefined as unknown,
    details: new Map<string, unknown>(),
    forceState: null as string | null,
    unlisted: new Set<string>(),
    fail: null as number | null,
    calls: [] as string[],
    close: async (): Promise<void> => undefined,
  };
  const server: Server = createServer((req, res) => {
    const path = req.url ?? '/';
    stub.calls.push(path);
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (stub.fail !== null) return send(stub.fail, { error: 'unavailable' });
    if (path === '/demo-year') {
      if (stub.yearStatus !== undefined) return send(200, stub.yearStatus);
      const calendar = calendarYear(new Date());
      const years = stub.yearRecords
        .map((r) => (r as { record?: { year?: unknown } }).record?.year)
        .filter((y): y is number => typeof y === 'number');
      return send(200, {
        format: 'vs-demo-year-status/v1',
        tier: 'federal',
        enabled: true,
        calendarYear: calendar,
        currentYear: Math.max(calendar, ...years),
        records: stub.yearRecords,
      });
    }
    if (path === '/elections') {
      return send(200, {
        tier: 'federal',
        elections: [...stub.details.entries()]
          .filter(([id]) => !stub.unlisted.has(id))
          .map(([id, d]) => summaryOf(id, d, stub.forceState)),
      });
    }
    const m = /^\/elections\/([^/?]+)$/.exec(path);
    const detail = m ? stub.details.get(decodeURIComponent(m[1]!)) : undefined;
    if (detail === undefined) return send(404, { error: 'unknown_election' });
    return send(200, detail);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  stub.port = (server.address() as AddressInfo).port;
  stub.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return stub;
}

export interface LogLine {
  level: ExtensionLogLevel;
  message: string;
  data: Record<string, unknown> | undefined;
}

export interface Follower {
  ctx: TierContext;
  pool: Pool;
  logs: LogLine[];
  close(): Promise<void>;
}

/**
 * A follower on a freshly reset test database (common migrations): aurora on 'state', pine on
 * 'county'. federalPort: where peerBaseUrl('federal') points.
 */
export async function startFollower(input: {
  db: Extract<TestDbKind, 'state' | 'county'>;
  cfg: JurisdictionsConfig;
  identities: Map<string, TierIdentity>;
  federalPort: () => number;
  env?: Record<string, string>;
  now?: () => Date;
}): Promise<Follower> {
  const tierId = input.db === 'state' ? 'aurora' : 'pine';
  const pool = await resetTestDatabase(input.db);
  const identity = identityOf(input.identities, tierId);
  const logs: LogLine[] = [];
  const env = parseServerEnv({
    TIER_ID: tierId,
    DATABASE_URL: testDb(input.db).app,
    ELECTION_SYNC_ENABLED: 'false',
    PEER_TIMEOUT_MS: '2000',
    ...input.env,
  });
  const ctx = createTierContext({
    tier: getTier(input.cfg, tierId),
    jurisdictions: input.cfg,
    identity,
    pool,
    board: createBoardStore(identity),
    env,
    peerBaseUrl: (id) => {
      if (id !== input.cfg.federal.id) throw new Error(`no URL for peer ${id}`);
      return `http://127.0.0.1:${input.federalPort()}`;
    },
    now: input.now ?? ((): Date => new Date()),
    log: (level, message, data) => logs.push({ level, message, data }),
  });
  return { ctx, pool, logs, close: () => pool.end() };
}

/** A PeerClient for a follower context (signs as that tier, like ctx.peers). */
export function peersOf(ctx: TierContext, federalPort: () => number) {
  return createPeerClient({
    identity: ctx.identity,
    peerBaseUrl: () => `http://127.0.0.1:${federalPort()}`,
    timeoutMs: 2000,
  });
}

/** A superuser client on a test database, for assertions. */
export async function superClient(kind: TestDbKind): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: superuserUrlFor(testDb(kind).database) });
  await client.connect();
  return client;
}

/** The board as [entryType, to-or-null] pairs, in seq order. */
export async function boardSummary(q: Pool | pg.Client): Promise<[string, string | null][]> {
  const { rows } = await q.query<{ entry_type: string; to: string | null }>(
    "SELECT entry_type, body->>'to' AS to FROM board_entries ORDER BY seq",
  );
  return rows.map((r) => [r.entry_type, r.to]);
}

/** Row counts of the lifecycle tables plus the board. */
export async function lifecycleCounts(
  q: Pool | pg.Client,
): Promise<{ board: number; records: number; manifests: number; states: number }> {
  const { rows } = await q.query<{
    board: number;
    records: number;
    manifests: number;
    states: number;
  }>(
    `SELECT (SELECT count(*)::int FROM board_entries) AS board,
            (SELECT count(*)::int FROM election_records) AS records,
            (SELECT count(*)::int FROM election_manifests) AS manifests,
            (SELECT count(*)::int FROM election_state) AS states`,
  );
  return rows[0]!;
}

export function errorLogs(logs: readonly LogLine[]): LogLine[] {
  return logs.filter((l) => l.level === 'error');
}
