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
import {
  AuthenticationResponseJsonSchema,
  RegistrationResponseJsonSchema,
  type AuthenticationResponseJson,
  type RegistrationResponseJson,
  type WebAuthnCreationOptionsJson,
  type WebAuthnRequestOptionsJson,
} from '@vs/shared';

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
