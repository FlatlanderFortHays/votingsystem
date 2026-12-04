// The demo year at every tier (Phase 5a; DESIGN 5, 7; spec 5.2). Federal signs "Start next year"
// records ({ format, year, at } under 'vs/sig/demo-year/v1'); every state and county pulls them in
// the first step of each election follow pass, verifies each against the federal key PINNED in its
// own config (never a key from the answer), and stores the ones that move the demo forward, each
// with its own 'demo_year' board entry. A tier's current year is max(calendar year in
// America/Chicago, the newest record it stored), and only while DEMO_YEAR_ENABLED is on there:
// with the flag off a tier ignores every stored record and applies none. Forward only: the
// follower refuses an equal (different hash: a conflict) or lower year, and a year more than
// DEMO_YEAR_MAX_AHEAD past the calendar year; the table's trigger (VS006) is the backstop. A replay
// of a record already stored changes nothing. Logs carry years, counts and reasons only.
import {
  demoYearRecordHash,
  demoYearVerdict,
  verifyDemoYearRecord,
  type DemoYearCheck,
} from '@vs/crypto/election';
import { b64uToBytes, bytesToB64u } from '@vs/crypto/ledger';
import {
  DEMO_YEAR_STATUS_FORMAT,
  DemoYearStatusSchema,
  effectiveYear,
  calendarYear,
  manifestYear,
  MAX_DEMO_YEAR_RECORDS,
  SignedDemoYearRecordSchema,
  SignedManifestSchema,
  type DemoYearStatus,
  type SignedDemoYearRecord,
} from '@vs/shared';
import type { BoardStore } from '../board.js';
import { withTransaction, type PoolClient, type Queryable } from '../db.js';
import type { ServerEnv } from '../env.js';
import type { TierContext } from '../extension.js';
import type { PeerClient } from '../peer-client.js';

/** pg_advisory_xact_lock key held by every write of demo_year_records (federal and followers). */
export const DEMO_YEAR_LOCK_KEY = 7_316_802_025;

export interface StoredDemoYearRecord {
  year: number;
  signed: SignedDemoYearRecord;
  recordHash: string; // b64u
  boardSeq: number;
  appliedAt: Date;
}

/** What the year functions need from a TierContext (tests and app.ts pass just these). */
export interface DemoYearClock {
  readonly env: Pick<ServerEnv, 'demoYearEnabled'>;
  now(): Date;
}

interface DemoYearDbRow {
  year: number;
  record: unknown;
  record_hash: Buffer;
  signature: Buffer;
  board_seq: string;
  applied_at: Date;
}

function toSafeInt(value: string | number, what: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error(`${what} ${String(value)} is not a safe integer`);
  return n;
}

/** Every stored record, ascending year. Rows are parsed again: a corrupted row throws. */
export async function listDemoYearRecords(q: Queryable): Promise<StoredDemoYearRecord[]> {
  const { rows } = await q.query<DemoYearDbRow>(
    `SELECT year, record, record_hash, signature, board_seq, applied_at
       FROM demo_year_records ORDER BY year`,
  );
  return rows.map((row) => {
    const signed = SignedDemoYearRecordSchema.parse({
      record: row.record,
      signature: bytesToB64u(Uint8Array.from(row.signature)),
    });
    if (signed.record.year !== row.year) {
      throw new Error(`demo year row ${row.year} holds a record for ${signed.record.year}`);
    }
    return {
      year: row.year,
      signed,
      recordHash: bytesToB64u(Uint8Array.from(row.record_hash)),
      boardSeq: toSafeInt(row.board_seq, 'board seq'),
      appliedAt: row.applied_at,
    };
  });
}

/** The newest stored year, or null (flag ignored: the raw table). */
export async function readNewestStoredYear(q: Queryable): Promise<number | null> {
  const { rows } = await q.query<{ year: number | null }>(
    'SELECT max(year) AS year FROM demo_year_records',
  );
  return rows[0]?.year ?? null;
}

