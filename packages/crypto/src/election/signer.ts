// Anything that signs with a domain tag (DESIGN 9). Federal signs manifests and lifecycle records
// with its TierIdentity; tests and tools use signerFromSecretKey.
import { ed25519PublicKey, signTagged, type SigTag } from '../ledger/index.js';

/** Anything that signs with a domain tag. TierIdentity satisfies it structurally. */
export interface TaggedSigner {
  sign(tag: SigTag, payload: Uint8Array): Uint8Array;
}

/** A signer over a private copy of a 32-byte Ed25519 seed (tests, tools). */
export function signerFromSecretKey(secretKey: Uint8Array): TaggedSigner {
  // Validates the length; the copy lives only in this closure, never as a property, so it cannot
  // leak through JSON.stringify or a logger.
  ed25519PublicKey(secretKey);
  const secret = Uint8Array.from(secretKey);
  return Object.freeze({
    sign(tag: SigTag, payload: Uint8Array): Uint8Array {
      return signTagged(tag, payload, secret);
    },
  });
}
