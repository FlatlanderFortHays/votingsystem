// GET /counts at every tier (DESIGN 11.4, 14, 15): public per-county numbers for the map. No PII.
// County: its own registered count; state: its registry count per county; federal: null (it holds
// fingerprints without counties). The ballot fields are null without ?election= and computed from
// the ballots table with it. Browser-safe (zod only).
import { z } from 'zod';
import {
  CountSchema,
  ElectionIdSchema,
  IsoTimestampSchema,
  TierIdSchema,
  TierKindSchema,
} from './primitives.js';

export const COUNTS_FORMAT = 'vs-counts/v1';

export const CountsQuerySchema = z.strictObject({ election: ElectionIdSchema.optional() });

export const CountyCountsSchema = z.strictObject({
  countyId: TierIdSchema,
  registeredVoters: CountSchema.nullable(), // county: own count; state: registry count; federal: null
  ballotCount: CountSchema.nullable(), // aliases with at least one ballot; null without ?election=
  submissionCount: CountSchema.nullable(), // stored cast submissions; null without ?election=
});

export const TierCountsSchema = z
  .strictObject({
    format: z.literal(COUNTS_FORMAT),
    tier: TierIdSchema,
    kind: TierKindSchema,
    electionId: ElectionIdSchema.nullable(), // the ?election= the ballot fields are for
    asOf: IsoTimestampSchema, // the database's now() of the read snapshot
    counties: z.array(CountyCountsSchema).min(1).max(256), // this tier's scope, config order
  })
  .superRefine((c, ctx) => {
    const issue = (path: PropertyKey[], message: string): void => {
      ctx.addIssue({ code: 'custom', path, message });
    };
    const seen = new Set<string>();
    c.counties.forEach((county, i) => {
      if (seen.has(county.countyId)) {
        issue(['counties', i, 'countyId'], `duplicate county "${county.countyId}"`);
      }
      seen.add(county.countyId);
      const withElection = c.electionId !== null;
      if ((county.ballotCount !== null) !== withElection) {
        issue(['counties', i, 'ballotCount'], 'ballotCount must be set exactly when electionId is');
      }
      if ((county.submissionCount !== null) !== withElection) {
        issue(
          ['counties', i, 'submissionCount'],
          'submissionCount must be set exactly when electionId is',
        );
      }
      if ((county.registeredVoters === null) !== (c.kind === 'federal')) {
        issue(
          ['counties', i, 'registeredVoters'],
          'registeredVoters must be null exactly at the federal tier',
        );
      }
    });
  });

export type CountsQuery = z.infer<typeof CountsQuerySchema>;
export type CountyCounts = z.infer<typeof CountyCountsSchema>;
export type TierCounts = z.infer<typeof TierCountsSchema>;
