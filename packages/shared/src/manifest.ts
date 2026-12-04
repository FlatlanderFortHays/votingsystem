import { z } from 'zod';
import { TrusteePublicKeySchema, type BallotStyleSpec } from './ballot.js';
import { ConfigError } from './config.js';
import { duplicateLabel, ElectionTitleSchema, OptionLabelSchema } from './labels.js';
import {
  B64u32Schema,
  B64u64Schema,
  ContestIdSchema,
  ElectionIdSchema,
  IsoTimestampSchema,
  OptionIdSchema,
  StyleIdSchema,
  TierIdSchema,
} from './primitives.js';
import { YearSchema } from './year.js';

export const ManifestOptionSchema = z.strictObject({
  optionId: OptionIdSchema,
  label: z.string().min(1).max(120),
});

export const ManifestContestSchema = z.strictObject({
  contestId: ContestIdSchema,
  jurisdiction: TierIdSchema,
  title: z.string().min(1).max(120),
  selections: z.literal(1),
  options: z.array(ManifestOptionSchema).min(2).max(32),
});

export const ManifestBallotStyleSchema = z.strictObject({
  styleId: StyleIdSchema,
  countyId: TierIdSchema,
  contestIds: z.array(ContestIdSchema).min(1).max(16),
});

export const TierPublicKeySchema = z.strictObject({
  tierId: TierIdSchema,
  publicKey: B64u32Schema,
});

// Version 2 (Phase 5a): the election's own name (`title`), its `year` (registration for that year
// is what makes a voter eligible, DESIGN 5, 10.1) and free option labels (team names), bounded by
// labels.ts. Version 1 (every election before 5a) stays valid; its year is 2026 (manifestYear).
export const ManifestOptionV2Schema = z.strictObject({
  optionId: OptionIdSchema,
  label: OptionLabelSchema,
});

export const ManifestContestV2Schema = z.strictObject({
  contestId: ContestIdSchema,
  jurisdiction: TierIdSchema,
  title: z.string().min(1).max(120),
  selections: z.literal(1),
  options: z.array(ManifestOptionV2Schema).min(2).max(32),
});

export const ManifestV1Schema = z.strictObject({
  version: z.literal(1),
  electionId: ElectionIdSchema,
  title: z.string().min(1).max(120),
  opensAt: IsoTimestampSchema,
  closesAt: IsoTimestampSchema,
  contests: z.array(ManifestContestSchema).min(1).max(256),
  ballotStyles: z.array(ManifestBallotStyleSchema).min(1).max(256),
  trustees: z.array(TrusteePublicKeySchema).min(1).max(16),
  jointKey: B64u32Schema,
  tierPublicKeys: z.array(TierPublicKeySchema).min(1).max(256),
});

export const ManifestV2Schema = z.strictObject({
  version: z.literal(2),
  electionId: ElectionIdSchema,
  title: ElectionTitleSchema, // the election's name, free text
  year: YearSchema, // the election's year (eligibility, DESIGN 5, 10.1)
  opensAt: IsoTimestampSchema,
  closesAt: IsoTimestampSchema,
  contests: z.array(ManifestContestV2Schema).min(1).max(256),
  ballotStyles: z.array(ManifestBallotStyleSchema).min(1).max(256),
  trustees: z.array(TrusteePublicKeySchema).min(1).max(16),
  jointKey: B64u32Schema,
  tierPublicKeys: z.array(TierPublicKeySchema).min(1).max(256),
});

export const ElectionManifestSchema = z
  .discriminatedUnion('version', [ManifestV1Schema, ManifestV2Schema])
  .superRefine((m, ctx) => {
    const issue = (path: PropertyKey[], message: string): void => {
      ctx.addIssue({ code: 'custom', path, message });
    };
    // Fixed-format ISO strings compare correctly as strings.
    if (!(m.opensAt < m.closesAt)) issue(['closesAt'], 'closesAt must be after opensAt');

    const unique = <T>(
      items: readonly T[],
      key: (t: T) => string,
      path: PropertyKey[],
      what: string,
    ) => {
      const seen = new Set<string>();
      items.forEach((item, i) => {
        const k = key(item);
        if (seen.has(k)) issue([...path, i], `duplicate ${what} "${k}"`);
        seen.add(k);
      });
      return seen;
    };

    const contestIds = unique(m.contests, (c) => c.contestId, ['contests'], 'contest id');
    m.contests.forEach((c, i) => {
      unique(c.options, (o) => o.optionId, ['contests', i, 'options'], 'option id');
    });
    unique(m.ballotStyles, (s) => s.styleId, ['ballotStyles'], 'style id');
    unique(m.ballotStyles, (s) => s.countyId, ['ballotStyles'], 'style countyId');
    m.ballotStyles.forEach((s, i) => {
      s.contestIds.forEach((id, j) => {
        if (!contestIds.has(id))
          issue(['ballotStyles', i, 'contestIds', j], `unknown contest "${id}"`);
      });
    });
    unique(m.trustees, (t) => t.trusteeId, ['trustees'], 'trustee id');
    unique(m.tierPublicKeys, (t) => t.tierId, ['tierPublicKeys'], 'tier id');
    if (m.version === 2) {
      m.contests.forEach((c, i) => {
        if (duplicateLabel(c) !== null) {
          issue(['contests', i, 'options'], 'two options have the same label (ignoring case)');
        }
      });
    }
  });

// Signed by federal: Ed25519 over lpUtf8('vs/sig/manifest/v1') || JCS(manifest).
export const SignedManifestSchema = z.strictObject({
  manifest: ElectionManifestSchema,
  signature: B64u64Schema,
});

export type ManifestOption = z.infer<typeof ManifestOptionSchema>;
export type ManifestContest = z.infer<typeof ManifestContestSchema>;
export type ManifestBallotStyle = z.infer<typeof ManifestBallotStyleSchema>;
export type TierPublicKey = z.infer<typeof TierPublicKeySchema>;
export type ManifestOptionV2 = z.infer<typeof ManifestOptionV2Schema>;
export type ManifestContestV2 = z.infer<typeof ManifestContestV2Schema>;
export type ElectionManifestV1 = z.infer<typeof ManifestV1Schema>;
export type ElectionManifestV2 = z.infer<typeof ManifestV2Schema>;
export type ElectionManifest = z.infer<typeof ElectionManifestSchema>; // version 1 | version 2
export type SignedManifest = z.infer<typeof SignedManifestSchema>;

export function ballotStyleSpecFromManifest(
  m: ElectionManifest,
  countyId: string,
): BallotStyleSpec {
  const style = m.ballotStyles.find((s) => s.countyId === countyId);
  if (!style) throw new ConfigError(`manifest has no ballot style for county "${countyId}"`);
  return {
    styleId: style.styleId,
    countyId,
    contests: style.contestIds.map((id) => {
      const contest = m.contests.find((c) => c.contestId === id);
      if (!contest) throw new ConfigError(`manifest has no contest "${id}"`);
      return {
        contestId: contest.contestId,
        selections: contest.selections,
        options: contest.options.map((o) => o.optionId),
      };
    }),
  };
}
