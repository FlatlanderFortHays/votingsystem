// The downloadable receipt (DESIGN 10.4): the tracking code and the three signed confirmations,
// never the choice (ReceiptSchema is strict, so no other field can exist).
import { b64uToBytes, formatTrackingCode } from '@vs/crypto';
import { RECEIPT_FORMAT, ReceiptSchema, type JurisdictionsConfig, type Receipt } from '@vs/shared';
import type { TierLine } from './cast.js';
import { verifyConfirmation } from './confirm.js';
import { tiersForCounty, TIER_ROLES, type CountyTiers, type TierRole } from './env.js';

export interface ReceiptBallot {
  electionId: string;
  countyId: string;
  alias: string;
  seq: number;
  tc: string;
  trackingCode: string;
}

/** Throws unless all three lines are confirmed. */
export function buildReceipt(
  c: ReceiptBallot,
  lines: Readonly<Record<TierRole, TierLine>>,
  issuedAt: Date,
): Receipt {
  for (const role of TIER_ROLES) {
    if (lines[role].state !== 'confirmed' || lines[role].signed === null) {
      throw new Error(`a receipt needs all three confirmations (${role} is ${lines[role].state})`);
    }
  }
  return ReceiptSchema.parse({
    format: RECEIPT_FORMAT,
    electionId: c.electionId,
    countyId: c.countyId,
    alias: c.alias,
    seq: c.seq,
    tc: c.tc,
    trackingCode: c.trackingCode,
    issuedAt: issuedAt.toISOString(),
    confirmations: {
      county: lines.county.signed,
      state: lines.state.signed,
      federal: lines.federal.signed,
    },
  });
}

export function receiptJson(r: Receipt): string {
  return `${JSON.stringify(r, null, 2)}\n`;
}

export function receiptFileName(r: Receipt): string {
  return `vs-receipt-${r.electionId}-${r.countyId}-${r.seq}.json`;
}

export function parseReceipt(
  text: string,
): { ok: true; receipt: Receipt } | { ok: false; reason: 'not_json' | 'invalid' } {
  let json: unknown;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, reason: 'not_json' };
  }
  const parsed = ReceiptSchema.safeParse(json);
  return parsed.success ? { ok: true, receipt: parsed.data } : { ok: false, reason: 'invalid' };
}

/**
 * Each confirmation is checked against the pinned key of the tier its ROLE requires for the
 * receipt's county, and the display tracking code must be the tc's.
 */
export function verifyReceipt(
  cfg: JurisdictionsConfig,
  r: Receipt,
): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  let tiers: CountyTiers;
  try {
    tiers = tiersForCounty(cfg, r.countyId);
  } catch {
    return { ok: false, problems: ['unknown_county'] };
  }
  try {
    if (formatTrackingCode(b64uToBytes(r.tc, 32)) !== r.trackingCode) {
      problems.push('tracking_code_mismatch');
    }
  } catch {
    problems.push('tracking_code_mismatch');
  }
  for (const role of TIER_ROLES) {
    const check = verifyConfirmation(
      cfg,
      {
        tierId: tiers[role],
        electionId: r.electionId,
        countyId: r.countyId,
        alias: r.alias,
        seq: r.seq,
        tc: r.tc,
      },
      r.confirmations[role],
    );
    if (!check.ok) problems.push(`${role}: ${check.reason}`);
  }
  return { ok: problems.length === 0, problems };
}
