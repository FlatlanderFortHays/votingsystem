import { bytesToB64u } from './base64url.js';
import { compareBytes, concatBytes, lpUtf8, u32be, utf8Encode } from './bytes.js';
import { sha256 } from './hash.js';
import { canonicalizeToBytes } from './jcs.js';

// DESIGN 11.2. Every hash here is byte-exact so that three independently written databases can be
// compared by a single 32-byte value. Sorting happens here, never in SQL (collations differ).

export interface BallotRef {
  alias: string;
  seq: number;
  tc: Uint8Array;
}

export interface TotalsRow {
  contestId: string;
  optionId: string;
  alpha: Uint8Array;
  beta: Uint8Array;
  ballotCount: number;
}

export interface TotalsJson {
  electionId: string;
  countyId: string;
  contests: {
    contestId: string;
    options: { optionId: string; alpha: string; beta: string; ballotCount: number }[];
  }[];
}

const SUBMISSIONS_TAG = 'vs/reconcile/submissions/v1';
const ACTIVE_TAG = 'vs/reconcile/active/v1';
const TOTALS_TAG = 'vs/reconcile/totals/v1';

function compareUtf8(a: string, b: string): number {
  return compareBytes(utf8Encode(a), utf8Encode(b));
}

function compareRefs(a: BallotRef, b: BallotRef): number {
  return compareUtf8(a.alias, b.alias) || a.seq - b.seq;
}

export function sortBallotRefs(refs: readonly BallotRef[]): BallotRef[] {
  for (const r of refs) {
    if (r.tc.length !== 32) throw new RangeError(`tc of ${r.alias}/${r.seq} is not 32 bytes`);
  }
  const sorted = [...refs].sort(compareRefs);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1] as BallotRef;
    const cur = sorted[i] as BallotRef;
    if (prev.alias === cur.alias && prev.seq === cur.seq) {
      throw new Error(`duplicate ballot ref ${cur.alias}/${cur.seq}`);
    }
  }
  return sorted;
}

// DESIGN 11.1: only the highest-seq ballot per alias counts.
export function selectActiveRefs(refs: readonly BallotRef[]): BallotRef[] {
  const sorted = sortBallotRefs(refs);
  const out: BallotRef[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i] as BallotRef;
    const next = sorted[i + 1];
    if (next === undefined || next.alias !== cur.alias) out.push(cur);
  }
  return out;
}

function setHash(
  tag: string,
  electionId: string,
  countyId: string,
  sorted: readonly BallotRef[],
): Uint8Array {
  const parts: Uint8Array[] = [
    lpUtf8(tag),
    lpUtf8(electionId),
    lpUtf8(countyId),
    u32be(sorted.length),
  ];
  for (const r of sorted) parts.push(lpUtf8(r.alias), u32be(r.seq), r.tc);
  return sha256(concatBytes(...parts));
}

export function computeSubmissionSetHash(
  electionId: string,
  countyId: string,
  refs: readonly BallotRef[],
): Uint8Array {
  return setHash(SUBMISSIONS_TAG, electionId, countyId, sortBallotRefs(refs));
}

export function computeActiveSetHash(
  electionId: string,
  countyId: string,
  refs: readonly BallotRef[],
): Uint8Array {
  return setHash(ACTIVE_TAG, electionId, countyId, selectActiveRefs(refs));
}

export function totalsToJson(
  electionId: string,
  countyId: string,
  rows: readonly TotalsRow[],
): TotalsJson {
  const sorted = [...rows].sort(
    (a, b) => compareUtf8(a.contestId, b.contestId) || compareUtf8(a.optionId, b.optionId),
  );
  const contests: TotalsJson['contests'] = [];
  let previous: TotalsRow | undefined;
  for (const row of sorted) {
    if (row.alpha.length !== 32 || row.beta.length !== 32) {
      throw new RangeError(`totals ${row.contestId}/${row.optionId}: alpha/beta must be 32 bytes`);
    }
    if (previous && previous.contestId === row.contestId && previous.optionId === row.optionId) {
      throw new Error(`duplicate totals row ${row.contestId}/${row.optionId}`);
    }
    let contest = contests[contests.length - 1];
    if (contest === undefined || contest.contestId !== row.contestId) {
      contest = { contestId: row.contestId, options: [] };
      contests.push(contest);
    }
    contest.options.push({
      optionId: row.optionId,
      alpha: bytesToB64u(row.alpha),
      beta: bytesToB64u(row.beta),
      ballotCount: row.ballotCount,
    });
    previous = row;
  }
  return { electionId, countyId, contests };
}

export function computeTotalsHash(
  electionId: string,
  countyId: string,
  rows: readonly TotalsRow[],
): Uint8Array {
  return totalsJsonHash(totalsToJson(electionId, countyId, rows));
}

/**
 * SHA-256(lpUtf8('vs/reconcile/totals/v1') || JCS(json)): equals computeTotalsHash(e, c, rows)
 * whenever json === totalsToJson(e, c, rows). Phase 5b: hashes the agreed totals carried by the
 * count basis and served by GET /totals.
 */
export function totalsJsonHash(json: TotalsJson): Uint8Array {
  return sha256(concatBytes(lpUtf8(TOTALS_TAG), canonicalizeToBytes(json)));
}
