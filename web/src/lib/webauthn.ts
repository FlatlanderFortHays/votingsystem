// Thin wrappers around @simplewebauthn/browser. The server's options (already validated by the API
// client) are handed to the library unchanged; the library's result is validated with the shared
// schema before it is sent back.
import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import { bytesToB64u } from '@vs/crypto';
import {
  AuthenticationResponseJsonSchema,
  RegistrationResponseJsonSchema,
  type AuthenticationResponseJson,
  type RegistrationResponseJson,
  type WebAuthnCreationOptionsJson,
  type WebAuthnRequestOptionsJson,
} from '@vs/shared';
import type { AssertionSigner, CredentialCreator } from '@vs/voting-client';

export function passkeysSupported(): boolean {
  try {
    return browserSupportsWebAuthn();
  } catch {
    return false;
  }
}

export async function createPasskey(
  options: WebAuthnCreationOptionsJson,
): Promise<RegistrationResponseJson> {
  const result = await startRegistration({
    optionsJSON: options as unknown as PublicKeyCredentialCreationOptionsJSON,
  });
  const parsed = RegistrationResponseJsonSchema.safeParse(result);
  if (!parsed.success) throw new Error('The browser returned an unexpected passkey response.');
  return parsed.data;
}

export async function getPasskeyAssertion(
  options: WebAuthnRequestOptionsJson,
): Promise<AuthenticationResponseJson> {
  const result = await startAuthentication({
    optionsJSON: options as unknown as PublicKeyCredentialRequestOptionsJSON,
  });
  const parsed = AuthenticationResponseJsonSchema.safeParse(result);
  if (!parsed.success) throw new Error('The browser returned an unexpected passkey response.');
  return parsed.data;
}

/** The voting passkey is created like any passkey (the county's options, UV required). */
export const createVotingPasskey: CredentialCreator = createPasskey;

/**
 * Signs the cast challenge (DESIGN 10.2) with the voting passkey: only the alias's active voting
 * key is allowed, user verification is required, and the result is validated before use.
 */
export const signWithVotingKey: AssertionSigner = async ({
  challenge,
  rpId,
  allowCredentialIds,
}) => {
  const result = await startAuthentication({
    optionsJSON: {
      challenge: bytesToB64u(challenge),
      rpId,
      allowCredentials: allowCredentialIds.map((id) => ({ id, type: 'public-key' })),
      userVerification: 'required',
      timeout: 120_000,
    },
  });
  const parsed = AuthenticationResponseJsonSchema.safeParse(result);
  if (!parsed.success) throw new Error('The browser returned an unexpected passkey response.');
  return {
    credentialId: parsed.data.id,
    authenticatorData: parsed.data.response.authenticatorData,
    clientDataJSON: parsed.data.response.clientDataJSON,
    signature: parsed.data.response.signature,
  };
};
