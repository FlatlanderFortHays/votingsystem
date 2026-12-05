import { statSync } from 'node:fs';
import {
  b64uToBytes,
  bytesToB64u,
  deriveTierSubkey,
  ed25519PublicKey,
  KEY_TAGS,
  keyedEnrollmentCodeHash,
  signTagged,
  type SigTag,
} from '@vs/crypto/ledger';
import type { TierKind } from '@vs/shared';
import { readTierKeyFile, tierKeyPath } from '@vs/shared/node';

export interface TierIdentity {
  readonly tierId: string;
  readonly kind: TierKind;
  readonly publicKey: Uint8Array;
  readonly publicKeyB64u: string;
  sign(tag: SigTag, payload: Uint8Array): Uint8Array;
  /**
   * The v2 stored hash of an enrollment code (DESIGN 6): HMAC-SHA256 under this tier's code-hash
   * key, derived from the signing seed (KEY_TAGS.enrollmentCodeHash, HKDF with the tier id). The
   * key never leaves this closure, so a copy of the database alone cannot be used to check a
   * guessed code. `canonical`: 12 or 16 Crockford chars (RangeError otherwise).
   */
  enrollmentCodeHash(canonical: string): Uint8Array;
}

export function identityFromSecretKey(
  tierId: string,
  kind: TierKind,
  secretKey: Uint8Array,
): TierIdentity {
  // The secret lives only in this closure: it is never a property, so it cannot leak through
  // JSON.stringify, a logger or an error object.
  const secret = Uint8Array.from(secretKey);
  const publicKey = ed25519PublicKey(secret);
  // Derived here, from the caller's seed, before loadTierIdentity zeroes it; like `secret`, only
  // this closure holds it. No new key file, env var or deploy step.
  const codeHashKey = deriveTierSubkey(secret, KEY_TAGS.enrollmentCodeHash, tierId);
  const publicKeyB64u = bytesToB64u(publicKey);
  return Object.freeze({
    tierId,
    kind,
    publicKey,
    publicKeyB64u,
    sign(tag: SigTag, payload: Uint8Array): Uint8Array {
      return signTagged(tag, payload, secret);
    },
    enrollmentCodeHash(canonical: string): Uint8Array {
      return keyedEnrollmentCodeHash(codeHashKey, canonical);
    },
  });
}

export async function loadTierIdentity(options: {
  tierId: string;
  kind: TierKind;
  keysDir: string;
  envSecretKey: string | null;
  expectedPublicKey: string | null;
  warn?: (m: string) => void;
}): Promise<TierIdentity> {
  const warn = options.warn ?? (() => undefined);
  const { tierId, kind } = options;
  let secretKey: Uint8Array;
  if (options.envSecretKey !== null) {
    try {
      secretKey = b64uToBytes(options.envSecretKey, 32);
    } catch {
      throw new Error('TIER_SIGNING_KEY is not a canonical base64url 32-byte seed');
    }
  } else {
    const path = tierKeyPath(options.keysDir, tierId);
    const file = readTierKeyFile(path);
    if (file.tierId !== tierId) {
      throw new Error(`key file ${path} belongs to tier "${file.tierId}", not "${tierId}"`);
    }
    secretKey = b64uToBytes(file.secretKey, 32);
    if (bytesToB64u(ed25519PublicKey(secretKey)) !== file.publicKey) {
      throw new Error(`key file ${path}: publicKey does not match its secretKey`);
    }
    if (process.platform !== 'win32') {
      const mode = statSync(path).mode;
      if ((mode & 0o077) !== 0) {
        warn(
          `key file ${path} is readable by group/other (mode ${(mode & 0o777).toString(8)}); chmod 600 it`,
        );
      }
    }
  }
  const identity = identityFromSecretKey(tierId, kind, secretKey);
  secretKey.fill(0);
  if (options.expectedPublicKey !== null) {
    if (options.expectedPublicKey !== identity.publicKeyB64u) {
      throw new Error(
        `signing key for ${tierId} does not match the publicKey in the config (have ${identity.publicKeyB64u})`,
      );
    }
  } else {
    warn(`config has no publicKey for ${tierId}; run npm run keys:generate`);
  }
  return identity;
}
