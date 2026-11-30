// K_states: the 32-byte HMAC key the state tiers share for cross-state fingerprints (DESIGN 5,
// spec 1.6). Only state tiers load it; federal and the counties never reference it, which is what
// keeps federal from brute-forcing identities out of the fingerprints it stores.
import { statSync } from 'node:fs';
import { b64uToBytes } from '@vs/crypto/ledger';
import { B64U32_RE } from '@vs/shared';
import { readStatesFpKeyFile, statesFpKeyPath } from '@vs/shared/node';

export const STATES_FP_KEY_ENV = 'STATES_FP_KEY';

function fileExists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * The env value wins when non-empty; otherwise `<keysDir>/states_fp.key`. Throws when neither is
 * usable. Error messages never contain the key.
 */
export function loadStatesFpKey(input: {
  rawEnv: Readonly<Record<string, string | undefined>>;
  keysDir: string;
  warn?: (message: string) => void;
}): Uint8Array {
  const fromEnv = input.rawEnv[STATES_FP_KEY_ENV];
  if (fromEnv !== undefined && fromEnv !== '') {
    if (!B64U32_RE.test(fromEnv)) {
      throw new Error(`${STATES_FP_KEY_ENV} is not a canonical base64url 32-byte key`);
    }
    try {
      return b64uToBytes(fromEnv, 32);
    } catch {
      throw new Error(`${STATES_FP_KEY_ENV} is not a canonical base64url 32-byte key`);
    }
  }
  const path = statesFpKeyPath(input.keysDir);
  if (!fileExists(path)) {
    throw new Error(
      `K_states is missing: run npm run keys:generate (creates keys/states_fp.key) or set ${STATES_FP_KEY_ENV}`,
    );
  }
  const file = readStatesFpKeyFile(path);
  if (process.platform !== 'win32') {
    const mode = statSync(path).mode;
    if ((mode & 0o077) !== 0) {
      input.warn?.(
        `key file ${path} is readable by group/other (mode ${(mode & 0o777).toString(8)}); chmod 600 it`,
      );
    }
  }
  return b64uToBytes(file.secretKey, 32);
}
