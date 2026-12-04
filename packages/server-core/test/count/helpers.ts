// Fixtures for the count tests (Phase 5b spec 10.2): a simulated federal (FederalSim, records 1-5
// and the manifest) with the trustees' secrets, counties' encrypted ballots with known choices and
// their sealed totals, a signed count basis built with the same rule federal applies, the trustees'
// decryption shares, federal's count view and every tier's reconcile summary as plain objects tests
// may tamper with, and a stub PeerClient answering per (tier, path). Followers run on the state or
// county test database (aurora or pine). Only ever used against the throwaway cluster `npm test`
// starts.
import { randomBytes } from 'node:crypto';
import {
  addCiphertexts,
  ciphertextFromJson,
  ciphertextToBytes,
  computeDecryptionShare,
  decodeNonIdentityPoint,
  encryptBallot,
  ZERO_CIPHERTEXT,
  type Ciphertext,
} from '@vs/crypto/ballot';
import {
  basisShareTargets,
  electionRecordHash,
  manifestHash as computeManifestHash,
  signCountBasis,
  type TaggedSigner,
} from '@vs/crypto/election';
import {
  bytesToB64u,
  computeActiveSetHash,
  computeSubmissionSetHash,
  computeTotalsHash,
  selectActiveRefs,
  totalsToJson,
  type BallotRef,
  type TotalsRow,
} from '@vs/crypto/ledger';
import {
  ballotStyleSpecFromManifest,
  COUNT_BASIS_FORMAT,
  COUNT_VIEW_FORMAT,
  decideCountyOutcome,
  RECONCILE_SUMMARY_FORMAT,
  stateOfCounty,
  stateRequiresManifest,
  type ContestCounts,
  type CountBasis,
  type CountBasisCounty,
  type CountTotals,
  type CountView,
  type DecryptionShareWire,
  type ElectionManifest,
  type ElectionRecord,
  type ElectionState,
  type JurisdictionsConfig,
  type ReconcileSummary,
  type SignedCountBasis,
  type SnapshotDigest,
  type TierKind,
  type TierObservation,
} from '@vs/shared';
import type { TestDbKind } from '@vs/test-harness/env';
import {
  withTransaction,
  type BoardStore,
  type PeerCallInput,
  type PeerClient,
  type PeerResult,
  type Pool,
  type TierIdentity,
} from '../../src/index.js';
import {
  applyElectionRecord,
  ELECTION_LOCK_KEY,
  readElectionHead,
  storeElectionManifest,
} from '../../src/lifecycle/index.js';
import { insertTestBallot, insertTotalsRow } from '../helpers/db.js';
import {
  FederalSim,
  identityOf,
  startFollower,
  testIdentities,
  type Follower,
} from '../lifecycle/helpers.js';

export const ELECTION = 'count-test';

// ---- ballots ----

export interface CountyData {
  countyId: string;
  refs: BallotRef[];
  rows: TotalsRow[];
  totals: CountTotals;
  /** The decrypted counts these ballots must give (ballot-style order). */
  expected: ContestCounts;
  ballots: number;
}

export type Pick = (i: number, contestIndex: number, options: readonly string[]) => string;
const defaultPick: Pick = (i, ci, options) => options[(i + ci) % options.length]!;

/** `n` encrypted ballots for `countyId`, their refs and their sealed totals rows. */
export function castCounty(
  manifest: ElectionManifest,
  countyId: string,
  n: number,
  pick: Pick = defaultPick,
): CountyData {
  const electionId = manifest.electionId;
  const style = ballotStyleSpecFromManifest(manifest, countyId);
  const jointKey = decodeNonIdentityPoint(manifest.jointKey);
  const sums = new Map<string, Ciphertext>();
  const counts = new Map<string, number>();
  for (const c of style.contests) for (const o of c.options) counts.set(`${c.contestId}/${o}`, 0);
  const refs: BallotRef[] = [];
  for (let i = 0; i < n; i++) {
    const choices: Record<string, string[]> = {};
    style.contests.forEach((c, ci) => {
      const option = pick(i, ci, c.options);
      choices[c.contestId] = [option];
      counts.set(`${c.contestId}/${option}`, (counts.get(`${c.contestId}/${option}`) ?? 0) + 1);
    });
    const alias = bytesToB64u(randomBytes(16));
    const { ballot } = encryptBallot({ electionId, jointKey, alias, style, choices });
    for (const contest of ballot.contests) {
      for (const sel of contest.selections) {
        const key = `${contest.contestId}/${sel.optionId}`;
        sums.set(key, addCiphertexts(sums.get(key) ?? ZERO_CIPHERTEXT, ciphertextFromJson(sel)));
      }
    }
    refs.push({ alias, seq: 1, tc: Uint8Array.from(randomBytes(32)) });
  }
  const rows: TotalsRow[] = [];
  for (const [key, ct] of sums) {
    const [contestId, optionId] = key.split('/') as [string, string];
    const bytes = ciphertextToBytes(ct);
    rows.push({ contestId, optionId, alpha: bytes.alpha, beta: bytes.beta, ballotCount: n });
  }
  const expected: ContestCounts = style.contests.map((c) => ({
    contestId: c.contestId,
    options: c.options.map((o) => ({
      optionId: o,
      count: n === 0 ? 0 : (counts.get(`${c.contestId}/${o}`) ?? 0),
    })),
  }));
  return {
    countyId,
    refs,
    rows,
    totals: totalsToJson(electionId, countyId, rows),
    expected,
    ballots: n,
  };
}