/**
 * This tier's current year: effectiveYear(now, DEMO_YEAR_ENABLED ? newest stored : null). With the
 * flag off the table is not even read.
 */
export async function readCurrentYear(q: Queryable, ctx: DemoYearClock): Promise<number> {
  const now = ctx.now();
  if (!ctx.env.demoYearEnabled) return calendarYear(now);
  return effectiveYear(now, await readNewestStoredYear(q));
}

/**
 * Board 'demo_year' (body = the signed record word for word) -> demo_year_records insert. Runs in
 * the caller's transaction, which must hold DEMO_YEAR_LOCK_KEY and must already have verified the
 * signature and the forward-only rule (the trigger refuses a year that is not after the newest).
 */
export async function storeDemoYearRecord(
  client: PoolClient,
  board: BoardStore,
  input: { signed: SignedDemoYearRecord; recordHash: string; appliedAt: Date },
): Promise<{ boardSeq: number }> {
  const { signed, recordHash, appliedAt } = input;
  if (demoYearRecordHash(signed.record) !== recordHash) {
    throw new Error(`record hash for demo year ${signed.record.year} does not match the record`);
  }
  const entry = await board.append(client, 'demo_year', signed);
  await client.query(
    `INSERT INTO demo_year_records (year, record, record_hash, signature, board_seq, applied_at)
     VALUES ($1, $2::jsonb, $3, $4, $5, $6)`,
    [
      signed.record.year,
      JSON.stringify(signed.record),
      Buffer.from(b64uToBytes(recordHash, 32)),
      Buffer.from(b64uToBytes(signed.signature, 64)),
      entry.seq,
      appliedAt,
    ],
  );
  return { boardSeq: entry.seq };
}

/** GET /demo-year: this tier's own view (its flag, its calendar year, what it stored). */
export async function readDemoYearStatus(
  q: Queryable,
  ctx: DemoYearClock & { readonly tier: { readonly id: string } },
): Promise<DemoYearStatus> {
  const now = ctx.now();
  const stored = await listDemoYearRecords(q);
  const newest = stored.at(-1)?.year ?? null;
  return DemoYearStatusSchema.parse({
    format: DEMO_YEAR_STATUS_FORMAT,
    tier: ctx.tier.id,
    enabled: ctx.env.demoYearEnabled,
    calendarYear: calendarYear(now),
    currentYear: ctx.env.demoYearEnabled ? effectiveYear(now, newest) : calendarYear(now),
    // At most one record per year, forward only and capped ahead of the calendar: in practice a
    // handful. The newest MAX_DEMO_YEAR_RECORDS keep the answer bounded regardless.
    records: stored.slice(-MAX_DEMO_YEAR_RECORDS).map((r) => r.signed),
  });
}

/** The election's year from the manifest stored here (manifestYear); null when none is stored. */
export async function readElectionYear(q: Queryable, electionId: string): Promise<number | null> {
  const { rows } = await q.query<{ signed_manifest: unknown }>(
    'SELECT signed_manifest FROM election_manifests WHERE election_id = $1',
    [electionId],
  );
  const row = rows[0];
  if (row === undefined) return null;
  return manifestYear(SignedManifestSchema.parse(row.signed_manifest).manifest);
}

export interface DemoYearSyncReport {
  reachable: boolean; // federal answered GET /demo-year with a valid status
  applied: number[]; // years stored in this pass, ascending
  refused: { year: number | null; reason: string; detail: string }[];
}

function claimedYear(value: unknown): number | null {
  const year = (value as { record?: { year?: unknown } } | null)?.record?.year;
  return typeof year === 'number' && Number.isInteger(year) ? year : null;
}

/**
 * One pass of the year follower (states and counties): runs first in every election follow pass.
 * Peer and verification problems never throw; a database error does (runElectionSync logs it and
 * goes on with the elections).
 */
