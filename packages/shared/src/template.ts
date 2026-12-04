// The ballot template (DESIGN 7 step 1): config.ballotTemplate lists every contest; options marked
// `optional` (Team C) are on an election's ballot only when the create request includes them.
// templateContests builds one election's manifest contests; matchTemplateContests is the verifier
// side (every tier, the browser and the trustee CLI accept a manifest only if its contests are the
// template with some subset of the optional options removed). Browser-safe (zod only).
import { z } from 'zod';
import { ConfigError, type BallotTemplateContest } from './config.js';
import type { ElectionManifest, ManifestContest } from './manifest.js';
import { ContestIdSchema, OptionIdSchema } from './primitives.js';

export const MAX_OPTION_REFS = 64;
export const OptionRefSchema = z.strictObject({
  contestId: ContestIdSchema,
  optionId: OptionIdSchema,
});
export type OptionRef = z.infer<typeof OptionRefSchema>;

/** Every option marked optional, template order (contests, then options). */
export function optionalOptionRefs(template: readonly BallotTemplateContest[]): OptionRef[] {
  return template.flatMap((c) =>
    c.options
      .filter((o) => o.optional === true)
      .map((o) => ({ contestId: c.contestId, optionId: o.optionId })),
  );
}

const refKey = (contestId: string, optionId: string): string => `${contestId}/${optionId}`;

/**
 * The manifest contests for one election: the template in order, each option as
 * { optionId, label } (no `optional` field), keeping a template option iff it is not optional or
 * (contestId, optionId) is in includeOptional. Throws ConfigError naming the first ref that is
 * unknown (contest or option), not optional, or listed twice.
 */
export function templateContests(
  template: readonly BallotTemplateContest[],
  includeOptional: readonly OptionRef[],
): ManifestContest[] {
  const included = new Set<string>();
  for (const ref of includeOptional) {
    const key = refKey(ref.contestId, ref.optionId);
    const contest = template.find((c) => c.contestId === ref.contestId);
    if (contest === undefined) throw new ConfigError(`unknown contest in "${key}"`);
    const option = contest.options.find((o) => o.optionId === ref.optionId);
    if (option === undefined) throw new ConfigError(`unknown option "${key}"`);
    if (option.optional !== true) throw new ConfigError(`option "${key}" is not optional`);
    if (included.has(key)) throw new ConfigError(`option "${key}" is listed twice`);
    included.add(key);
  }
  return template.map((c) => ({
    contestId: c.contestId,
    jurisdiction: c.jurisdiction,
    title: c.title,
    selections: c.selections,
    options: c.options
      .filter((o) => o.optional !== true || included.has(refKey(c.contestId, o.optionId)))
      .map((o) => ({ optionId: o.optionId, label: o.label })),
  }));
}

export type TemplateMatch =
  | { ok: true; includeOptional: OptionRef[] } // template order
  | { ok: false; detail: string };

/**
 * 'template': every option label must equal the template's (version 1 manifests).
 * 'free': labels are the election's own team names (version 2, Phase 5a); their bounds are the
 * manifest schema's job, so only the structure is compared.
 */
export type LabelMode = 'template' | 'free';

/**
 * Accepts `contests` iff they equal templateContests(template, S) for some subset S of the optional
 * options (same contests in the same order with the same contestId, jurisdiction, title,
 * selections; options a subsequence of the template's in template order, every non-optional
 * option present, every label equal unless options.labels is 'free', nothing else). Returns S.
 * Never throws.
 */
export function matchTemplateContests(
  template: readonly BallotTemplateContest[],
  contests: readonly ManifestContest[],
  options?: { labels?: LabelMode },
): TemplateMatch {
  const freeLabels = options?.labels === 'free';
  try {
    if (contests.length !== template.length) {
      return {
        ok: false,
        detail: `${contests.length} contests, the template has ${template.length}`,
      };
    }
    const includeOptional: OptionRef[] = [];
    for (let i = 0; i < template.length; i++) {
      const t = template[i]!;
      const c = contests[i]!;
      if (
        c.contestId !== t.contestId ||
        c.jurisdiction !== t.jurisdiction ||
        c.title !== t.title ||
        c.selections !== t.selections
      ) {
        return { ok: false, detail: `contest ${i} differs from the template ("${t.contestId}")` };
      }
      // Walk both option lists: every manifest option must be the next template option it can
      // be (optional template options may be skipped; required ones may not).
      const keys = Object.keys(c).sort().join(',');
      if (keys !== 'contestId,jurisdiction,options,selections,title') {
        return { ok: false, detail: `contest "${t.contestId}" has unexpected fields` };
      }
      let ti = 0;
      for (const option of c.options) {
        const optionKeys = Object.keys(option).sort().join(',');
        if (optionKeys !== 'label,optionId') {
          return {
            ok: false,
            detail: `contest "${t.contestId}" has an option with unexpected fields`,
          };
        }
        while (
          ti < t.options.length &&
          t.options[ti]!.optionId !== option.optionId &&
          t.options[ti]!.optional === true
        ) {
          ti++;
        }
        const expected = t.options[ti];
        if (expected === undefined || expected.optionId !== option.optionId) {
          return {
            ok: false,
            detail: `contest "${t.contestId}": option "${option.optionId}" is not the template's next option`,
          };
        }
        if (!freeLabels && expected.label !== option.label) {
          return {
            ok: false,
            detail: `contest "${t.contestId}": option "${option.optionId}" has a different label`,
          };
        }
        if (expected.optional === true) {
          includeOptional.push({ contestId: t.contestId, optionId: expected.optionId });
        }
        ti++;
      }
      for (; ti < t.options.length; ti++) {
        if (t.options[ti]!.optional !== true) {
          return {
            ok: false,
            detail: `contest "${t.contestId}": option "${t.options[ti]!.optionId}" is missing`,
          };
        }
      }
    }
    return { ok: true, includeOptional };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

/** The manifest's contests against the template: labels free for version 2, pinned for version 1. */
export function matchManifestTemplate(
  template: readonly BallotTemplateContest[],
  manifest: ElectionManifest,
): TemplateMatch {
  return matchTemplateContests(template, manifest.contests, {
    labels: manifest.version === 2 ? 'free' : 'template',
  });
}
