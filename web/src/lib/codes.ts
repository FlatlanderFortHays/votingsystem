// Enrollment-code input formatting and the applicant's status code (applicationId.statusToken).
import {
  CROCKFORD_ALPHABET,
  LONG_ENROLLMENT_CODE_CHARS,
  StatusTokenSchema,
  UuidSchema,
  groupChars,
  normalizeCodeInput,
} from '@vs/shared';

/**
 * Formats what the user has typed so far in groups of 4 (`XXXX-XXXX-XXXX` from the office,
 * `XXXX-XXXX-XXXX-XXXX` from a letter): accepts lower case, spaces and hyphens, maps O->0 and
 * I/L->1, drops other characters and stops at 16 characters.
 */
export function formatEnrollmentCodeInput(raw: string): string {
  const chars = [...normalizeCodeInput(raw)]
    .filter((c) => CROCKFORD_ALPHABET.includes(c))
    .slice(0, LONG_ENROLLMENT_CODE_CHARS)
    .join('');
  return groupChars(chars, 4);
}

/** The placeholder of a code input (both lengths are accepted). */
export const ENROLLMENT_CODE_PLACEHOLDER = 'XXXX-XXXX-XXXX-XXXX';

/**
 * A code's time left for people: '13 days 23 hours' or '2 hours 5 minutes' for a mailed code (14
 * days), 'm:ss' under an hour (an office code, 15 minutes), 'expired' at or below zero.
 */
export function codeTimeLeft(ms: number): string {
  if (!(ms > 0)) return 'expired';
  const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  const totalMinutes = Math.floor(ms / 60_000);
  if (totalMinutes >= 24 * 60) {
    const days = Math.floor(totalMinutes / (24 * 60));
    const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
    return hours === 0 ? plural(days, 'day') : `${plural(days, 'day')} ${plural(hours, 'hour')}`;
  }
  if (totalMinutes >= 60) {
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return minutes === 0
      ? plural(hours, 'hour')
      : `${plural(hours, 'hour')} ${plural(minutes, 'minute')}`;
  }
  const total = Math.ceil(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

export interface StatusHandle {
  applicationId: string;
  statusToken: string;
}

/** The single string shown to the applicant. Neither part contains a '.'. */
export function joinStatusCode(applicationId: string, statusToken: string): string {
  return `${applicationId}.${statusToken}`;
}

/** Parses a pasted status code (surrounding whitespace ignored); null when it is not valid. */
export function splitStatusCode(input: string): StatusHandle | null {
  const compact = input.replace(/\s+/gu, '');
  const parts = compact.split('.');
  if (parts.length !== 2) return null;
  const [rawId, token] = parts as [string, string];
  const applicationId = rawId.toLowerCase();
  if (!UuidSchema.safeParse(applicationId).success) return null;
  if (!StatusTokenSchema.safeParse(token).success) return null;
  return { applicationId, statusToken: token };
}
