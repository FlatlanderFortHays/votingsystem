// Thin wrappers around @simplewebauthn/server 14 that pin this project's policy in one place:
// UV required, discoverable credentials, no attestation, EdDSA/ES256/RS256 only, and signature
// counters stored but never enforced (synced passkeys report 0; DESIGN 6).
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { cose, decodeCredentialPublicKey } from '@simplewebauthn/server/helpers';
import { bytesToB64u } from '@vs/crypto/ledger';
import type { AuthenticationResponseJson, RegistrationResponseJson } from '@vs/shared';

export const SUPPORTED_ALGORITHM_IDS: readonly number[] = Object.freeze([-8, -7, -257]);
export const WEBAUTHN_TIMEOUT_MS = 120_000;
export const RP_NAME = 'VotingSystem';

const CREDENTIAL_ID_RE = /^[A-Za-z0-9_-]{22,1366}$/;
const MAX_PUBLIC_KEY_BYTES = 2048;

// simplewebauthn's byte parameters are Uint8Array<ArrayBuffer>; copies satisfy that exactly.
const own = (b: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(b);

/**
 * Whether the ceremony ran in a top-level browsing context of the RP. simplewebauthn 14 accepts
 * `crossOrigin: true` (a cross-origin iframe) when `topOrigin` is absent and never checks it at
 * registration; this RP is never meant to be framed, so a framed ceremony (UI redressing) is
 * refused. Unparseable client data is refused too (simplewebauthn would reject it anyway).
 */
export function clientDataIsTopLevel(clientDataJSON: string): boolean {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(clientDataJSON, 'base64url').toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
    const data = parsed as Record<string, unknown>;
    return data.crossOrigin !== true && data.topOrigin === undefined;
  } catch {
    return false;
  }
}

export interface RpSettings {
  origin: string;
  rpId: string;
}

export function registrationOptions(input: {
  rpId: string;
  userName: string;
  userDisplayName: string;
  userHandle: Uint8Array;
  challenge: Uint8Array;
  exclude: readonly { credentialId: string; transports: readonly string[] }[];
}): Promise<PublicKeyCredentialCreationOptionsJSON> {
  return generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: input.rpId,
    userName: input.userName,
    userID: own(input.userHandle),
    userDisplayName: input.userDisplayName,
    challenge: own(input.challenge),
    timeout: WEBAUTHN_TIMEOUT_MS,
    attestationType: 'none',
    excludeCredentials: input.exclude.map((c) => ({
      id: c.credentialId,
      transports: [...c.transports],
    })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    supportedAlgorithmIDs: [...SUPPORTED_ALGORITHM_IDS],
  });
}

export interface VerifiedCredential {
  credentialId: string;
  publicKey: Uint8Array;
  algorithm: number;
  counter: number;
  transports: string[];
  deviceType: 'singleDevice' | 'multiDevice';
  backedUp: boolean;
  aaguid: string;
}

/** Null when the response does not verify (never throws for a bad response). */
export async function verifyRegistration(input: {
  response: RegistrationResponseJson;
  challenge: Uint8Array;
  rp: RpSettings;
}): Promise<VerifiedCredential | null> {
  if (!clientDataIsTopLevel(input.response.response.clientDataJSON)) return null;
  try {
    const result = await verifyRegistrationResponse({
      // The zod shape is the JSON shape minus unknown keys; only extension outputs are typed wider.
      response: input.response as RegistrationResponseJSON,
      expectedChallenge: bytesToB64u(input.challenge),
      expectedOrigin: input.rp.origin,
      expectedRPID: input.rp.rpId,
      requireUserPresence: true,
      requireUserVerification: true,
      supportedAlgorithmIDs: [...SUPPORTED_ALGORITHM_IDS],
    });
    if (result.verified !== true) return null;
    const info = result.registrationInfo;
    const credential = info.credential;
    if (!CREDENTIAL_ID_RE.test(credential.id)) return null;
    if (credential.id !== input.response.id) return null;
    const publicKey = Uint8Array.from(credential.publicKey);
    if (publicKey.length < 1 || publicKey.length > MAX_PUBLIC_KEY_BYTES) return null;
    const algorithm = decodeCredentialPublicKey(own(publicKey)).get(cose.COSEKEYS.alg);
    if (typeof algorithm !== 'number' || !SUPPORTED_ALGORITHM_IDS.includes(algorithm)) return null;
    return {
      credentialId: credential.id,
      publicKey,
      algorithm,
      counter: credential.counter,
      transports: (credential.transports ?? input.response.response.transports ?? []).slice(0, 10),
      deviceType: info.credentialDeviceType,
      backedUp: info.credentialBackedUp,
      aaguid: info.aaguid,
    };
  } catch {
    return null;
  }
}

export function authenticationOptions(input: {
  rpId: string;
  challenge: Uint8Array;
}): Promise<PublicKeyCredentialRequestOptionsJSON> {
  return generateAuthenticationOptions({
    rpID: input.rpId,
    challenge: own(input.challenge),
    timeout: WEBAUTHN_TIMEOUT_MS,
    userVerification: 'required',
    allowCredentials: [],
  });
}

/** The authenticator's new counter, or null when the assertion does not verify. */
export async function verifyAuthentication(input: {
  response: AuthenticationResponseJson;
  challenge: Uint8Array;
  rp: RpSettings;
  credential: { credentialId: string; publicKey: Uint8Array; transports: readonly string[] };
}): Promise<{ newCounter: number } | null> {
  if (!clientDataIsTopLevel(input.response.response.clientDataJSON)) return null;
  try {
    const result = await verifyAuthenticationResponse({
      response: input.response as AuthenticationResponseJSON,
      expectedChallenge: bytesToB64u(input.challenge),
      expectedOrigin: input.rp.origin,
      expectedRPID: input.rp.rpId,
      credential: {
        id: input.credential.credentialId,
        publicKey: own(input.credential.publicKey),
        // Counters are not enforced: simplewebauthn compares only when either side is > 0.
        counter: 0,
        transports: [...input.credential.transports],
      },
      requireUserVerification: true,
    });
    if (result.verified !== true) return null;
    return { newCounter: result.authenticationInfo.newCounter };
  } catch {
    return null;
  }
}
