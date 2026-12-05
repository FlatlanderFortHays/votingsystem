// Creating a passkey with a one-time code from a registrar (an enrollment or recovery code) or from
// Become a registrar / Become election admin (site restructure A6). Used by the Register to vote
// flow and both code enrollment pages. Pure: it must not import @simplewebauthn/browser, so the
// passkey creator is injected and web/test covers this under plain Node. The code is never stored
// or logged: it goes to the tier's /passkeys/register/passphrase-challenge (voters only) and
// /passkeys/register/options.
//
// The enrollment passphrase (DESIGN 6): a voter's code first asks the county whether it needs the
// registration's passphrase. If it does, the county releases the key's salt and Argon2id
// parameters with a one-time challenge; this browser re-derives the key from the passphrase
// (injected `prove`: a Web Worker in the page) and signs the challenge, and the county verifies
// the signature against the key stored with the application before it starts the passkey
// ceremony. The passphrase never leaves this device. Staff codes never need one.
import {
  formatEnrollmentCode,
  normalizePassphrase,
  parseEnrollmentCode,
  type PassphraseChallengeResponse,
  type PassphraseProof,
  type PasskeyRegisterVerifyResponse,
  type RegistrationResponseJson,
  type WebAuthnCreationOptionsJson,
} from '@vs/shared';
import { ApiError, type ApiClient } from './api.js';
import type { PassphraseTask } from './passphrase.js';
import type { ProgressMark } from './register-flow.js';

export const ENROLLMENT_CODE_FORMAT_MESSAGE =
  'Enter the code exactly as you received it: 16 characters from a letter (XXXX-XXXX-XXXX-XXXX) or 12 from the office (XXXX-XXXX-XXXX).';

/** The typed code is not a well-formed enrollment code (nothing was sent). */
export class EnrollmentCodeFormatError extends Error {
  constructor() {
    super(ENROLLMENT_CODE_FORMAT_MESSAGE);
    this.name = 'EnrollmentCodeFormatError';
  }
}

/** The county says this code needs the registration's passphrase, and none was given. Only the
 *  challenge request was sent. */
export class PassphraseNeededError extends Error {
  constructor() {
    super('Type your passphrase.');
    this.name = 'PassphraseNeededError';
  }
}

/** The county's answer was for another tier than the one asked (nothing more was sent). */
export class ChallengeCountyError extends Error {
  constructor() {
    super('The county answered for a different county. Reload the page and try again.');
    this.name = 'ChallengeCountyError';
  }
}

/** Where an enrollment is: asking for the challenge, deriving the key and signing, the county's
 *  check (register options), the device's passkey, the county's verification. */
export type EnrollStage = 'challenge' | 'passphrase' | 'options' | 'passkey' | 'verify';

export type ProveTask = Extract<PassphraseTask, { kind: 'prove' }>;
export type PassphraseProver = (
  task: ProveTask,
  onProgress: (fraction: number) => void,
) => Promise<PassphraseProof>;

export interface EnrollOptions {
  /** 'staff': no challenge call, no passphrase (staff codes never need one). */
  audience: 'voter' | 'staff';
  /** The passphrase typed next to the code, or null/empty when none was typed. */
  passphrase: string | null;
  prove: PassphraseProver;
  onStage?: (stage: EnrollStage) => void;
  onProgress?: (fraction: number) => void;
}

/** Signs nothing: for callers that never need a passphrase (staff). */
export const NO_PROVER: PassphraseProver = () =>
  Promise.reject(new Error('no passphrase prover on this page'));

/** True when this code (canonical or typed) is a 16-character letter code, which always needs the
 *  passphrase (DESIGN 6: 16 characters exactly when the registration has a passphrase key). */
export function codeNeedsPassphrase(typed: string): boolean {
  const canonical = parseEnrollmentCode(typed);
  return canonical !== null && canonical.length === 16;
}

/**
 * Whether the typed passphrase stays in the field after a failed enrollment (review PP-9). It is
 * cleared once this attempt used it (`reachedProof`: the key was derived and a challenge signed),
 * whatever failed next (a cancelled passkey prompt, a spent challenge, a rate limit, the network):
 * memory only, cleared after use. It also goes when the county refused it or the code is dead. It
 * stays only when the attempt failed before it was ever used, so that retry needs no retyping.
 */
export function keepPassphraseAfterFailure(reachedProof: boolean, err: unknown): boolean {
  if (reachedProof) return false;
  return !(
    err instanceof ApiError &&
    (err.code === 'passphrase_mismatch' || err.code === 'invalid_code')
  );
}

