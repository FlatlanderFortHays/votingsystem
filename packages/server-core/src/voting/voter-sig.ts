// The voter's voting-passkey checks every tier shares (DESIGN 10.3 steps 3 and 4): the alias is in
// this tier's roster with the credential as its ACTIVE key, and a WebAuthn assertion by that key
// over a given challenge verifies (origin, RP ID hash, UP + UV, signature). Used unchanged by the
// intake (the cast challenge) and by POST /ballots/spoiled (the spoil challenge).
import type { WebAuthnAssertionWire } from '@vs/shared';
import { verifyAuthentication } from '../auth/webauthn.js';
import type { TierContext } from '../extension.js';
import { HttpError } from '../http.js';
import { rosterKeysOf, type RosterKeyRow } from './roster-store.js';

/** Step 3: 403 not_in_roster (no key for the alias) or 403 credential_not_active. */
export async function requireActiveVotingKey(
  ctx: TierContext,
  i: { electionId: string; countyId: string; alias: string; credentialId: string },
): Promise<RosterKeyRow> {
  const keys = await rosterKeysOf(ctx.pool, i.electionId, i.countyId, i.alias);
  if (keys.length === 0) {
    throw new HttpError(403, 'not_in_roster', 'this alias is not in the roster of the county');
  }
  const key = keys.find((k) => k.credentialId === i.credentialId);
  if (key === undefined || key.status !== 'active') {
    throw new HttpError(403, 'credential_not_active', 'this voting passkey is not active');
  }
  return key;
}

/** Step 4 (second half): the assertion by `key` over `challenge`, else 403 assertion_invalid. */
export async function requireVotingKeyAssertion(
  ctx: TierContext,
  key: RosterKeyRow,
  webauthn: WebAuthnAssertionWire,
  challenge: Uint8Array,
): Promise<void> {
  const verified = await verifyAuthentication({
    response: {
      id: webauthn.credentialId,
      rawId: webauthn.credentialId,
      type: 'public-key',
      response: {
        authenticatorData: webauthn.authenticatorData,
        clientDataJSON: webauthn.clientDataJSON,
        signature: webauthn.signature,
      },
      clientExtensionResults: {},
    },
    challenge,
    rp: { origin: ctx.web.origin, rpId: ctx.web.rpId },
    credential: { credentialId: key.credentialId, publicKey: key.publicKey, transports: [] },
  });
  if (verified === null) {
    throw new HttpError(403, 'assertion_invalid', 'the voting passkey signature does not verify');
  }
}
