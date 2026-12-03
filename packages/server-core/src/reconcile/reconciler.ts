// The reconciler loop (DESIGN 11.2): every tier compares itself with the other two tiers that hold
// each county in its scope, and records a persisting difference as an alert on its own board.
// Each run also re-checks a slice of its own ballot rows against their tracking codes (S03).
import { bytesToB64u } from '@vs/crypto/ledger';
import {
  BallotRefWireSchema,
  getTier,
  peersForCounty,
  ReconcileSnapshotSchema,
  ReconcileTcListSchema,
  type AlertBody,
  type BallotRefWire,
  type JurisdictionsConfig,
  type PairState,
  type PairStatus,
  type PeerFailureReason,
  type ReconcileSnapshot,
  type ReconcileTcList,
} from '@vs/shared';
import type { z } from 'zod';
import { alertDedupKey, recordAlert, type AlertDraft } from '../alerts.js';
import type { BoardStore } from '../board.js';
import type { Pool } from '../db.js';
import { recordStoredBallotInvalid, sweepStoredBallots } from '../voting/stored.js';
import { diffBallotRefs } from './diff.js';
import {
  computeReconcileSnapshot,
  computeReconcileTcList,
  listKnownElections,
  snapshotDigest,
  snapshotsMatch,
} from './snapshot.js';

export interface ReconcilerOptions {
  tierId: string;
  jurisdictions: JurisdictionsConfig;
  pool: Pool;
  board: BoardStore;
  peerBaseUrl: (tierId: string) => string; // no trailing slash
  fetch?: typeof fetch;
  now?: () => Date;
  intervalMs?: number;
  graceMs?: number;
  peerTimeoutMs?: number;
  // A pair that cannot be compared for this long (an outage, or a peer that keeps failing now and
  // then) is recorded as a peer_unreachable alert. Default 5 minutes.
  unreachableMs?: number;
  // Most persisting differences recorded one by one per pair and mismatch episode; beyond that a
  // single diff_overflow alert is recorded. Default 100.
  maxItemAlerts?: number;
  // Largest peer response body read. Default 16 MiB.
  maxResponseBytes?: number;
  // Own ballot rows re-verified per run (their stored request must still hash to their tc,
  // THREAT_MODEL S03); the sweep continues where the last run stopped and wraps around. Default
  // 200; 0 turns the sweep off.
  ownRowsPerRun?: number;
  log?: (level: 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>) => void;
}

export interface ReconcileRunReport {
  startedAt: string;
  pairs: PairStatus[];
  alertsCreated: AlertBody[];
  errors: string[];
}

type FetchResult<T> = { ok: true; value: T } | { ok: false; detail: PeerFailureReason };

type PairBase = { electionId: string; countyId: string; observer: string; peer: string };

// One outage of a pair: from its first failed comparison until the pair has been comparable again
// for a full grace period.
interface Outage {
  since: number; // our clock
  badResponseSince: number | null; // start of the current streak of bad_response failures
  recorded: boolean;
}

interface PairTrack {
  // Grace key -> first time (on our own clock) a run's diff contained the item.
  pending: Map<string, number>;
  // Grace keys recorded (or found already recorded) during the current mismatch episode.
  recorded: Set<string>;
  itemAlerts: number; // individual difference alerts recorded in this episode
  outage: Outage | null;
  reachableSince: number | null; // start of the current streak of successful comparisons
  alertsCreated: number; // alerts this process created for the pair
}

const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const OVERFLOW_KEY = 'pair|diff_overflow';

// Ballots this tier holds come first: a lying peer can invent "missing" ballots, but cannot push a
// ballot only this tier holds out of the individually recorded set.
const KIND_PRIORITY: Record<AlertDraft['kind'], number> = {
  extra_ballot: 0,
  conflicting_ballot: 1,
  missing_ballot: 2,
  totals_mismatch: 3,
  snapshot_mismatch: 3,
  peer_unreachable: 4,
  diff_overflow: 4,
  equivocation: 4,
  confirmation_mismatch: 4,
  stored_ballot_invalid: 4,
};

function pairKey(electionId: string, countyId: string, peer: string): string {
  return `${electionId}|${countyId}|${peer}`;
}