export async function runDemoYearSync(deps: {
  ctx: TierContext;
  peers: PeerClient;
}): Promise<DemoYearSyncReport> {
  const { ctx, peers } = deps;
  const cfg = ctx.jurisdictions;
  const report: DemoYearSyncReport = { reachable: false, applied: [], refused: [] };
  const federalPublicKey = cfg.federal.publicKey;
  if (federalPublicKey === null) {
    ctx.log('error', 'demo year sync: no pinned federal key in config');
    return report;
  }

  // 1. Federal's own view.
  const answer = await peers.call(cfg.federal.id, {
    method: 'GET',
    path: '/demo-year',
    schema: DemoYearStatusSchema,
  });
  if (!answer.ok) {
    if (answer.kind === 'bad_response') {
      ctx.log('error', 'demo year sync: federal answer refused', {
        kind: answer.kind,
        message: answer.message,
      });
    } else {
      ctx.log('warn', 'demo year sync: federal unreachable; will retry', {
        kind: answer.kind,
        status: answer.status,
      });
    }
    return report;
  }
  if (answer.body.tier !== cfg.federal.id) {
    ctx.log('error', "demo year sync: the answer is not federal's", { tier: answer.body.tier });
    return report;
  }
  report.reachable = true;

  // 2. Nothing signed: nothing to do.
  const listed = answer.body.records;
  if (listed.length === 0) return report;

  // 3. The flag is off here: never apply anything.
  if (!ctx.env.demoYearEnabled) {
    for (const value of listed) {
      report.refused.push({
        year: claimedYear(value),
        reason: 'disabled',
        detail: 'DEMO_YEAR_ENABLED is off at this tier',
      });
    }
    ctx.log('error', 'demo year records refused: DEMO_YEAR_ENABLED is off at this tier', {
      records: listed.length,
    });
    return report;
  }

  // 4. Verify each, in list order, against the pinned key and the forward-only rule.
  const stored = new Map((await listDemoYearRecords(ctx.pool)).map((r) => [r.year, r]));
  let newest: number | null = stored.size === 0 ? null : Math.max(...stored.keys());
  const now = ctx.now();
  const queue: Extract<DemoYearCheck, { ok: true }>[] = [];
  const refuse = (year: number | null, reason: string, detail: string, message: string): void => {
    ctx.log('error', message, { year, reason, detail });
    report.refused.push({ year, reason, detail });
  };
  for (const value of listed) {
    const check = verifyDemoYearRecord(value, federalPublicKey);
    if (!check.ok) {
      refuse(claimedYear(value), check.reason, check.detail, 'demo year record refused');
      continue;
    }
    const year = check.record.year;
    const have = stored.get(year);
    if (have !== undefined) {
      if (have.recordHash === check.recordHash) continue; // already applied: a replay
      refuse(
        year,
        'demo_year_conflict',
        `federal signed a different record for ${year} (${check.recordHash}) than the one applied here (${have.recordHash})`,
        'demo year conflict',
      );
      continue;
    }
    const verdict = demoYearVerdict(year, { newestYear: newest, at: now });
    if (verdict !== 'ok') {
      refuse(
        year,
        verdict,
        verdict === 'not_forward'
          ? `year ${year} is not after ${String(newest)}`
          : `year ${year} is too far past the calendar year ${calendarYear(now)}`,
        'demo year record refused',
      );
      continue;
    }
    queue.push(check);
    newest = year;
  }
  if (queue.length === 0) return report;

  // 5. Apply ascending, atomically, under the lock (another pass may have moved meanwhile).
  const applied = await withTransaction(ctx.pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [DEMO_YEAR_LOCK_KEY]);
    const newestNow = await readNewestStoredYear(client);
    const years: number[] = [];
    for (const check of queue) {
      if (newestNow !== null && check.record.year <= newestNow) continue;
      await storeDemoYearRecord(client, ctx.board, {
        signed: check.signed,
        recordHash: check.recordHash,
        appliedAt: ctx.now(),
      });
      years.push(check.record.year);
    }
    return years;
  });
  if (applied.length > 0) {
    report.applied.push(...applied);
    ctx.log('info', 'demo year applied', { years: applied, newest: applied.at(-1) });
  }
  return report;
}