async function askChallenge(
  api: Pick<ApiClient, 'passphraseChallenge'>,
  tierId: string,
  formatted: string,
): Promise<PassphraseChallengeResponse | null> {
  try {
    return await api.passphraseChallenge(tierId, formatted);
  } catch (err) {
    // A server from before the passphrase has no such route: the code enrolls alone.
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

/**
 * parseEnrollmentCode(typed) null -> EnrollmentCodeFormatError (no API call). Voter: the
 * passphrase challenge first (a 404 means not required); required with an empty passphrase ->
 * PassphraseNeededError; required -> `prove`, then the options with the proof; not required ->
 * the options alone. Staff: the options alone. Then the device's new passkey and the tier's
 * verification. API, prover and device errors propagate unchanged.
 */
export async function enrollWithCode(
  api: Pick<ApiClient, 'passkeyRegisterOptions' | 'passkeyRegisterVerify' | 'passphraseChallenge'>,
  tierId: string,
  typed: string,
  create: (options: WebAuthnCreationOptionsJson) => Promise<RegistrationResponseJson>,
  o: EnrollOptions,
): Promise<PasskeyRegisterVerifyResponse> {
  const canonical = parseEnrollmentCode(typed);
  if (canonical === null) throw new EnrollmentCodeFormatError();
  const enrollmentCode = formatEnrollmentCode(canonical);
  const auth: { enrollmentCode: string; passphraseProof?: PassphraseProof } = { enrollmentCode };

  if (o.audience === 'voter') {
    o.onStage?.('challenge');
    const challenge = await askChallenge(api, tierId, enrollmentCode);
    if (challenge !== null && challenge.countyId !== tierId) throw new ChallengeCountyError();
    if (challenge !== null && challenge.passphraseRequired) {
      const passphrase = o.passphrase ?? '';
      if (normalizePassphrase(passphrase) === '') throw new PassphraseNeededError();
      o.onStage?.('passphrase');
      auth.passphraseProof = await o.prove(
        { kind: 'prove', passphrase, challenge, canonicalCode: canonical },
        o.onProgress ?? (() => undefined),
      );
    }
  }

  o.onStage?.('options');
  const { challengeId, options } = await api.passkeyRegisterOptions(tierId, auth);
  o.onStage?.('passkey');
  const response = await create(options);
  o.onStage?.('verify');
  return api.passkeyRegisterVerify(tierId, challengeId, response);
}

// ---- the visible steps of a passphrase enrollment (glyph and word, never colour alone) ----

export interface EnrollStepRow {
  id: 'challenge' | 'kdf' | 'signed' | 'verified' | 'passkey';
  label: string;
  detail: string;
  mark: ProgressMark;
}

const STAGE_INDEX: Record<EnrollStage | 'done', number> = {
  challenge: 0,
  passphrase: 1,
  options: 2,
  passkey: 3,
  verify: 3,
  done: 4,
};

/**
 * The five lines shown while a code with a passphrase enrolls, marked from the last stage
 * reached. `failed`: the step in progress failed (it is marked failed, the rest not started).
 */
export function enrollSteps(
  stage: EnrollStage | 'done',
  county: string,
  failed: boolean,
): EnrollStepRow[] {
  const at = STAGE_INDEX[stage];
  // Which row is in progress at each stage index (signing finishes with the derivation).
  const currentRow = [0, 1, 3, 4, -1][at] ?? -1;
  const doneBefore = (row: number): boolean => {
    if (row === 2) return at >= 2; // signed: done once the proof exists
    return currentRow === -1 ? true : row < currentRow;
  };
  const rows: Omit<EnrollStepRow, 'mark'>[] = [
    {
      id: 'challenge',
      label: `Asked ${county} for a one-time challenge`,
      detail: "The county released your key's salt only because the code is valid.",
    },
    {
      id: 'kdf',
      label: 'Checked your passphrase in this browser (Argon2id)',
      detail: 'Your passphrase never leaves this device.',
    },
    {
      id: 'signed',
      label: 'Signed the challenge with your passphrase key',
      detail: "The signature binds the county, this code and the challenge's expiry.",
    },
    {
      id: 'verified',
      label: `${county} verified the signature against the key stored with your application`,
      detail: 'Only then does the county start the passkey ceremony.',
    },
    {
      id: 'passkey',
      label: 'Passkey created',
      detail: 'Your device made a passkey for this site.',
    },
  ];
  return rows.map((r, i) => {
    let mark: ProgressMark;
    if (doneBefore(i)) mark = 'done';
    else if (i === currentRow) mark = failed ? 'failed' : 'current';
    else mark = 'pending';
    return { ...r, mark };
  });
}