/** The five digest fields a tier holding exactly `data` reports. */
export function digestOf(electionId: string, data: CountyData): SnapshotDigest {
  return {
    ballotCount: selectActiveRefs(data.refs).length,
    submissionCount: data.refs.length,
    activeSetHash: bytesToB64u(computeActiveSetHash(electionId, data.countyId, data.refs)),
    submissionSetHash: bytesToB64u(computeSubmissionSetHash(electionId, data.countyId, data.refs)),
    totalsHash: bytesToB64u(computeTotalsHash(electionId, data.countyId, data.rows)),
  };
}

/** Stores `data`'s ballots (board entries + rows) and totals rows in a tier database. */
export async function loadCounty(
  pool: Pool,
  board: BoardStore,
  electionId: string,
  data: CountyData,
): Promise<void> {
  for (const ref of data.refs) {
    await insertTestBallot(pool, board, {
      electionId,
      countyId: data.countyId,
      alias: ref.alias,
      seq: ref.seq,
      tc: ref.tc,
    });
  }
  for (const row of data.rows) {
    await insertTotalsRow(pool, { electionId, countyId: data.countyId, ...row });
  }
}

// ---- the world ----

export interface CountWorld {
  cfg: JurisdictionsConfig;
  identities: Map<string, TierIdentity>;
  sim: FederalSim;
  federal: TaggedSigner;
  manifest: ElectionManifest;
  manifestHash: string;
  record5: ElectionRecord;
  record5Hash: string;
  /** The honest ballots of every county. */
  data: Map<string, CountyData>;
}

/** Federal at TALLYING (records 1-5) and honest ballots: pine 4, cedar 3, harbor 0 by default. */
export function makeWorld(ballots: Partial<Record<string, number>> = {}): CountWorld {
  const { cfg, identities } = testIdentities();
  const federal = identityOf(identities, 'federal');
  const sim = new FederalSim(cfg, federal, ELECTION).advanceTo('TALLYING');
  const manifest = sim.manifest!.manifest;
  const record5 = sim.records[4]!.record;
  const data = new Map<string, CountyData>();
  const n: Partial<Record<string, number>> = { pine: 4, cedar: 3, harbor: 0, ...ballots };
  for (const style of manifest.ballotStyles) {
    data.set(style.countyId, castCounty(manifest, style.countyId, n[style.countyId] ?? 0));
  }
  return {
    cfg,
    identities,
    sim,
    federal,
    manifest,
    manifestHash: computeManifestHash(manifest),
    record5,
    record5Hash: electionRecordHash(record5),
    data,
  };
}

export function countyData(world: CountWorld, countyId: string): CountyData {
  const d = world.data.get(countyId);
  if (d === undefined) throw new Error(`no data for ${countyId}`);
  return d;
}

// ---- the basis ----

export type ObsSpec = SnapshotDigest | 'unreachable' | 'not_closed';

export function observation(
  role: TierObservation['role'],
  tier: string,
  spec: ObsSpec,
): TierObservation {
  if (spec === 'unreachable') {
    return { role, tier, status: 'unreachable', digest: null, asOf: null, detail: 'timeout' };
  }
  if (spec === 'not_closed') {
    return { role, tier, status: 'not_closed', digest: null, asOf: null, detail: 'state:OPEN' };
  }
  return { role, tier, status: 'ok', digest: spec, asOf: '2026-12-01T06:00:00.000Z', detail: null };
}

/**
 * One basis county from the three observations, with the rule federal applies; `totals` are the
 * agreed totals (looked up by the agreed totals hash among `candidates`).
 */
