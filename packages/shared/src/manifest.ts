import { z } from 'zod';
import { TrusteePublicKeySchema, type BallotStyleSpec } from './ballot.js';
import { ConfigError } from './config.js';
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

export const ElectionManifestSchema = z
  .strictObject({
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
  })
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
      const skips = c.options.filter((o) => o.optionId === 'skip').length;
      if (skips !== 1)
        issue(['contests', i, 'options'], 'contest must have exactly one "skip" option');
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
export type ElectionManifest = z.infer<typeof ElectionManifestSchema>;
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
