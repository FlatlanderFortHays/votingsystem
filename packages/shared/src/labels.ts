// Team names and election names (Phase 5a, DESIGN 7): free text chosen when an election is
// created, carried in the federal-signed manifest (version 2). Every verifier still pins the
// contest STRUCTURE to the config template (template.ts); these bounds make the free text safe to
// show: no control, format or bidi-override characters, no line breaks, trimmed, NFC, and unique
// within a contest ignoring case. Untrusted text: never logged, rendered only as text.
// Browser-safe (zod only).
import { z } from 'zod';
import type { BallotTemplateContest } from './config.js';
import type { ManifestContest } from './manifest.js';
import { ContestIdSchema, OptionIdSchema } from './primitives.js';
import { templateContests, type OptionRef } from './template.js';

export const OPTION_LABEL_MAX_CHARS = 40;
export const ELECTION_TITLE_MAX_CHARS = 80;

/**
 * Letters, marks, numbers, punctuation, symbols and the ASCII space; nothing else (no control,
 * format/bidi-override, line or paragraph separators, other whitespace, private use, surrogates).
 */
export const FREE_TEXT_CHARS_RE = /^[\p{L}\p{M}\p{N}\p{P}\p{S} ]+$/u;

/**
 * Characters that pass FREE_TEXT_CHARS_RE yet render as nothing or as blank space, so two names
 * could look identical or a name could look empty: every Default_Ignorable_Code_Point (the
 * combining grapheme joiner U+034F, the variation selectors, the Hangul fillers U+115F, U+1160,
 * U+3164 and U+FFA0, ...) and U+2800 BRAILLE PATTERN BLANK. The one exception is U+FE0F (emoji
 * presentation) directly after a pictographic character, as phones type it ("\u2600\uFE0F").
 */
const INVISIBLE_RE = /[\p{Default_Ignorable_Code_Point}\u2800]/u;
/** U+FE0F right after a pictographic character: the one ignorable a name may hold. */
const EMOJI_PRESENTATION_RE = /(?<=\p{Extended_Pictographic})\uFE0F/gu;
/** At least one visible letter or number, so a name is never only punctuation, marks or symbols. */
const LETTER_OR_NUMBER_RE = /[\p{L}\p{N}]/u;

function hasInvisible(value: string): boolean {
  return INVISIBLE_RE.test(value.replace(EMOJI_PRESENTATION_RE, ''));
}

/** null when `value` is acceptable free text of at most `maxChars` code points, else a reason. */
export function freeTextProblem(value: string, maxChars: number): string | null {
  if (value === '') return 'is empty';
  if (value !== value.trim()) return 'has spaces at the start or end';
  if (value !== value.normalize('NFC')) return 'is not in Unicode NFC form';
  if ([...value].length > maxChars) return `is longer than ${maxChars} characters`;
  if (!FREE_TEXT_CHARS_RE.test(value)) return 'contains a character that is not allowed';
  if (hasInvisible(value)) return 'contains an invisible character';
  if (/^\p{M}/u.test(value)) return 'starts with a combining mark';
  if (!LETTER_OR_NUMBER_RE.test(value)) return 'has no letter or number';
  return null;
}

function freeText(maxChars: number, what: string) {
  return z.string().superRefine((value, ctx) => {
    const problem = freeTextProblem(value, maxChars);
    if (problem !== null) ctx.addIssue({ code: 'custom', message: `${what} ${problem}` });
  });
}

/** A team (option) name: 1..40 code points of safe free text. */
export const OptionLabelSchema = freeText(OPTION_LABEL_MAX_CHARS, 'label');
/** An election's name: 1..80 code points of safe free text. */
export const ElectionTitleSchema = freeText(ELECTION_TITLE_MAX_CHARS, 'name');

/**
 * Uniqueness key within one contest: a visual skeleton, so names that look the same collide.
 * Compatibility forms fold (NFKC: full-width "\uFF22lue" is "Blue"), ignorable characters and
 * U+2800 drop out, and case is ignored. Homoglyphs across scripts (Latin "a" and Cyrillic "\u0430")
 * remain distinct: a residual risk (THREAT_MODEL S41).
 */
export function labelKey(label: string): string {
  return label
    .normalize('NFKC')
    .replace(/[\p{Default_Ignorable_Code_Point}\u2800]/gu, '')
    .toLowerCase();
}

export const OptionLabelRefSchema = z.strictObject({
  contestId: ContestIdSchema,
  optionId: OptionIdSchema,
  label: OptionLabelSchema,
});
export type OptionLabelRef = z.infer<typeof OptionLabelRefSchema>;

/** The first label of the contest whose labelKey repeats an earlier one, else null. */
export function duplicateLabel(contest: Pick<ManifestContest, 'options'>): string | null {
  const seen = new Set<string>();
  for (const option of contest.options) {
    const key = labelKey(option.label);
    if (seen.has(key)) return option.label;
    seen.add(key);
  }
  return null;
}

export type LabelResult =
  | { ok: true; contests: ManifestContest[] }
  | { ok: false; code: 'unknown_option_label' | 'duplicate_label'; detail: string };

/**
 * templateContests(template, includeOptional) with optionLabels applied, then every contest's
 * effective labels (overrides + template defaults) checked for case-insensitive duplicates. A ref
 * naming an option that is not on this ballot (unknown contest or option, or an optional option
 * not included) or listed twice -> unknown_option_label. includeOptional must already be valid
 * (templateContests may throw ConfigError). Never throws for label problems; label bounds are the
 * schemas' job.
 */
export function labelledBallotContests(
  template: readonly BallotTemplateContest[],
  includeOptional: readonly OptionRef[],
  optionLabels: readonly OptionLabelRef[],
): LabelResult {
  const contests = templateContests(template, includeOptional);
  const seen = new Set<string>();
  for (const ref of optionLabels) {
    const key = `${ref.contestId}/${ref.optionId}`;
    if (seen.has(key)) {
      return { ok: false, code: 'unknown_option_label', detail: `"${key}" is listed twice` };
    }
    seen.add(key);
    const option = contests
      .find((c) => c.contestId === ref.contestId)
      ?.options.find((o) => o.optionId === ref.optionId);
    if (option === undefined) {
      return {
        ok: false,
        code: 'unknown_option_label',
        detail: `"${key}" is not an option on this ballot`,
      };
    }
    option.label = ref.label;
  }
  for (const contest of contests) {
    if (duplicateLabel(contest) !== null) {
      return {
        ok: false,
        code: 'duplicate_label',
        detail: `contest "${contest.contestId}" has two options with the same name`,
      };
    }
  }
  return { ok: true, contests };
}