export function basisCounty(
  world: CountWorld,
  countyId: string,
  specs: [ObsSpec, ObsSpec, ObsSpec],
  candidates: readonly CountyData[],
): CountBasisCounty {
  const stateId = stateOfCounty(world.cfg, countyId);
  const observations: CountBasisCounty['observations'] = [
    observation('county', countyId, specs[0]),
    observation('state', stateId, specs[1]),
    observation('federal', world.cfg.federal.id, specs[2]),
  ];
  const d = decideCountyOutcome(observations);
  if (d.outcome === 'withheld' || d.agreed === null) {
    return {
      countyId,
      observations,
      outcome: 'withheld',
      oddTier: null,
      reason: d.reason ?? 'no_majority',
      agreed: null,
      totals: null,
    };
  }
  const agreed = d.agreed;
  const source = candidates.find(
    (c) => digestOf(world.manifest.electionId, c).totalsHash === agreed.totalsHash,
  );
  if (source === undefined) throw new Error(`no candidate totals for ${countyId}`);
  return {
    countyId,
    observations,
    outcome: d.outcome,
    oddTier: d.oddTier,
    reason: null,
    agreed,
    totals: source.totals,
  };
}

/** The honest basis: every tier of every county holds the world's data (all agreed). */
export function honestCounties(world: CountWorld): CountBasisCounty[] {
  return world.manifest.ballotStyles.map((s) => {
    const data = countyData(world, s.countyId);
    const d = digestOf(ELECTION, data);
    return basisCounty(world, s.countyId, [d, d, d], [data]);
  });
}

export function buildBasis(world: CountWorld, counties: CountBasisCounty[]): CountBasis {
  return {
    format: COUNT_BASIS_FORMAT,
    electionId: ELECTION,
    manifestHash: world.manifestHash,
    tallyingRecordHash: world.record5Hash,
    at: world.record5.at,
    counties,
  };
}

export function signBasis(
  world: CountWorld,
  basis: CountBasis,
  signer?: TaggedSigner,
): SignedCountBasis {
  return signCountBasis(basis, signer ?? world.federal);
}

// ---- shares and the count view ----

/** Every trustee's shares for every target of the basis (manifest trustee order). */
export function trusteeShares(
  world: CountWorld,
  basis: CountBasis,
): Map<string, DecryptionShareWire[]> {
  const jointKey = decodeNonIdentityPoint(world.manifest.jointKey);
  const out = new Map<string, DecryptionShareWire[]>();
  for (const t of world.sim.trustees) {
    out.set(
      t.trusteeId,
      basisShareTargets(basis).map((target) =>
        computeDecryptionShare({
          electionId: ELECTION,
          jointKey,
          trusteeId: t.trusteeId,
          secret: t.secret,
          countyId: target.countyId,
          contestId: target.contestId,
          optionId: target.optionId,
          ciphertext: target.ciphertext,
        }),
      ),
    );
  }
  return out;
}

/** Federal's GET /elections/:id/count as a plain object (shares only for the given trustees). */
export function countView(
  world: CountWorld,
  signed: SignedCountBasis | null,
  basisHash: string | null,
  shares: ReadonlyMap<string, DecryptionShareWire[]> | null,
  state: ElectionState = 'TALLYING',
): CountView {
  return {
    format: COUNT_VIEW_FORMAT,
    electionId: ELECTION,
    state,
    basis: signed,
    basisHash: signed === null ? null : basisHash,
    basisBoardSeq: signed === null ? null : 7,
    trustees: world.manifest.trustees.map((t, i) => {
      const mine = signed === null ? undefined : shares?.get(t.trusteeId);
      return mine === undefined
        ? { trusteeId: t.trusteeId, shares: null, uploadedAt: null, boardSeq: null }
        : {
            trusteeId: t.trusteeId,
            shares: mine,
            uploadedAt: '2026-12-01T07:00:00.000Z',
            boardSeq: 8 + i,
          };
    }),
    refusals: [],
  };
}

/** A tier's GET /reconcile/summary for the given counties and digests. */
export function summaryOf(
  tierId: string,
  kind: TierKind,
  entries: readonly [string, SnapshotDigest][],
): ReconcileSummary {
  return {
    format: RECONCILE_SUMMARY_FORMAT,
    tier: tierId,
    kind,
    electionId: ELECTION,
    asOf: '2026-12-01T06:30:00.000Z',
    counties: entries.map(([countyId, d]) => ({
      snapshot: {
        tier: tierId,
        electionId: ELECTION,
        countyId,
        ...d,
        asOf: '2026-12-01T06:30:00.000Z',
      },
      rosterAliases: d.ballotCount,
    })),
  };
}

