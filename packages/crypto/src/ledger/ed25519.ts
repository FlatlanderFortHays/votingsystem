import { ed25519 } from '@noble/curves/ed25519.js';
import { concatBytes, lpUtf8 } from './bytes.js';

// Every tier signature is domain-separated, so a signature made for one purpose (say a board entry
// hash) can never be replayed as another (a confirmation or a peer request).
export const SIG_TAGS = {
  boardEntry: 'vs/sig/board-entry/v1',
  confirmation: 'vs/sig/confirmation/v1',
  manifest: 'vs/sig/manifest/v1',
  request: 'vs/sig/request/v1',
  electionState: 'vs/sig/election-state/v1',
  demoYear: 'vs/sig/demo-year/v1', // Phase 5a: federal's "Start next year" record
  countBasis: 'vs/sig/count-basis/v1', // Phase 5b: federal's count basis
  // The enrollment passphrase: a voter's passphrase key (not a tier key) signs the county's
  // one-time challenge (@vs/crypto/passphrase enrollProofPayload).
  enrollProof: 'vs/sig/enroll-proof/v1',
} as const;
export type SigTag = (typeof SIG_TAGS)[keyof typeof SIG_TAGS];

export interface Ed25519KeyPair {
  secretKey: Uint8Array;
  publicKey: Uint8Array;
}

export function ed25519Keygen(): Ed25519KeyPair {
  const { secretKey, publicKey } = ed25519.keygen();
  return { secretKey, publicKey };
}

export function ed25519PublicKey(secretKey: Uint8Array): Uint8Array {
  if (!(secretKey instanceof Uint8Array) || secretKey.length !== 32) {
    throw new RangeError('Ed25519 secret key must be 32 bytes');
  }
  return ed25519.getPublicKey(secretKey);
}

export function ed25519Sign(message: Uint8Array, secretKey: Uint8Array): Uint8Array {
  if (!(secretKey instanceof Uint8Array) || secretKey.length !== 32) {
    throw new RangeError('Ed25519 secret key must be 32 bytes');
  }
  return ed25519.sign(message, secretKey);
}

// Strict RFC 8032 (zip215: false): rejects non-canonical S and small-order/non-canonical points,
// so each message has one valid signature per key and verification never throws.
export function ed25519Verify(
  signature: Uint8Array,
  message: Uint8Array,
  publicKey: Uint8Array,
): boolean {
  try {
    if (
      !(signature instanceof Uint8Array) ||
      !(message instanceof Uint8Array) ||
      !(publicKey instanceof Uint8Array) ||
      signature.length !== 64 ||
      publicKey.length !== 32
    ) {
      return false;
    }
    return ed25519.verify(signature, message, publicKey, { zip215: false });
  } catch {
    return false;
  }
}

function taggedMessage(tag: SigTag, payload: Uint8Array): Uint8Array {
  return concatBytes(lpUtf8(tag), payload);
}

export function signTagged(tag: SigTag, payload: Uint8Array, secretKey: Uint8Array): Uint8Array {
  return ed25519Sign(taggedMessage(tag, payload), secretKey);
}

export function verifyTagged(
  tag: SigTag,
  payload: Uint8Array,
  signature: Uint8Array,
  publicKey: Uint8Array,
): boolean {
  try {
    return ed25519Verify(signature, taggedMessage(tag, payload), publicKey);
  } catch {
    return false;
  }
}
