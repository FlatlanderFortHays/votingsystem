// A software passkey authenticator (P-256 / ES256, "none" attestation) whose responses
// @simplewebauthn/server verifies unchanged. Simulated voters, the e2e suite and the authn tests
// use it; Phase 3 will sign ballot challenges with it. Secret keys leave the instance only through
// exportCredentials(), which the local simulator uses to keep its simulated people's passkeys in
// its private, gitignored sim-data/ (DESIGN 20); nothing else ever reads them.
import { p256 } from '@noble/curves/nist.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { randomBytes } from '@noble/hashes/utils.js';
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { encodeCbor, type CborValue } from './cbor.js';

export interface AuthenticatorFlags {
  up: boolean;
  uv: boolean;
  be: boolean;
  bs: boolean;
  at?: boolean;
}

export interface VirtualAuthenticatorOptions {
  origin: string; // written into clientDataJSON
  rpId?: string; // default: options.rp.id / options.rpId
  flags?: Partial<AuthenticatorFlags>; // default { up: true, uv: true, be: true, bs: true }
  aaguid?: Uint8Array; // 16 bytes, default zeros
  signCount?: 'zero' | 'increment'; // default 'zero' (synced passkeys report 0)
  /** Credentials from exportCredentials(), restored in order (each is validated first). */
  credentials?: readonly PersistedCredential[];
}

export const PERSISTED_PASSKEY_FORMAT = 'vs-virtual-passkey/v1';

/** One credential with its secret key, as exportCredentials() returns it. SECRET: never print. */
export interface PersistedCredential {
  format: 'vs-virtual-passkey/v1';
  credentialId: string; // b64u
  rpId: string;
  userHandle: string; // b64u
  publicKeyCose: string; // b64u
  signCount: number;
  secretKey: string; // b64u 32-byte P-256 private scalar: SECRET, never printed
}

export interface CeremonyOverrides {
  origin?: string;
  rpId?: string; // hashed into authenticatorData (simulates a wrong RP ID)
  flags?: Partial<AuthenticatorFlags>;
  type?: string; // clientDataJSON.type
  challenge?: string; // b64u; replaces the options' challenge (simulates replay/mismatch)
  crossOrigin?: boolean; // clientDataJSON.crossOrigin (default false; true simulates an iframe)
  topOrigin?: string; // clientDataJSON.topOrigin (absent by default)
}

export interface StoredCredential {
  credentialId: string; // b64u, 32 random bytes
  rpId: string;
  userHandle: string; // b64u
  publicKeyCose: Uint8Array;
  signCount: number;
}

interface Entry extends StoredCredential {
  secretKey: Uint8Array;
}

const DEFAULT_FLAGS: Readonly<AuthenticatorFlags> = { up: true, uv: true, be: true, bs: true };
const ES256 = -7;
const CREDENTIAL_ID_BYTES = 32;
const TRANSPORTS = ['internal', 'hybrid'];

const b64u = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');
const fromB64u = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'base64url'));
const B64U_RE = /^[A-Za-z0-9_-]*$/;
const MAX_SIGN_COUNT = 0xffffffff;
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

