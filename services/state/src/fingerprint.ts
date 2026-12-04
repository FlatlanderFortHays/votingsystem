// The keyed cross-state fingerprint a state sends to federal (DESIGN 5 step 5, spec 11.5):
//   fp = HMAC-SHA256(K_states, lp("vs/fp/v1") || lp(nameKey) || lp(dateOfBirth) || lp(ssn4))
// with the shared normalisation, so "Straße Müller" and "STRASSE MÜLLER" give the same fp.
// Only this value (never the identity) leaves the state for federal.
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, lpUtf8 } from '@vs/crypto/ledger';
import { LEGACY_REGISTRATION_YEAR, nameKey, type IdentityInput } from '@vs/shared';

/** The layout for registration year 2026 (LEGACY_REGISTRATION_YEAR). */
export const FP_TAG = 'vs/fp/v1';
/** Every other year: the year is in the HMAC input. */
export const FP_TAG_V2 = 'vs/fp/v2';
export const KEY_CHECK_TAG = 'vs/fp-keycheck/v1';

export type FingerprintFields = Pick<
  IdentityInput,
  'givenName' | 'familyName' | 'dateOfBirth' | 'ssn4'
>;

export function fingerprintPreimage(
  identity: FingerprintFields,
  registrationYear: number,
): Uint8Array {
  if (!Number.isInteger(registrationYear)) throw new RangeError('the year must be an integer');
  const person = [
    lpUtf8(nameKey(identity.givenName, identity.familyName)),
    lpUtf8(identity.dateOfBirth),
    lpUtf8(identity.ssn4),
  ];
  if (registrationYear === LEGACY_REGISTRATION_YEAR) return concatBytes(lpUtf8(FP_TAG), ...person);
  return concatBytes(lpUtf8(FP_TAG_V2), lpUtf8(String(registrationYear)), ...person);
}

export function computeFingerprint(
  statesKey: Uint8Array,
  identity: FingerprintFields,
  registrationYear: number,
): Uint8Array {
  if (statesKey.length !== 32) throw new RangeError('K_states must be 32 bytes');
  return Uint8Array.from(hmac(sha256, statesKey, fingerprintPreimage(identity, registrationYear)));
}

/**
 * The public key-check value of K_states, sent with every fingerprint so federal can tell when a
 * state runs with a different K_states (its fps would never match: S10 would silently stop
 * working). A PRF output on a fixed, domain-separated input: it reveals nothing about the key, and
 * no fingerprint preimage (which starts with lp("vs/fp/v1") or lp("vs/fp/v2")) can equal it.
 */
export function statesKeyCheck(statesKey: Uint8Array): Uint8Array {
  if (statesKey.length !== 32) throw new RangeError('K_states must be 32 bytes');
  return Uint8Array.from(hmac(sha256, statesKey, lpUtf8(KEY_CHECK_TAG)));
}
