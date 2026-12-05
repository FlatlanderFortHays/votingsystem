// The enrollment passphrase in the browser (DESIGN 5, 6, 15). Pure: no DOM, no Worker, no storage,
// so web/test runs it under Node. passphrase.worker.ts runs it off the main thread (mode 'sync');
// passphrase-runner.ts falls back to the main thread (mode 'async', which yields every 10 ms).
//
// - register: Argon2id (always PASSPHRASE_KDF) over the normalized passphrase with a fresh random
//   salt; the result is an Ed25519 seed whose public half, with the salt and the parameters, is all
//   that goes to the county with the application.
// - prove: the same derivation with the salt and parameters the county released for this code,
//   then a signature over the county's one-time challenge, bound to the county, the purpose, the
//   challenge's expiry and the code (SIG_TAGS.enrollProof).
// The seed is zeroed inside @vs/crypto/passphrase before these return. The passphrase is never
// stored, logged or sent anywhere; JavaScript strings can't be wiped, so callers drop their
// references as soon as a task is done.
import { b64uToBytes, bytesToB64u } from '@vs/crypto';
import { kdfParamsInBounds, passphraseKeyFor, provePassphrase } from '@vs/crypto/passphrase';
import {
  confirmIssue,
  PASSPHRASE_ISSUE_TEXT,
  PASSPHRASE_KDF,
  PASSPHRASE_SALT_BYTES,
  PASSPHRASE_STRENGTH_TEXT,
  passphraseIssue,
  passphraseStrength,
  type PassphraseChallengeRequired,
  type PassphraseKey,
  type PassphraseProof,
} from '@vs/shared';

export type PassphraseTask =
  | { kind: 'register'; passphrase: string; salt: Uint8Array }
  | {
      kind: 'prove';
      passphrase: string;
      challenge: PassphraseChallengeRequired;
      canonicalCode: string;
    };

export type PassphraseTaskResult =
  { kind: 'register'; passphraseKey: PassphraseKey } | { kind: 'prove'; proof: PassphraseProof };

export interface PassphraseTaskOptions {
  /** 'sync' in a Web Worker; 'async' on the main thread (argon2idAsync yields every 10 ms). */
  mode: 'sync' | 'async';
  onProgress?: (fraction: number) => void;
}

/** The county's parameters are outside what this site accepts (never derived with). */
export class PassphraseParamsError extends RangeError {
  constructor() {
    super("The county's passphrase parameters are outside the accepted bounds.");
    this.name = 'PassphraseParamsError';
  }
}

/**
 * Runs one task. RangeError (before any Argon2 work) for a salt that is not 16 bytes, an empty
 * passphrase, a malformed challenge or code, or (PassphraseParamsError) county parameters out of
 * bounds. The answer holds public data only.
 */
export async function runPassphraseTask(
  task: PassphraseTask,
  opts: PassphraseTaskOptions,
): Promise<PassphraseTaskResult> {
  const derive = {
    mode: opts.mode,
    ...(opts.onProgress !== undefined ? { onProgress: opts.onProgress } : {}),
  };
  if (task.kind === 'register') {
    if (!(task.salt instanceof Uint8Array) || task.salt.length !== PASSPHRASE_SALT_BYTES) {
      throw new RangeError(`the passphrase salt must be ${PASSPHRASE_SALT_BYTES} bytes`);
    }
    const publicKey = await passphraseKeyFor(task.passphrase, task.salt, PASSPHRASE_KDF, derive);
    return {
      kind: 'register',
      passphraseKey: {
        publicKey: bytesToB64u(publicKey),
        kdf: { ...PASSPHRASE_KDF, salt: bytesToB64u(task.salt) },
      },
    };
  }
  const c = task.challenge;
  const params = {
    algorithm: c.kdf.algorithm,
    version: c.kdf.version,
    memoryKiB: c.kdf.memoryKiB,
    iterations: c.kdf.iterations,
    parallelism: c.kdf.parallelism,
  };
  // The schema bounds them already; checked again so a forged answer can never make this browser
  // allocate or spin for long.
  if (!kdfParamsInBounds(params)) throw new PassphraseParamsError();
  const salt = b64uToBytes(c.kdf.salt, PASSPHRASE_SALT_BYTES);
  const expiresAtMs = Date.parse(c.expiresAt);
  const signature = await provePassphrase(
    task.passphrase,
    salt,
    params,
    {
      countyId: c.countyId,
      challengeId: c.challengeId,
      challenge: b64uToBytes(c.challenge, 32),
      expiresAtMs,
      canonicalCode: task.canonicalCode,
    },
    derive,
  );
  return {
    kind: 'prove',
    proof: {
      challengeId: c.challengeId,
      challenge: c.challenge,
      signature: bytesToB64u(signature),
    },
  };
}

