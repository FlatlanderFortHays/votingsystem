// The election form (Phase 5a, DESIGN 20): the website's "New election" form and the simulator's
// POST /sim/elections share these rules. The form names the election and the teams of the
// template's FIRST contest (the "headline" contest: President in config/jurisdictions.json) and
// gives each team a whole-number percentage of the national vote. The percentages stay in the
// simulator (sim-data); no tier ever sees them. Browser-safe (zod only).
import { z } from 'zod';
import { ConfigError, type BallotTemplateContest, type JurisdictionsConfig } from './config.js';
import {
  ELECTION_TITLE_MAX_CHARS,
  ElectionTitleSchema,
  freeTextProblem,
  labelKey,
  OPTION_LABEL_MAX_CHARS,
  OptionLabelSchema,
  type OptionLabelRef,
} from './labels.js';
import { OptionIdSchema } from './primitives.js';
import type { OptionRef } from './template.js';
import { defaultElectionTitle } from './year.js';

export const SIM_FORM_MIN_PERCENT = 1;
export const SIM_FORM_MAX_PERCENT = 98;

// POST /sim/elections body (also what the web form produces): every required headline option, plus
// each optional headline option that runs, in template order.
export const SimFormOptionSchema = z.strictObject({
  optionId: OptionIdSchema,
  label: OptionLabelSchema,
  percent: z.int().min(SIM_FORM_MIN_PERCENT).max(SIM_FORM_MAX_PERCENT),
});
export const SimCreateElectionRequestSchema = z.strictObject({
  title: ElectionTitleSchema,
  options: z.array(SimFormOptionSchema).min(2).max(32),
});
export type SimFormOption = z.infer<typeof SimFormOptionSchema>;
export type SimElectionForm = z.infer<typeof SimCreateElectionRequestSchema>;
export type SimCreateElectionRequest = SimElectionForm;

export interface FormIssue {
  field: 'title' | 'options' | 'total' | `label:${string}` | `percent:${string}`;
  message: string;
}

