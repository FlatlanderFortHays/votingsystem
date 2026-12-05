// The enrollment passphrase (DESIGN 5, 6): rules, texts, KDF constants and wire schemas. The
// passphrase itself never leaves the voter's device: the browser turns it into an Ed25519 key with
// Argon2id (@vs/crypto/passphrase) and sends the county only the public half, the salt and the
// parameters. Browser-safe (zod and pure functions only).
import { z } from 'zod';
import { B64U16_RE, B64u32Schema } from './primitives.js';

export const PASSPHRASE_MIN_CHARS = 12; // code points after normalization
export const PASSPHRASE_MIN_WORDS = 3; // space-separated words of >= PASSPHRASE_MIN_WORD_CHARS
export const PASSPHRASE_MIN_WORD_CHARS = 3;
export const PASSPHRASE_MAX_CHARS = 200;

/** The parameters the website always uses (Argon2id, RFC 9106; version 19 = 0x13). */
export const PASSPHRASE_KDF = {
  algorithm: 'argon2id',
  version: 19,
  memoryKiB: 32768,
  iterations: 3,
  parallelism: 1,
} as const;

/**
 * What the county accepts (it cannot check the client ran them). The lower bounds are the OWASP
 * minimum (m = 19 MiB, t = 2), so a client can't register a trivially cheap key; the upper bounds
 * stop a county (or a forged answer) from making a browser allocate or spin for long.
 */
export const PASSPHRASE_KDF_BOUNDS = {
  algorithm: 'argon2id',
  version: 19,
  memoryKiB: { min: 19456, max: 65536 },
  iterations: { min: 2, max: 8 },
  parallelism: 1,
} as const;

export const PASSPHRASE_SALT_BYTES = 16;
export const PASSPHRASE_CHALLENGE_TTL_MS = 120_000;
/** Wrong passphrase proofs per code; the last one cancels (supersedes) the code. */
export const PASSPHRASE_MAX_FAILURES = 5;

/** NFKC, trimmed, inner whitespace collapsed to one space. Case is kept. Idempotent. */
export function normalizePassphrase(input: string): string {
  if (typeof input !== 'string') return '';
  return input.normalize('NFKC').trim().replace(/\s+/gu, ' ');
}

/** Length in code points (call on a normalized passphrase). */
export function passphraseLength(normalized: string): number {
  return [...normalized].length;
}

/** Number of space-separated words of at least PASSPHRASE_MIN_WORD_CHARS code points. */
export function passphraseWords(normalized: string): number {
  let n = 0;
  for (const w of normalized.split(' ')) {
    if ([...w].length >= PASSPHRASE_MIN_WORD_CHARS) n += 1;
  }
  return n;
}

function meetsMinimum(n: string): boolean {
  return passphraseLength(n) >= PASSPHRASE_MIN_CHARS || passphraseWords(n) >= PASSPHRASE_MIN_WORDS;
}

function nameKey(s: string): string {
  return normalizePassphrase(s)
    .toLowerCase()
    .replace(/[\s\-'’.,]/gu, '');
}

export type PassphraseIssue = 'empty' | 'too_short' | 'too_long' | 'same_as_name';

/**
 * null when acceptable. Checks in order: empty, too_long, too_short, same_as_name (first hit
 * wins). `names` null: no name check (the enroll pages, which don't know the name).
 */
export function passphraseIssue(
  passphrase: string,
  names: { givenName: string; familyName: string } | null,
): PassphraseIssue | null {
  const n = normalizePassphrase(passphrase);
  if (n === '') return 'empty';
  if (passphraseLength(n) > PASSPHRASE_MAX_CHARS) return 'too_long';
  if (!meetsMinimum(n)) return 'too_short';
  if (names !== null) {
    const key = nameKey(n);
    const { givenName, familyName } = names;
    const forms = [
      givenName,
      familyName,
      `${givenName} ${familyName}`,
      `${familyName} ${givenName}`,
    ];
    for (const form of forms) {
      const k = nameKey(form);
      if (k !== '' && k === key) return 'same_as_name';
    }
  }
  return null;
}

export type ConfirmIssue = 'confirm_empty' | 'confirm_mismatch';

/** Compares the normalized forms. */
export function confirmIssue(passphrase: string, confirm: string): ConfirmIssue | null {
  const c = normalizePassphrase(confirm);
  if (c === '') return 'confirm_empty';
  if (c !== normalizePassphrase(passphrase)) return 'confirm_mismatch';
  return null;
}

export const PASSPHRASE_ISSUE_TEXT: Readonly<Record<PassphraseIssue | ConfirmIssue, string>> = {
  empty: 'Choose a passphrase.',
  too_short: 'Use at least 12 characters, or at least 3 words of 3 or more letters each.',
  too_long: 'Use at most 200 characters.',
  same_as_name: "Don't use your name as your passphrase.",
  confirm_empty: 'Type the passphrase again.',
  confirm_mismatch: "The two passphrases don't match.",
};

export type PassphraseStrength = 'too_short' | 'okay' | 'good' | 'strong';

/** A hint only (never blocks). Shown when passphraseIssue is not 'empty'. */
export function passphraseStrength(passphrase: string): PassphraseStrength {
  const n = normalizePassphrase(passphrase);
  if (!meetsMinimum(n)) return 'too_short';
  const length = passphraseLength(n);
  const words = passphraseWords(n);
  if (length >= 24 || (words >= 4 && length >= 20)) return 'strong';
  if (length >= 16 || words >= 4) return 'good';
  return 'okay';
}

export const PASSPHRASE_STRENGTH_TEXT: Readonly<Record<PassphraseStrength, string>> = {
  too_short: 'Strength: too short',
  okay: 'Strength: okay. Longer is stronger: 4 or more random words is better.',
  good: 'Strength: good',
  strong: 'Strength: strong',
};

export const PASSPHRASE_RULE_HINT =
  "At least 12 characters, or 3 or more words (for example four random words). Not your name. Capitals count; extra spaces don't.";

/** The one generic answer to every wrong passphrase proof (never says what failed). */
export const PASSPHRASE_MISMATCH_MESSAGE = 'That passphrase does not match this code';

export const PassphraseKdfSchema = z.strictObject({
  algorithm: z.literal(PASSPHRASE_KDF_BOUNDS.algorithm),
  version: z.literal(PASSPHRASE_KDF_BOUNDS.version),
  memoryKiB: z
    .int()
    .min(PASSPHRASE_KDF_BOUNDS.memoryKiB.min)
    .max(PASSPHRASE_KDF_BOUNDS.memoryKiB.max),
  iterations: z
    .int()
    .min(PASSPHRASE_KDF_BOUNDS.iterations.min)
    .max(PASSPHRASE_KDF_BOUNDS.iterations.max),
  parallelism: z.literal(PASSPHRASE_KDF_BOUNDS.parallelism),
  salt: z.string().regex(B64U16_RE), // 16 bytes, base64url
});
export const PassphraseKeySchema = z.strictObject({
  publicKey: B64u32Schema, // Ed25519, 32 bytes
  kdf: PassphraseKdfSchema,
});

export type PassphraseKdf = z.infer<typeof PassphraseKdfSchema>;
export type PassphraseKey = z.infer<typeof PassphraseKeySchema>;
