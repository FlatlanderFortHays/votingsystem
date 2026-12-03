// The cast challenge and the tier confirmation (DESIGN 10.2, 10.3 step 8). Browser-safe like the
// rest of the ledger: no Node or DOM APIs. One implementation for the browser, the simulator and
// every tier's intake, so the bytes a voter's passkey signs and the bytes a tier checks can never
// drift apart.
import { b64uToBytes } from './base64url.js';
import { concatBytes, lpUtf8, u32be } from './bytes.js';
import { SIG_TAGS, verifyTagged } from './ed25519.js';
import { sha256 } from './hash.js';
import { canonicalizeToBytes } from './jcs.js';

export const CAST_CHALLENGE_TAG = 'vs/cast/v1';

const SEQ_MAX = 1_000_000;

function wellFormed(s: unknown, what: string): string {
  if (typeof s !== 'string' || !s.isWellFormed()) {
    throw new RangeError(`${what} must be a well-formed string`);
  }
  return s;
}

/**
 * DESIGN 10.2, exact bytes:
 *   SHA-256( lpUtf8('vs/cast/v1') ‖ lpUtf8(electionId) ‖ lpUtf8(alias) ‖ u32be(seq) ‖ tc )
 * lpUtf8 = u32be(byte length) ‖ UTF-8 bytes; alias is its base64url TEXT (22 chars); tc is the raw
 * 32-byte tracking code (no length prefix). Throws RangeError for seq not an integer in
 * 1..1_000_000, tc not 32 bytes, or a non-well-formed string.
 */
export function computeCastChallenge(input: {
  electionId: string;
  alias: string;
  seq: number;
  tc: Uint8Array;
}): Uint8Array {
  const electionId = wellFormed(input.electionId, 'electionId');
  const alias = wellFormed(input.alias, 'alias');
  const { seq, tc } = input;
  if (!Number.isInteger(seq) || seq < 1 || seq > SEQ_MAX) {
    throw new RangeError(`seq must be an integer in 1..${SEQ_MAX}`);
  }
  if (!(tc instanceof Uint8Array) || tc.length !== 32) {
    throw new RangeError('tc must be 32 bytes');
  }
  return sha256(
    concatBytes(lpUtf8(CAST_CHALLENGE_TAG), lpUtf8(electionId), lpUtf8(alias), u32be(seq), tc),
  );
}

export const SPOIL_CHALLENGE_TAG = 'vs/spoil/v1';

/**
 * What the voting passkey signs to spoil an audited ballot (DESIGN 8.5), exact bytes:
 *   SHA-256( lpUtf8('vs/spoil/v1') ‖ lpUtf8(electionId) ‖ lpUtf8(alias) ‖ tc )
 * Domain-separated from the cast challenge, so a spoil signature can never cast a ballot (and a
 * cast signature can never spoil one). Throws RangeError for tc not 32 bytes or a non-well-formed
 * string.
 */
export function computeSpoilChallenge(input: {
  electionId: string;
  alias: string;
  tc: Uint8Array;
}): Uint8Array {
  const electionId = wellFormed(input.electionId, 'electionId');
  const alias = wellFormed(input.alias, 'alias');
  const { tc } = input;
  if (!(tc instanceof Uint8Array) || tc.length !== 32) {
    throw new RangeError('tc must be 32 bytes');
  }
  return sha256(concatBytes(lpUtf8(SPOIL_CHALLENGE_TAG), lpUtf8(electionId), lpUtf8(alias), tc));
}

export interface ConfirmationFields {
  tier: string;
  electionId: string;
  countyId: string;
  alias: string;
  seq: number;
  tc: string; // base64url, 32 bytes
  boardSeq: number;
  receivedAt: string; // ISO, milliseconds
}

/** JCS of exactly these 8 keys (extra keys of the argument are NOT included). */
export function confirmationPayload(c: ConfirmationFields): Uint8Array {
  return canonicalizeToBytes({
    tier: c.tier,
    electionId: c.electionId,
    countyId: c.countyId,
    alias: c.alias,
    seq: c.seq,
    tc: c.tc,
    boardSeq: c.boardSeq,
    receivedAt: c.receivedAt,
  });
}

/**
 * Ed25519 over lpUtf8('vs/sig/confirmation/v1') ‖ confirmationPayload(c) (SIG_TAGS.confirmation).
 * Never throws: malformed base64url, wrong lengths or a bad key give false.
 */
export function verifyConfirmationSignature(
  c: ConfirmationFields,
  signatureB64u: string,
  publicKeyB64u: string,
): boolean {
  try {
    return verifyTagged(
      SIG_TAGS.confirmation,
      confirmationPayload(c),
      b64uToBytes(signatureB64u, 64),
      b64uToBytes(publicKeyB64u, 32),
    );
  } catch {
    return false;
  }
}
