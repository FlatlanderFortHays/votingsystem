// The signed confirmation (DESIGN 10.3 step 8): Ed25519 over lpUtf8('vs/sig/confirmation/v1') ||
// JCS(confirmation). Never stored: a ballots row regenerates the identical confirmation (its
// received_at is written in milliseconds from ctx.now(), and Ed25519 is deterministic), so a
// replayed cast and Check my vote answer with the very same bytes.
import { bytesToB64u, confirmationPayload, SIG_TAGS } from '@vs/crypto/ledger';
import type { Confirmation, SignedConfirmation } from '@vs/shared';
import type { TierIdentity } from '../identity.js';

export function signConfirmation(identity: TierIdentity, c: Confirmation): SignedConfirmation {
  return {
    confirmation: c,
    signature: bytesToB64u(identity.sign(SIG_TAGS.confirmation, confirmationPayload(c))),
  };
}

export interface ConfirmationRow {
  electionId: string;
  countyId: string;
  alias: string;
  seq: number;
  tc: Uint8Array;
  boardSeq: number;
  receivedAt: Date;
}

export function confirmationForRow(tierId: string, row: ConfirmationRow): Confirmation {
  return {
    tier: tierId,
    electionId: row.electionId,
    countyId: row.countyId,
    alias: row.alias,
    seq: row.seq,
    tc: bytesToB64u(row.tc),
    boardSeq: row.boardSeq,
    receivedAt: row.receivedAt.toISOString(),
  };
}