/** cfg.ballotTemplate.contests[0]; throws ConfigError when the template is empty. */
export function headlineContest(cfg: JurisdictionsConfig): BallotTemplateContest {
  const contest = cfg.ballotTemplate.contests[0];
  if (contest === undefined) throw new ConfigError('the ballot template has no contest');
  return contest;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * [] when the form fits (and then SimCreateElectionRequestSchema accepts it): the name is fine; the
 * options are headline options in template order, no duplicates, every required option present,
 * no unknown id ('options'); each team name fits and is unique ignoring case ('label:<id>' on the
 * later duplicate); each percent is a whole number 1..98 ('percent:<id>'); the percents add up to
 * exactly 100 ('total'). Messages never repeat what the visitor typed. Never throws.
 */
export function electionFormIssues(cfg: JurisdictionsConfig, form: unknown): FormIssue[] {
  const issues: FormIssue[] = [];
  try {
    const headline = headlineContest(cfg);
    const f = isRecord(form) ? form : {};
    if (!isRecord(form)) issues.push({ field: 'options', message: 'the form is missing' });

    if (typeof f.title !== 'string') {
      issues.push({ field: 'title', message: 'name is missing' });
    } else {
      const problem = freeTextProblem(f.title, ELECTION_TITLE_MAX_CHARS);
      if (problem !== null) issues.push({ field: 'title', message: `name ${problem}` });
    }

    const raw = f.options;
    if (!Array.isArray(raw)) {
      issues.push({ field: 'options', message: 'the teams are missing' });
      return issues;
    }
    if (raw.length < 2 || raw.length > 32) {
      issues.push({ field: 'options', message: 'an election needs 2 to 32 teams' });
    }

    const templateIndex = new Map(headline.options.map((o, i) => [o.optionId, i]));
    const seenIds = new Set<string>();
    const seenLabels = new Set<string>();
    let lastIndex = -1;
    let inOrder = true;
    let sum = 0;
    let percentsOk = true;
    for (const item of raw) {
      if (!isRecord(item) || typeof item.optionId !== 'string') {
        issues.push({ field: 'options', message: 'a team has no option id' });
        percentsOk = false;
        continue;
      }
      const id = item.optionId;
      const index = templateIndex.get(id);
      if (index === undefined) {
        issues.push({ field: 'options', message: 'a team is not on this ballot' });
        percentsOk = false;
        continue;
      }
      if (seenIds.has(id)) {
        issues.push({ field: 'options', message: `option "${id}" is listed twice` });
        percentsOk = false;
        continue;
      }
      seenIds.add(id);
      if (index < lastIndex) inOrder = false;
      lastIndex = index;

      if (typeof item.label !== 'string') {
        issues.push({ field: `label:${id}`, message: 'team name is missing' });
      } else {
        const problem = freeTextProblem(item.label, OPTION_LABEL_MAX_CHARS);
        if (problem !== null) {
          issues.push({ field: `label:${id}`, message: `team name ${problem}` });
        } else {
          const key = labelKey(item.label);
          if (seenLabels.has(key)) {
            issues.push({ field: `label:${id}`, message: 'another team already has this name' });
          }
          seenLabels.add(key);
        }
      }

      const percent = item.percent;
      if (
        typeof percent !== 'number' ||
        !Number.isInteger(percent) ||
        percent < SIM_FORM_MIN_PERCENT ||
        percent > SIM_FORM_MAX_PERCENT
      ) {
        issues.push({
          field: `percent:${id}`,
          message: `percentage must be a whole number from ${SIM_FORM_MIN_PERCENT} to ${SIM_FORM_MAX_PERCENT}`,
        });
        percentsOk = false;
      } else {
        sum += percent;
      }
    }
    if (!inOrder) {
      issues.push({ field: 'options', message: 'the teams are not in ballot order' });
    }
    for (const o of headline.options) {
      if (o.optional !== true && !seenIds.has(o.optionId)) {
        issues.push({ field: 'options', message: `"${o.label}" must be on the ballot` });
      }
    }
    if (percentsOk && sum !== 100) {
      issues.push({ field: 'total', message: `the percentages add up to ${sum}, not 100` });
    }
    // Anything the checks above let through but the wire schema refuses (an unexpected field).
    if (issues.length === 0 && !SimCreateElectionRequestSchema.safeParse(form).success) {
      issues.push({ field: 'options', message: 'the form has unexpected fields' });
    }
  } catch (error) {
    issues.push({
      field: 'options',
      message: error instanceof Error ? error.message : 'the form could not be checked',
    });
  }
  return issues;
}

/** The optional headline options present in the form (template order). */
export function formIncludeOptional(cfg: JurisdictionsConfig, form: SimElectionForm): OptionRef[] {
  const headline = headlineContest(cfg);
  const ids = new Set(form.options.map((o) => o.optionId));
  return headline.options
    .filter((o) => o.optional === true && ids.has(o.optionId))
    .map((o) => ({ contestId: headline.contestId, optionId: o.optionId }));
}

/** One OptionLabelRef per form option (contestId = the headline contest). */
export function formOptionLabels(
  cfg: JurisdictionsConfig,
  form: SimElectionForm,
): OptionLabelRef[] {
  const headline = headlineContest(cfg);
  return form.options.map((o) => ({
    contestId: headline.contestId,
    optionId: o.optionId,
    label: o.label,
  }));
}

/**
 * Shares -> whole percents: largest-remainder rounding to sum 100 (ties: the earlier share), then
 * every 0 raised to 1, taken from the largest (ties: the earlier). Throws RangeError for no
 * shares, more than 100, a negative or non-finite share, or shares summing to 0.
 */
export function wholePercents(shares: readonly number[]): number[] {
  if (shares.length === 0) throw new RangeError('wholePercents needs at least one share');
  if (shares.length > 100) throw new RangeError('wholePercents takes at most 100 shares');
  for (const s of shares) {
    if (!Number.isFinite(s) || s < 0) {
      throw new RangeError('every share must be a finite number >= 0');
    }
  }
  const total = shares.reduce((a, b) => a + b, 0);
  if (!(total > 0)) throw new RangeError('the shares sum to 0');
  const exact = shares.map((s) => (s / total) * 100);
  const result = exact.map((x) => Math.floor(x));
  let left = 100 - result.reduce((a, b) => a + b, 0);
  const order = exact
    .map((x, i) => ({ i, frac: x - Math.floor(x) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; left > 0 && k < order.length; k++, left--) result[order[k]!.i]! += 1;
  for (let i = 0; i < result.length; i++) {
    if (result[i] === 0) {
      let largest = 0;
      for (let j = 1; j < result.length; j++) if (result[j]! > result[largest]!) largest = j;
      result[largest]! -= 1;
      result[i] = 1;
    }
  }
  return result;
}

/**
 * The Randomize draw as a form, in a fixed draw order so a seeded `random` reproduces it:
 * 1. one draw per optional headline option, template order: included iff random() < 1/3;
 * 2. one draw per option on the ballot, option order: the first two required options U(44, 52),
 *    every other option U(1, 6);
 * 3. wholePercents of those shares.
 * Title = defaultElectionTitle(year); labels = the template's.
 */
export function drawElectionForm(
  cfg: JurisdictionsConfig,
  year: number,
  random: () => number,
): SimElectionForm {
  const headline = headlineContest(cfg);
  const included = new Set<string>();
  for (const o of headline.options) {
    if (o.optional === true && random() < 1 / 3) included.add(o.optionId);
  }
  const ballot = headline.options.filter((o) => o.optional !== true || included.has(o.optionId));
  let requiredSeen = 0;
  const shares = ballot.map((o) => {
    if (o.optional !== true && requiredSeen < 2) {
      requiredSeen += 1;
      return 44 + random() * 8;
    }
    return 1 + random() * 5;
  });
  const percents = wholePercents(shares);
  return {
    title: defaultElectionTitle(year),
    options: ballot.map((o, i) => ({
      optionId: o.optionId,
      label: o.label,
      percent: percents[i]!,
    })),
  };
}
