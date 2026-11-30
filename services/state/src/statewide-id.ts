// Statewide voter id: 16 random Crockford characters (80 bits) in four groups, e.g.
// 'K3QZ-7M2A-PX9D-4RTB'. Random, so it reveals nothing about the voter or the order of registration.
import { randomBytes } from '@vs/crypto/ledger';
import { crockfordFromRandomBytes, groupChars, STATEWIDE_ID_CHARS } from '@vs/shared';

export function newStatewideId(): string {
  return groupChars(crockfordFromRandomBytes(randomBytes(STATEWIDE_ID_CHARS)), 4);
}