// ---- texts (DESIGN 15) ----

export const PASSPHRASE_NOTE =
  "You'll need it together with the code from your letter. Nobody can look it up for you: if " +
  'you forget it, re-register in person (Lost your passkey?).';
export const PASSPHRASE_MEASURE =
  'Your passphrase never leaves this device. This browser turns it into a key (Argon2id, 32 MiB, ' +
  "about a second) and sends the county only the key's public half.";
export const PASSPHRASE_RECOVER_NOTE = 'Your recovery code will need this new passphrase.';
export const PASSPHRASE_PREPARING = 'Preparing your passphrase key… (Argon2id in this browser)';
export const PASSPHRASE_KEY_FAILED =
  'Your passphrase key could not be made in this browser. Try again.';
export const PASSPHRASE_CHECK_IN_NOTE =
  "Your application carries your passphrase key's public half; the county stores it with your " +
  'application.';
export const PASSPHRASE_PROOF_NOTE =
  'In a real election the code arrives by mail. Your passphrase never leaves this device: it ' +
  'unlocks a key that signs a one-time challenge from the county.';
export const PASSPHRASE_CHECKING = 'Checking your passphrase…';
export const PASSPHRASE_ENTRY_EMPTY = 'Type your passphrase.';
export const PASSPHRASE_ENTRY_MISMATCH = 'That passphrase does not match this code.';
export const PASSPHRASE_ENTRY_LIMIT_HINT =
  'After 5 wrong passphrases the code is cancelled and you need a new code.';
// review PP-7: a code from Lost your passkey? needs the new passphrase chosen there; every other
// code (a letter, a registrar's) needs the one chosen when registering, even after a recovery.
export const PASSPHRASE_ENROLL_HINT =
  'Use the passphrase you chose when you registered. Only a code from Lost your passkey? needs ' +
  'the new one you chose there. Forgot it? Nobody can look it up: use Lost your passkey? to ' +
  'choose a new one.';
/** Under the passphrase field of the "Lost your passkey?" code (walkthrough: say which one). */
export const PASSPHRASE_RECOVERY_CODE_HINT =
  'Use the new passphrase you chose for this recovery, not the old one.';
export const REGISTRAR_LONG_CODE_NOTE =
  'This code needs the passphrase the voter chose when registering, not one set later in Lost ' +
  'your passkey?. In a real election it is mailed to the registered address; it expires in 14 ' +
  "days. The voter can't recover a forgotten passphrase here: they use Lost your passkey?, " +
  'which sets a new one for its own code.';

export interface PassphraseFieldErrors {
  passphrase: string | null;
  confirm: string | null;
}

/**
 * The errors shown next to the two fields on submit (PASSPHRASE_ISSUE_TEXT): the rules (with the
 * typed name, so the passphrase can't be the voter's name) and the confirm field. Both null: ok.
 */
export function passphraseFieldErrors(
  passphrase: string,
  confirm: string,
  names: { givenName: string; familyName: string } | null,
): PassphraseFieldErrors {
  const issue = passphraseIssue(passphrase, names);
  const c = confirmIssue(passphrase, confirm);
  return {
    passphrase: issue === null ? null : PASSPHRASE_ISSUE_TEXT[issue],
    confirm: c === null ? null : PASSPHRASE_ISSUE_TEXT[c],
  };
}

/** The strength line under the field (a hint, never blocking); null while the field is empty. */
export function strengthLine(passphrase: string): string | null {
  if (passphraseIssue(passphrase, null) === 'empty') return null;
  return PASSPHRASE_STRENGTH_TEXT[passphraseStrength(passphrase)];
}

/** The register step's fieldset legend. */
export function passphraseLegend(mode: 'register' | 'recover'): string {
  return mode === 'recover' ? 'Choose a new passphrase' : 'Choose a passphrase';
}