/** Honest summaries of federal, aurora, pine, cedar, borealis and harbor. */
export function honestSummaries(world: CountWorld): Map<string, ReconcileSummary> {
  const d = (c: string): [string, SnapshotDigest] => [c, digestOf(ELECTION, countyData(world, c))];
  return new Map([
    ['federal', summaryOf('federal', 'federal', [d('pine'), d('cedar'), d('harbor')])],
    ['aurora', summaryOf('aurora', 'state', [d('pine'), d('cedar')])],
    ['borealis', summaryOf('borealis', 'state', [d('harbor')])],
    ['pine', summaryOf('pine', 'county', [d('pine')])],
    ['cedar', summaryOf('cedar', 'county', [d('cedar')])],
    ['harbor', summaryOf('harbor', 'county', [d('harbor')])],
  ]);
}

// ---- a stub PeerClient ----

export type StubAnswer = { status: number; body: unknown } | 'timeout' | 'network';

/** Answers peers.call by `${tierId} ${path}` (exact path with query); unknown paths are 404. */
export class StubPeers implements PeerClient {
  readonly answers = new Map<string, StubAnswer | (() => StubAnswer)>();
  readonly calls: string[] = [];

  set(tierId: string, path: string, answer: StubAnswer | (() => StubAnswer)): void {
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
          ? found()
          : found;
    if (answer === 'timeout' || answer === 'network') {
      return {
        ok: false,
        kind: answer,
        status: null,
        errorCode: null,
        message: `${peerId}: ${answer}`,
      };
    }
    if (!(input.okStatuses ?? [200, 201]).includes(answer.status)) {
      return {
        ok: false,
        kind: 'http',
        status: answer.status,
        errorCode: null,
        message: `${peerId}: HTTP ${answer.status}`,
      };
    }
    // A round trip through JSON, like the wire.
    const parsed = input.schema.safeParse(JSON.parse(JSON.stringify(answer.body)));
    if (!parsed.success) {
      return {
        ok: false,
        kind: 'bad_response',
        status: answer.status,
        errorCode: null,
        message: `${peerId}: unexpected response shape`,
      };
    }
    return { ok: true, status: answer.status, body: parsed.data };
  }
}

export const countPath = `/elections/${ELECTION}/count`;
export const summaryPath = `/reconcile/summary?election=${ELECTION}`;

/** Stub federal (count view + summary) and every follower's summary, honest by default. */
export function stubWorld(
  world: CountWorld,
  view: CountView,
  summaries: Map<string, ReconcileSummary> = honestSummaries(world),
): StubPeers {
  const peers = new StubPeers();
  peers.set('federal', countPath, { status: 200, body: view });
  for (const [tierId, summary] of summaries) {
    peers.set(tierId, summaryPath, { status: 200, body: summary });
  }
  return peers;
}

// ---- followers ----

/** Applies the sim's records (and its manifest where needed) to a tier database. */
export async function applyRecords(pool: Pool, board: BoardStore, sim: FederalSim): Promise<void> {
  await withTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [ELECTION_LOCK_KEY]);
    const head = await readElectionHead(client, sim.electionId);
    let manifestStored = head?.manifest != null;
    const from = head?.last?.seq ?? 0;
    for (const signed of sim.records) {
      if (signed.record.seq <= from) continue;
      if (!manifestStored && stateRequiresManifest(signed.record.to)) {
        await storeElectionManifest(client, board, {
          signed: sim.manifest!,
          manifestHash: computeManifestHash(sim.manifest!.manifest),
          storedAt: new Date(),
        });
        manifestStored = true;
      }
      await applyElectionRecord(client, board, {
        signed,
        recordHash: electionRecordHash(signed.record),
        appliedAt: new Date(),
      });
    }
  });
}

/**
 * A follower (aurora on 'state', pine on 'county') at TALLYING holding the world's honest data
 * for its scope (or `data` instead, per county).
 */
export async function startCountFollower(
  world: CountWorld,
  db: Extract<TestDbKind, 'state' | 'county'>,
  data: Partial<Record<string, CountyData>> = {},
): Promise<Follower> {
  const follower = await startFollower({
    db,
    cfg: world.cfg,
    identities: world.identities,
    federalPort: () => 1,
  });
  // Up to CLOSED first (ballots arrive while OPEN), then record 5.
  const five = world.sim.records.splice(4);
  await applyRecords(follower.pool, follower.ctx.board, world.sim);
  for (const countyId of follower.ctx.tier.scope) {
    await loadCounty(
      follower.pool,
      follower.ctx.board,
      ELECTION,
      data[countyId] ?? countyData(world, countyId),
    );
  }
  world.sim.records.push(...five);
  await applyRecords(follower.pool, follower.ctx.board, world.sim);
  return follower;
}