function concat(...parts: readonly Uint8Array[]): Uint8Array {
  let length = 0;
  for (const p of parts) length += p.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function u32be(n: number): Uint8Array {
  return Uint8Array.of((n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
}

function u16be(n: number): Uint8Array {
  return Uint8Array.of((n >>> 8) & 0xff, n & 0xff);
}

function flagsByte(f: AuthenticatorFlags): number {
  return (
    (f.up ? 0x01 : 0) |
    (f.uv ? 0x04 : 0) |
    (f.be ? 0x08 : 0) |
    (f.bs ? 0x10 : 0) |
    (f.at ? 0x40 : 0)
  );
}

/** COSE_Key for a P-256 public key, keys in canonical order: kty, alg, crv, x, y. */
function coseKeyEs256(uncompressed: Uint8Array): Uint8Array {
  if (uncompressed.length !== 65 || uncompressed[0] !== 0x04) {
    throw new Error('expected an uncompressed P-256 public key');
  }
  return encodeCbor(
    new Map<number, number | Uint8Array>([
      [1, 2],
      [3, ES256],
      [-1, 1],
      [-2, uncompressed.slice(1, 33)],
      [-3, uncompressed.slice(33, 65)],
    ]),
  );
}

function clientData(
  type: string,
  challenge: string,
  origin: string,
  overrides: Pick<CeremonyOverrides, 'crossOrigin' | 'topOrigin'>,
): Uint8Array {
  return utf8(
    JSON.stringify({
      type,
      challenge,
      origin,
      crossOrigin: overrides.crossOrigin ?? false,
      ...(overrides.topOrigin !== undefined ? { topOrigin: overrides.topOrigin } : {}),
    }),
  );
}

/** Canonical unpadded base64url of `min`..`max` bytes, else null. */
function strictB64u(value: unknown, min: number, max: number): Uint8Array | null {
  if (typeof value !== 'string' || !B64U_RE.test(value)) return null;
  const bytes = fromB64u(value);
  if (bytes.length < min || bytes.length > max || b64u(bytes) !== value) return null;
  return bytes;
}

/**
 * Validates one persisted credential: field shapes and lengths, and that the secret key derives
 * the stored COSE public key. Throws TypeError('invalid persisted credential') that never echoes
 * any value.
 */
function restoreEntry(c: PersistedCredential): Entry {
  const invalid = (): TypeError => new TypeError('invalid persisted credential');
  if (typeof c !== 'object' || c === null || c.format !== PERSISTED_PASSKEY_FORMAT) throw invalid();
  const credentialId = strictB64u(c.credentialId, 16, 1023);
  const userHandle = strictB64u(c.userHandle, 1, 64);
  const publicKeyCose = strictB64u(c.publicKeyCose, 1, 256);
  const secretKey = strictB64u(c.secretKey, 32, 32);
  if (
    credentialId === null ||
    userHandle === null ||
    publicKeyCose === null ||
    secretKey === null
  ) {
    throw invalid();
  }
  if (typeof c.rpId !== 'string' || c.rpId.length === 0 || c.rpId.length > 253) throw invalid();
  if (!Number.isInteger(c.signCount) || c.signCount < 0 || c.signCount > MAX_SIGN_COUNT) {
    throw invalid();
  }
  let derived: Uint8Array;
  try {
    if (!p256.utils.isValidSecretKey(secretKey)) throw invalid();
    derived = coseKeyEs256(p256.getPublicKey(secretKey, false));
  } catch {
    throw invalid();
  }
  if (b64u(derived) !== c.publicKeyCose) throw invalid();
  return {
    credentialId: c.credentialId,
    rpId: c.rpId,
    userHandle: c.userHandle,
    publicKeyCose: derived,
    signCount: c.signCount,
    secretKey,
  };
}

export class VirtualAuthenticator {
  readonly #origin: string;
  readonly #rpId: string | undefined;
  readonly #flags: Partial<AuthenticatorFlags>;
  readonly #aaguid: Uint8Array;
  readonly #signCount: 'zero' | 'increment';
  readonly #entries: Entry[] = [];

  constructor(options: VirtualAuthenticatorOptions) {
    this.#origin = options.origin;
    this.#rpId = options.rpId;
    this.#flags = { ...options.flags };
    this.#aaguid = options.aaguid ? Uint8Array.from(options.aaguid) : new Uint8Array(16);
    if (this.#aaguid.length !== 16) throw new RangeError('aaguid must be 16 bytes');
    this.#signCount = options.signCount ?? 'zero';
    // Validate all before keeping any, so a bad list leaves nothing half-restored.
    const restored = (options.credentials ?? []).map(restoreEntry);
    this.#entries.push(...restored);
  }

  /**
   * Every stored credential WITH its secret key, oldest first, for the simulator's private
   * sim-data (DESIGN 20). The result is secret: never print or log it.
   */
  exportCredentials(): PersistedCredential[] {
    return this.#entries.map((e) => ({
      format: PERSISTED_PASSKEY_FORMAT,
      credentialId: e.credentialId,
      rpId: e.rpId,
      userHandle: e.userHandle,
      publicKeyCose: b64u(e.publicKeyCose),
      signCount: e.signCount,
      secretKey: b64u(e.secretKey),
    }));
  }

  /** Public parts of every stored credential, oldest first (no secret keys). */
  get credentials(): readonly StoredCredential[] {
    return this.#entries.map((e) => ({
      credentialId: e.credentialId,
      rpId: e.rpId,
      userHandle: e.userHandle,
      publicKeyCose: Uint8Array.from(e.publicKeyCose),
      signCount: e.signCount,
    }));
  }

  createCredential(
    options: PublicKeyCredentialCreationOptionsJSON,
    overrides: CeremonyOverrides & { reuseCredentialId?: string } = {},
  ): RegistrationResponseJSON {
    const rpId = this.#rpId ?? options.rp.id;
    if (rpId === undefined) throw new TypeError('no RP ID in the options or the authenticator');
    if (overrides.reuseCredentialId === undefined) {
      for (const d of options.excludeCredentials ?? []) {
        if (this.#entries.some((e) => e.credentialId === d.id && e.rpId === rpId)) {
          throw new DOMException(
            'a credential in excludeCredentials is stored here',
            'InvalidStateError',
          );
        }
      }
    }
    if (!options.pubKeyCredParams.some((p) => p.alg === ES256)) {
      throw new DOMException('ES256 (-7) is not offered', 'NotSupportedError');
    }

    let entry: Entry;
    let isNew = false;
    if (overrides.reuseCredentialId !== undefined) {
      const found = this.#entries.find((e) => e.credentialId === overrides.reuseCredentialId);
      if (!found) throw new DOMException('no such credential to reuse', 'NotAllowedError');
      entry = found;
    } else {
      const { secretKey } = p256.keygen();
      const publicKey = p256.getPublicKey(secretKey, false);
      entry = {
        credentialId: b64u(randomBytes(CREDENTIAL_ID_BYTES)),
        rpId,
        userHandle: options.user.id,
        publicKeyCose: coseKeyEs256(publicKey),
        signCount: 0,
        secretKey,
      };
      isNew = true;
    }

    const flags: AuthenticatorFlags = {
      ...DEFAULT_FLAGS,
      at: true,
      ...this.#flags,
      ...overrides.flags,
    };
    const credentialIdBytes = fromB64u(entry.credentialId);
    const authenticatorData = concat(
      sha256(utf8(overrides.rpId ?? rpId)),
      Uint8Array.of(flagsByte(flags)),
      u32be(entry.signCount),
      ...(flags.at
        ? [this.#aaguid, u16be(credentialIdBytes.length), credentialIdBytes, entry.publicKeyCose]
        : []),
    );
    const attestationObject = encodeCbor(
      new Map<string, CborValue>([
        ['fmt', 'none'],
        ['attStmt', new Map<CborValue, CborValue>()],
        ['authData', authenticatorData],
      ]),
    );
    const clientDataJSON = clientData(
      overrides.type ?? 'webauthn.create',
      overrides.challenge ?? options.challenge,
      overrides.origin ?? this.#origin,
      overrides,
    );
    if (isNew) this.#entries.push(entry);
    return {
      id: entry.credentialId,
      rawId: entry.credentialId,
      type: 'public-key',
      response: {
        clientDataJSON: b64u(clientDataJSON),
        attestationObject: b64u(attestationObject),
        authenticatorData: b64u(authenticatorData),
        transports: [...TRANSPORTS],
        publicKeyAlgorithm: ES256,
      },
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
    };
  }

  getAssertion(
    options: PublicKeyCredentialRequestOptionsJSON,
    overrides: CeremonyOverrides & { credentialId?: string } = {},
  ): AuthenticationResponseJSON {
    const rpId = this.#rpId ?? options.rpId;
    if (rpId === undefined) throw new TypeError('no RP ID in the options or the authenticator');
    const entry = this.#pick(rpId, options.allowCredentials ?? [], overrides.credentialId);
    if (this.#signCount === 'increment') entry.signCount += 1;

    const flags: AuthenticatorFlags = {
      ...DEFAULT_FLAGS,
      at: false,
      ...this.#flags,
      ...overrides.flags,
    };
    const authenticatorData = concat(
      sha256(utf8(overrides.rpId ?? rpId)),
      Uint8Array.of(flagsByte(flags)),
      u32be(entry.signCount),
    );
    const clientDataJSON = clientData(
      overrides.type ?? 'webauthn.get',
      overrides.challenge ?? options.challenge,
      overrides.origin ?? this.#origin,
      overrides,
    );
    // ES256: ECDSA P-256 over SHA-256(authData || SHA-256(clientDataJSON)), DER encoded.
    const signature = p256.sign(
      concat(authenticatorData, sha256(clientDataJSON)),
      entry.secretKey,
      {
        prehash: true,
        format: 'der',
      },
    );
    return {
      id: entry.credentialId,
      rawId: entry.credentialId,
      type: 'public-key',
      response: {
        clientDataJSON: b64u(clientDataJSON),
        authenticatorData: b64u(authenticatorData),
        signature: b64u(signature),
        userHandle: entry.userHandle,
      },
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
    };
  }

  /** Assertion over an arbitrary challenge (Phase 3 ballots). */
  signChallenge(
    challenge: Uint8Array,
    opts: CeremonyOverrides & { credentialId?: string; rpId?: string } = {},
  ): AuthenticationResponseJSON {
    const options: PublicKeyCredentialRequestOptionsJSON = {
      challenge: b64u(challenge),
      userVerification: 'required',
      allowCredentials: [],
    };
    const rpId = opts.rpId ?? this.#rpId;
    if (rpId !== undefined) options.rpId = rpId;
    return this.getAssertion(options, opts);
  }

  #pick(rpId: string, allow: readonly { id: string }[], credentialId: string | undefined): Entry {
    let entry: Entry | undefined;
    if (credentialId !== undefined) {
      entry = this.#entries.find((e) => e.credentialId === credentialId);
    } else if (allow.length > 0) {
      for (const d of allow) {
        entry = this.#entries.find((e) => e.credentialId === d.id && e.rpId === rpId);
        if (entry) break;
      }
    } else {
      // Discoverable: the most recently created credential for this RP ID.
      entry = this.#entries.findLast((e) => e.rpId === rpId);
    }
    if (!entry) throw new DOMException('no matching credential', 'NotAllowedError');
    return entry;
  }
}
