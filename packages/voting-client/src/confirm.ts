// Checking a tier's signed confirmation (DESIGN 10.4) against the key PINNED in config and the
// tracking code computed in this page. Whatever tier the answer names, the pinned key of the tier
// that was asked is the one used.
import { verifyConfirmationSignature } from '@vs/crypto';
import {
  SignedConfirmationSchema,
  type Confirmation,
  type JurisdictionsConfig,
  type SignedConfirmation,
} from '@vs/shared';
import { pinnedTierKey } from './env.js';

export type ConfirmFailure =
  'malformed' | 'bad_signature' | 'wrong_tier' | 'tc_mismatch' | 'field_mismatch';

export type ConfirmCheck =
  | { ok: true; confirmation: Confirmation; signed: SignedConfirmation }
  | { ok: false; reason: ConfirmFailure };

export interface ExpectedConfirmation {
  tierId: string; // the tier that was asked
  electionId: string;
  countyId: string;
  alias: string;
  seq: number;
  tc: string; // computed locally
}

/** The answer as a SignedConfirmation when it has that shape, else null. */
export function parseSignedConfirmation(answer: unknown): SignedConfirmation | null {
  const parsed = SignedConfirmationSchema.safeParse(answer);
  return parsed.success ? parsed.data : null;
}

/**
 * Order: SignedConfirmationSchema parse (malformed); signature against the PINNED key of
 * expected.tierId (bad_signature); confirmation.tier === expected.tierId (wrong_tier); tc
 * (tc_mismatch); electionId/countyId/alias/seq (field_mismatch). Never throws.
 */
export function verifyConfirmation(
  cfg: JurisdictionsConfig,
  expected: ExpectedConfirmation,
  answer: unknown,
): ConfirmCheck {
  const signed = parseSignedConfirmation(answer);
  if (signed === null) return { ok: false, reason: 'malformed' };
  const c = signed.confirmation;
  let key: string;
  try {
    key = pinnedTierKey(cfg, expected.tierId);
  } catch {
    return { ok: false, reason: 'bad_signature' };
  }
  if (!verifyConfirmationSignature(c, signed.signature, key)) {
    return { ok: false, reason: 'bad_signature' };
  }
  if (c.tier !== expected.tierId) return { ok: false, reason: 'wrong_tier' };
  if (c.tc !== expected.tc) return { ok: false, reason: 'tc_mismatch' };
  if (
    c.electionId !== expected.electionId ||
    c.countyId !== expected.countyId ||
    c.alias !== expected.alias ||
    c.seq !== expected.seq
  ) {
    return { ok: false, reason: 'field_mismatch' };
  }
  return { ok: true, confirmation: c, signed };
}
