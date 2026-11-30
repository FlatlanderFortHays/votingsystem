// Enrollment-code input formatting and the applicant's status code (applicationId.statusToken).
import {
  CROCKFORD_ALPHABET,
  ENROLLMENT_CODE_CHARS,
  StatusTokenSchema,
  UuidSchema,
  groupChars,
  normalizeCodeInput,
} from '@vs/shared';

/**
 * Formats what the user has typed so far as `XXXX-XXXX-XXXX`: accepts lower case, spaces and
 * hyphens, maps O->0 and I/L->1, drops other characters and stops at 12 characters.
 */
export function formatEnrollmentCodeInput(raw: string): string {
  const chars = [...normalizeCodeInput(raw)]
    .filter((c) => CROCKFORD_ALPHABET.includes(c))
    .slice(0, ENROLLMENT_CODE_CHARS)
    .join('');
  return groupChars(chars, 4);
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