// The grace timer and the in-process "already recorded" check follow one problem. A ballot item is
// identified by its full content. A pair-level item (totals or snapshot mismatch) is identified by
// its kind alone: its hashes change with every ballot cast while the problem persists, and keying
// on them would restart the grace period on every ballot and record a fresh alert after each quiet
// spell. The recorded body still carries the hashes as evidence.
function graceKey(item: AlertDraft): string {
  if (item.kind === 'totals_mismatch' || item.kind === 'snapshot_mismatch') {
    return `pair|${item.kind}`;
  }
  return alertDedupKey(item);
}

// Ids are lower-case ASCII, so code-unit order is byte order; no locale collation involved.
function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Reads at most `max` bytes of a response body; null if it is larger.
async function readBounded(res: Response, max: number): Promise<Uint8Array | null> {
  const declared = res.headers.get('content-length');
  if (declared !== null && Number(declared) > max) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  if (res.body === null) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export class Reconciler {
  private readonly tierId: string;
  private readonly cfg: JurisdictionsConfig;
  private readonly pool: Pool;
  private readonly board: BoardStore;
  private readonly peerBaseUrl: (tierId: string) => string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => Date;
  private readonly intervalMs: number;
  private readonly graceMs: number;
  private readonly peerTimeoutMs: number;
  private readonly unreachableMs: number;
  private readonly maxItemAlerts: number;
  private readonly maxResponseBytes: number;
  private readonly ownRowsPerRun: number;
  private ownSweepCursor = 0;
  private readonly log: NonNullable<ReconcilerOptions['log']>;

  private readonly pairs = new Map<string, PairStatus>();
  private readonly tracks = new Map<string, PairTrack>();

  private inFlight: Promise<ReconcileRunReport> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(options: ReconcilerOptions) {
    this.tierId = options.tierId;
    this.cfg = options.jurisdictions;
    this.pool = options.pool;
    this.board = options.board;
    this.peerBaseUrl = options.peerBaseUrl;
    this.fetchFn = options.fetch ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.intervalMs = options.intervalMs ?? 10_000;
    this.graceMs = options.graceMs ?? 30_000;
    this.peerTimeoutMs = options.peerTimeoutMs ?? 3_000;
    this.unreachableMs = options.unreachableMs ?? 300_000;
    this.maxItemAlerts = options.maxItemAlerts ?? 100;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.ownRowsPerRun = options.ownRowsPerRun ?? 200;
    this.log = options.log ?? (() => undefined);
    getTier(this.cfg, this.tierId); // fail fast on an unknown tier
  }

  runOnce(): Promise<ReconcileRunReport> {
    // Concurrent callers share the in-flight run instead of starting a second one.
    if (this.inFlight) return this.inFlight;
    const run = this.runSafely().finally(() => {
      this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const loop = (): void => {
      void this.runOnce().then(() => {
        if (!this.running) return;
        // The next run is scheduled after this one ends, so runs never overlap or pile up.
        this.timer = setTimeout(loop, this.intervalMs);
        this.timer.unref();
      });
    };
    loop();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.inFlight) await this.inFlight;
  }

  status(): PairStatus[] {
    return [...this.pairs.values()]
      .map((p) => ({ ...p }))
      .sort(
        (a, b) =>
          compareIds(a.electionId, b.electionId) ||
          compareIds(a.countyId, b.countyId) ||
          compareIds(a.peer, b.peer),
      );
  }

  private async runSafely(): Promise<ReconcileRunReport> {
    const report: ReconcileRunReport = {
      startedAt: this.now().toISOString(),
      pairs: [],
      alertsCreated: [],
      errors: [],
    };
    try {
      await this.run(report);
    } catch (error) {
      report.errors.push(`reconciler run failed: ${errorMessage(error)}`);
    }
    for (const e of report.errors) this.log('error', e);
    report.pairs = this.status();
    return report;
  }

  private async run(report: ReconcileRunReport): Promise<void> {
    try {
      await this.sweepOwnRows(report);
    } catch (error) {
      report.errors.push(`own ballot sweep failed: ${errorMessage(error)}`);
    }
    let elections: string[];
    try {
      elections = await listKnownElections(this.pool);
    } catch (error) {
      report.errors.push(`listing elections failed: ${errorMessage(error)}`);
      return;
    }
    const scope = getTier(this.cfg, this.tierId).scope;
    for (const electionId of elections) {
      for (const countyId of scope) {
        let ours: ReconcileSnapshot;
        try {
          ours = await computeReconcileSnapshot(this.pool, this.tierId, electionId, countyId);
        } catch (error) {
          report.errors.push(`snapshot ${electionId}/${countyId} failed: ${errorMessage(error)}`);
          continue;
        }
        for (const peer of peersForCounty(this.cfg, this.tierId, countyId)) {
          try {
            await this.checkPair(report, ours, peer);
          } catch (error) {
            report.errors.push(
              `reconcile ${electionId}/${countyId} vs ${peer} failed: ${errorMessage(error)}`,
            );
          }
        }
      }
    }
  }

  // The tc lists and snapshots compare columns; this re-checks the rows themselves, a bounded
  // slice per run, and records each row whose stored request no longer hashes to its tc.
  private async sweepOwnRows(report: ReconcileRunReport): Promise<void> {
    if (this.ownRowsPerRun <= 0) return;
    const { bad, next } = await sweepStoredBallots(
      this.pool,
      this.ownSweepCursor,
      this.ownRowsPerRun,
    );
    this.ownSweepCursor = next;
    for (const row of bad) {
      const now = this.now();
      const { created } = await recordStoredBallotInvalid(
        this.pool,
        this.board,
        this.tierId,
        now,
        row,
      );
      if (created) {
        report.alertsCreated.push({
          kind: 'stored_ballot_invalid',
          electionId: row.election_id,
          countyId: row.county_id,
          observer: this.tierId,
          detectedAt: now.toISOString(),
          alias: row.alias,
          seq: row.seq,
          tc: bytesToB64u(Uint8Array.from(row.tc)),
        });
      }
    }
  }

  private track(key: string): PairTrack {
    let t = this.tracks.get(key);
    if (t === undefined) {
      t = {
        pending: new Map(),
        recorded: new Set(),
        itemAlerts: 0,
        outage: null,
        reachableSince: null,
        alertsCreated: 0,
      };
      this.tracks.set(key, t);
    }
    return t;
  }

  private async checkPair(
    report: ReconcileRunReport,
    ours: ReconcileSnapshot,
    peer: string,
  ): Promise<void> {
    const { electionId, countyId } = ours;
    const key = pairKey(electionId, countyId, peer);
    const t = this.track(key);
    const base: PairBase = { electionId, countyId, observer: this.tierId, peer };
    const query = `election=${encodeURIComponent(electionId)}&county=${encodeURIComponent(countyId)}`;
    const matchesPair = (v: { tier: string; electionId: string; countyId: string }): boolean =>
      v.tier === peer && v.electionId === electionId && v.countyId === countyId;

    const theirs = await this.fetchJson(
      `${this.peerBaseUrl(peer)}/reconcile?${query}`,
      ReconcileSnapshotSchema,
      matchesPair,
    );
    if (!theirs.ok) return this.peerFailed(report, key, t, base, theirs.detail);
    const matched = (): void => {
      this.peerReached(t);
      // The mismatch episode is over: a problem that comes back later is recorded again.
      t.pending.clear();
      t.recorded.clear();
      t.itemAlerts = 0;
      this.setPair(key, base, 'match', null);
    };
    if (snapshotsMatch(ours, theirs.value)) {
      matched();
      return;
    }

    const hereList = await computeReconcileTcList(this.pool, this.tierId, electionId, countyId);
    const peerList = await this.fetchJson<ReconcileTcList>(
      `${this.peerBaseUrl(peer)}/reconcile/tcs?${query}`,
      ReconcileTcListSchema,
      matchesPair,
    );
    if (!peerList.ok) return this.peerFailed(report, key, t, base, peerList.detail);
    this.peerReached(t);

    // Our own rows are checked like a peer's: a row no wire message can carry (a CHECK dropped by a
    // superuser) is reported and left out, so it cannot stop every other item being compared. The
    // peers see this tier's list as invalid and record peer_unreachable for it.
    const here: BallotRefWire[] = [];
    let invalidHere = 0;
    for (const e of hereList.entries) {
      if (BallotRefWireSchema.safeParse(e).success) here.push(e);
      else invalidHere++;
    }
    if (invalidHere > 0) {
      report.errors.push(
        `${electionId}/${countyId}: ${invalidHere} local ballot row(s) are not valid (alias, seq, tc) refs; left out of the comparison`,
      );
    }

    let items: AlertDraft[] = diffBallotRefs(here, peerList.value.entries).map((d): AlertDraft => ({
      ...d,
      ...base,
    }));
    if (items.length === 0) {
      // The ballot lists agree although the first snapshots did not. Under continuous voting the
      // snapshots and the later lists can straddle a ballot in flight, which would keep a
      // pair-level item pending run after run; so both snapshots are taken once more (ours, then
      // the peer's) and only a difference that persists in them is an item (spec 4.11).
      const oursAgain = await computeReconcileSnapshot(
        this.pool,
        this.tierId,
        electionId,
        countyId,
      );
      const theirsAgain = await this.fetchJson(
        `${this.peerBaseUrl(peer)}/reconcile?${query}`,
        ReconcileSnapshotSchema,
        matchesPair,
      );
      if (!theirsAgain.ok) return this.peerFailed(report, key, t, base, theirsAgain.detail);
      if (snapshotsMatch(oursAgain, theirsAgain.value)) {
        matched();
        return;
      }
      items =
        oursAgain.totalsHash !== theirsAgain.value.totalsHash
          ? [
              {
                kind: 'totals_mismatch',
                ...base,
                totalsHashHere: oursAgain.totalsHash,
                totalsHashPeer: theirsAgain.value.totalsHash,
              },
            ]
          : [
              {
                kind: 'snapshot_mismatch',
                ...base,
                digestHere: snapshotDigest(oursAgain),
                digestPeer: snapshotDigest(theirsAgain.value),
              },
            ];
    }

    // Grace is per diff item and timed on our own clock, never on a peer-supplied timestamp, so a
    // dishonest peer cannot postpone an alert by claiming its ballots are fresh. Items absent from
    // this run's diff are dropped: a ballot in flight shows up once and is gone the next time, so it
    // never alerts.
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const current = new Map<string, number>();
    const keyed = items.map((item) => ({ item, gk: graceKey(item) }));
    for (const { gk } of keyed) current.set(gk, t.pending.get(gk) ?? nowMs);
    t.pending = current;
    this.setPair(key, base, 'mismatch', null);

    const matured = keyed
      .filter(({ gk }) => nowMs - (current.get(gk) ?? nowMs) >= this.graceMs)
      .sort((a, b) => KIND_PRIORITY[a.item.kind] - KIND_PRIORITY[b.item.kind]);
    const detectedAt = nowDate.toISOString();
    let overflow = false;
    for (const { item, gk } of matured) {
      if (t.recorded.has(gk)) continue;
      // Bounded per episode, so a peer inventing ballots cannot flood this tier's append-only board.
      if (t.itemAlerts >= this.maxItemAlerts) {
        overflow = true;
        break;
      }
      if (await this.record(report, key, t, { ...item, detectedAt } as AlertBody)) {
        t.recorded.add(gk);
        t.itemAlerts++;
      }
    }
    if (overflow && !t.recorded.has(OVERFLOW_KEY)) {
      const body: AlertBody = {
        kind: 'diff_overflow',
        ...base,
        detectedAt,
        itemCount: matured.length,
        recordedLimit: this.maxItemAlerts,
      };
      if (await this.record(report, key, t, body)) t.recorded.add(OVERFLOW_KEY);
    }
    this.setPair(key, base, 'mismatch', null);
  }

  // A pair we cannot compare is first of all a status. Its pending items are dropped, so a returning
  // peer gets a full grace period for browser retries (THREAT_MODEL S05). The outage itself becomes
  // a peer_unreachable alert once it has lasted unreachableMs, or once the peer has answered with
  // invalid data for a whole grace period (an honest peer never does). An outage ends only after a
  // full grace period of successful comparisons, so a peer that fails now and then to keep
  // resetting the grace timers of its discrepancies keeps its outage open until the alert fires.
  private async peerFailed(
    report: ReconcileRunReport,
    key: string,
    t: PairTrack,
    base: PairBase,
    detail: PeerFailureReason,
  ): Promise<void> {
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    t.pending.clear();
    t.reachableSince = null;
    t.outage ??= { since: nowMs, badResponseSince: null, recorded: false };
    const outage = t.outage;
    if (detail === 'bad_response') outage.badResponseSince ??= nowMs;
    else outage.badResponseSince = null;
    const tooLong = nowMs - outage.since >= this.unreachableMs;
    const badData =
      outage.badResponseSince !== null && nowMs - outage.badResponseSince >= this.graceMs;
    if (!outage.recorded && (tooLong || badData)) {
      const body: AlertBody = {
        kind: 'peer_unreachable',
        ...base,
        detectedAt: nowDate.toISOString(),
        since: new Date(outage.since).toISOString(),
        reason: detail,
      };
      if (await this.record(report, key, t, body)) outage.recorded = true;
    }
    this.setPair(key, base, 'unreachable', detail);
  }

  private peerReached(t: PairTrack): void {
    const nowMs = this.now().getTime();
    t.reachableSince ??= nowMs;
    if (t.outage !== null && nowMs - t.reachableSince >= this.graceMs) t.outage = null;
  }

  // One alert in its own transaction. A failure (say, a body the board refuses) is reported and
  // does not stop the other items; the item stays unrecorded and is tried again next run.
  private async record(
    report: ReconcileRunReport,
    key: string,
    t: PairTrack,
    body: AlertBody,
  ): Promise<boolean> {
    try {
      const result = await recordAlert(this.pool, this.board, body);
      if (result.created) {
        report.alertsCreated.push(body);
        t.alertsCreated++;
        this.log('warn', `alert ${body.kind} for ${key}`, {
          alertId: result.id,
          boardSeq: result.boardSeq,
        });
      }
      return true;
    } catch (error) {
      report.errors.push(
        `recording ${body.kind} for ${body.electionId}/${body.countyId} failed: ${errorMessage(error)}`,
      );
      return false;
    }
  }

  private setPair(key: string, base: PairBase, state: PairState, detail: string | null): void {
    const nowIso = this.now().toISOString();
    const existing = this.pairs.get(key);
    const t = this.track(key);
    this.pairs.set(key, {
      electionId: base.electionId,
      countyId: base.countyId,
      peer: base.peer,
      state,
      since: existing && existing.state === state ? existing.since : nowIso,
      lastCheckedAt: nowIso,
      detail,
      pendingItems: t.pending.size,
      alertsRecorded: t.alertsCreated,
    });
  }

  private async fetchJson<T>(
    url: string,
    schema: z.ZodType<T>,
    matches: (value: T) => boolean,
  ): Promise<FetchResult<T>> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.peerTimeoutMs);
    try {
      let res: Response;
      try {
        res = await this.fetchFn(url, {
          signal: controller.signal,
          headers: { accept: 'application/json' },
          // A peer is addressed by configuration; it does not get to send us anywhere else.
          redirect: 'error',
        });
      } catch {
        return { ok: false, detail: timedOut ? 'timeout' : 'network' };
      }
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        return { ok: false, detail: `http_${res.status}` };
      }
      let bytes: Uint8Array | null;
      try {
        bytes = await readBounded(res, this.maxResponseBytes);
      } catch {
        return { ok: false, detail: timedOut ? 'timeout' : 'network' };
      }
      if (bytes === null) return { ok: false, detail: 'bad_response' };
      let json: unknown;
      try {
        json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      } catch {
        return { ok: false, detail: 'bad_response' };
      }
      const parsed = schema.safeParse(json);
      if (!parsed.success || !matches(parsed.data)) return { ok: false, detail: 'bad_response' };
      return { ok: true, value: parsed.data };
    } finally {
      clearTimeout(timer);
    }
  }
}
