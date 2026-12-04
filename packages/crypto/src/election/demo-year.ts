// Federal's signed "Start next year" records (Phase 5a, DESIGN 5, 7, 9): federal signs
// { format, year, at } under 'vs/sig/demo-year/v1'; every state and county (and the browser and the
// simulator) verifies it against the pinned federal key and accepts it only if it moves the demo
// forward, at most DEMO_YEAR_MAX_AHEAD years past the calendar year. Browser-safe: no Node APIs.
import {
  calendarYear,
  DEMO_YEAR_MAX_AHEAD,
  DEMO_YEAR_RECORD_FORMAT,
  DemoYearRecordSchema,
  SignedDemoYearRecordSchema,
  type DemoYearRecord,
  type SignedDemoYearRecord,
} from '@vs/shared';
import {
  b64uToBytes,
  bytesToB64u,
  canonicalizeToBytes,
  concatBytes,
  lpUtf8,
  sha256,
  SIG_TAGS,
  verifyTagged,
} from '../ledger/index.js';
import type { TaggedSigner } from './signer.js';

export const DEMO_YEAR_HASH_TAG = 'vs/demo-year-record/v1';

/** b64u(SHA-256(lpUtf8('vs/demo-year-record/v1') || JCS(record))): 43 chars. */
export function demoYearRecordHash(record: DemoYearRecord): string {
  return bytesToB64u(sha256(concatBytes(lpUtf8(DEMO_YEAR_HASH_TAG), canonicalizeToBytes(record))));
}

/** DemoYearRecordSchema.parse({ format, year, at }): throws on a bad year or timestamp. */
export function buildDemoYearRecord(input: { year: number; at: string }): DemoYearRecord {
  return DemoYearRecordSchema.parse({
    format: DEMO_YEAR_RECORD_FORMAT,
    year: input.year,
    at: input.at,
  });
}

/** { record, signature: b64u(signer.sign(SIG_TAGS.demoYear, canonicalizeToBytes(record))) }. */
export function signDemoYearRecord(
  record: DemoYearRecord,
  signer: TaggedSigner,
): SignedDemoYearRecord {
  return {
    record,
    signature: bytesToB64u(signer.sign(SIG_TAGS.demoYear, canonicalizeToBytes(record))),
  };
}

export type DemoYearCheck =
  | { ok: true; signed: SignedDemoYearRecord; record: DemoYearRecord; recordHash: string }
  | { ok: false; reason: 'malformed' | 'bad_signature'; detail: string };

function issuesText(error: {
  issues: readonly { path: PropertyKey[]; message: string }[];
}): string {
  return error.issues
    .map((i) => `${i.path.length > 0 ? i.path.map(String).join('.') : '(root)'}: ${i.message}`)
    .join('; ');
}

/** Shape + signature under the pinned federal key. Never throws. */
export function verifyDemoYearRecord(signed: unknown, federalPublicKey: string): DemoYearCheck {
  try {
    const parsed = SignedDemoYearRecordSchema.safeParse(signed);
    if (!parsed.success) {
      return { ok: false, reason: 'malformed', detail: issuesText(parsed.error) };
    }
    const value = parsed.data;
    let signatureOk: boolean;
    try {
      signatureOk = verifyTagged(
        SIG_TAGS.demoYear,
        canonicalizeToBytes(value.record),
        b64uToBytes(value.signature, 64),
        b64uToBytes(federalPublicKey, 32),
      );
    } catch {
      signatureOk = false;
    }
    if (!signatureOk) {
      return {
        ok: false,
        reason: 'bad_signature',
        detail: 'the year record signature does not verify under the pinned federal key',
      };
    }
    return {
      ok: true,
      signed: value,
      record: value.record,
      recordHash: demoYearRecordHash(value.record),
    };
  } catch (error) {
    return {
      ok: false,
      reason: 'malformed',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export type DemoYearVerdict = 'ok' | 'not_forward' | 'too_far_ahead';

/**
 * not_forward: newestYear !== null && year <= newestYear. too_far_ahead: year >
 * calendarYear(at) + DEMO_YEAR_MAX_AHEAD. Checked in that order.
 */
export function demoYearVerdict(
  year: number,
  o: { newestYear: number | null; at: Date },
): DemoYearVerdict {
  if (o.newestYear !== null && year <= o.newestYear) return 'not_forward';
  if (year > calendarYear(o.at) + DEMO_YEAR_MAX_AHEAD) return 'too_far_ahead';
  return 'ok';
}

export interface DemoYearEvaluation {
  /** The newest accepted year; `after` (default null) when none is accepted. */
  newestYear: number | null;
  accepted: Extract<DemoYearCheck, { ok: true }>[]; // list order (ascending year)
  refused: {
    index: number;
    year: number | null;
    reason: 'malformed' | 'bad_signature' | 'not_forward' | 'too_far_ahead';
    detail: string;
  }[];
}

function claimedYear(value: unknown): number | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = (value as { record?: unknown }).record;
  if (typeof record !== 'object' || record === null) return null;
  const year = (record as { year?: unknown }).year;
  return typeof year === 'number' && Number.isInteger(year) ? year : null;
}

/**
 * The browser's and the simulator's reading of a tier's /demo-year records: in list order, each
 * verified, then judged with demoYearVerdict against the running newest accepted year (starting
 * from `after`, default null). Never throws.
 */
export function evaluateDemoYearRecords(
  records: readonly unknown[],
  federalPublicKey: string,
  at: Date,
  after: number | null = null,
): DemoYearEvaluation {
  const evaluation: DemoYearEvaluation = { newestYear: after, accepted: [], refused: [] };
  records.forEach((value, index) => {
    try {
      const check = verifyDemoYearRecord(value, federalPublicKey);
      if (!check.ok) {
        evaluation.refused.push({
          index,
          year: claimedYear(value),
          reason: check.reason,
          detail: check.detail,
        });
        return;
      }
      const year = check.record.year;
      const verdict = demoYearVerdict(year, { newestYear: evaluation.newestYear, at });
      if (verdict !== 'ok') {
        evaluation.refused.push({
          index,
          year,
          reason: verdict,
          detail:
            verdict === 'not_forward'
              ? `year ${year} is not after ${String(evaluation.newestYear)}`
              : `year ${year} is more than ${DEMO_YEAR_MAX_AHEAD} years after the calendar year`,
        });
        return;
      }
      evaluation.accepted.push(check);
      evaluation.newestYear = year;
    } catch (error) {
      evaluation.refused.push({
        index,
        year: claimedYear(value),
        reason: 'malformed',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  });
  return evaluation;
}
