// Check my vote (DESIGN 10.5; Phase 4b spec 5.5): what the voter types (a tracking code as the
// ballot page showed it, or the base64url tc of a receipt) and the three answers in words. Pure: no
// DOM, no Vite, nothing stored, so web/test covers it under plain Node.
import { bytesToB64u, parseTrackingCode } from '@vs/crypto';
import { B64U32_RE } from '@vs/shared';
import type { CheckLine } from '@vs/voting-client';

export const TRACKING_CODE_HELP =
  'A tracking code has 52 characters in 13 groups of 4 (dashes and spaces are optional; O reads ' +
  'as 0, I and L as 1).';

/**
 * A tracking code in the ballot page's form (Crockford base32, 13 groups of 4; dashes, spaces and
 * lower case allowed, O -> 0, I/L -> 1), or the 43-character base64url tc of a receipt.
 */
export function parseCheckInput(
  text: string,
): { ok: true; tc: string } | { ok: false; message: string } {
  const t = text.trim();
  if (t === '') return { ok: false, message: 'Enter a tracking code.' };
  if (B64U32_RE.test(t)) return { ok: true, tc: t };
  const compact = t.replace(/[\s-]+/g, '');
  if (compact.length !== 52) {
    return {
      ok: false,
      message: `That is not a tracking code: it has ${compact.length} characters. ${TRACKING_CODE_HELP}`,
    };
  }
  try {
    return { ok: true, tc: bytesToB64u(parseTrackingCode(t)) };
  } catch {
    return {
      ok: false,
      message:
        'That is not a valid tracking code: it uses the digits and the letters A to Z except U ' +
        '(check for a mistyped character).',
    };
  }
}

/** One tier's answer in words, e.g. "County Vote (Dallas County) - Recorded ✓ (current, board #57)". */
export function checkLineText(line: CheckLine, label: string): string {
  return `${label} - ${checkStateText(line)}`;
}

export function checkStateText(line: CheckLine): string {
  const board = line.boardSeq === null ? '' : `, board #${line.boardSeq}`;
  switch (line.state) {
    case 'active':
      return `Recorded ✓ (current${board})`;
    case 'superseded':
      return `Replaced by a later ballot${line.boardSeq === null ? '' : ` (board #${line.boardSeq})`}`;
    case 'spoiled':
      return 'Spoiled (audited, never counted)';
    case 'not_found':
      return 'Not found';
    case 'invalid':
      return line.problem === 'bad_signature'
        ? 'Invalid signature ✗'
        : `Invalid answer ✗ (${line.problem ?? 'unknown'})`;
    case 'unreachable':
      return 'Did not answer';
    case 'error':
      return `Error (${line.problem ?? 'unknown'})`;
  }
}

/** True for the answers shown in red (a tier that answered something it should not have). */
export function checkLineBad(line: CheckLine): boolean {
  return line.state === 'invalid';
}
