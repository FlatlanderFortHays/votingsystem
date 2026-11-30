import { z } from 'zod';
import {
  AliasSchema,
  B64u32Schema,
  CountSchema,
  ElectionIdSchema,
  IsoTimestampSchema,
  SeqSchema,
  TierIdSchema,
} from './primitives.js';

export const ReconcileQuerySchema = z.strictObject({
  election: ElectionIdSchema,
  county: TierIdSchema,
});

export const ReconcileSnapshotSchema = z.strictObject({
  tier: TierIdSchema,
  electionId: ElectionIdSchema,
  countyId: TierIdSchema,
  ballotCount: CountSchema,
  submissionCount: CountSchema,
  activeSetHash: B64u32Schema,
  submissionSetHash: B64u32Schema,
  totalsHash: B64u32Schema,
  asOf: IsoTimestampSchema,
});

export const BallotRefWireSchema = z.strictObject({
  alias: AliasSchema,
  seq: SeqSchema,
  tc: B64u32Schema,
});

// Upper bound on one county's ballot rows in a tc list. A peer's list is read into memory and
// diffed, so it must be bounded; the simulation's counties are far smaller.
export const RECONCILE_TC_LIST_MAX = 100_000;

// Entries are unique by (alias, seq) and by tc (both are unique in the ballots table). A list that
// repeats either is invalid rather than silently collapsed.
export const ReconcileTcListSchema = z
  .strictObject({
    tier: TierIdSchema,
    electionId: ElectionIdSchema,
    countyId: TierIdSchema,
    entries: z.array(BallotRefWireSchema).max(RECONCILE_TC_LIST_MAX),
    asOf: IsoTimestampSchema,
  })
  .superRefine((list, ctx) => {
    const keys = new Set<string>();
    const tcs = new Set<string>();
    list.entries.forEach((e, i) => {
      const key = `${e.alias}|${e.seq}`;
      if (keys.has(key) || tcs.has(e.tc)) {
        ctx.addIssue({
          code: 'custom',
          path: ['entries', i],
          message: 'duplicate (alias, seq) or tc',
        });
      }
      keys.add(key);
      tcs.add(e.tc);
    });
  });

export const PairStateSchema = z.enum(['match', 'mismatch', 'unreachable']);

export const PairStatusSchema = z.strictObject({
  electionId: ElectionIdSchema,
  countyId: TierIdSchema,
  peer: TierIdSchema,
  state: PairStateSchema,
  since: IsoTimestampSchema,
  lastCheckedAt: IsoTimestampSchema,
  detail: z.string().max(200).nullable(),
  pendingItems: CountSchema,
  alertsRecorded: CountSchema,
});

export const ReconcileStatusSchema = z.strictObject({
  tier: TierIdSchema,
  pairs: z.array(PairStatusSchema),
});

export type ReconcileQuery = z.infer<typeof ReconcileQuerySchema>;
export type ReconcileSnapshot = z.infer<typeof ReconcileSnapshotSchema>;
export type BallotRefWire = z.infer<typeof BallotRefWireSchema>;
export type ReconcileTcList = z.infer<typeof ReconcileTcListSchema>;
export type PairState = z.infer<typeof PairStateSchema>;
export type PairStatus = z.infer<typeof PairStatusSchema>;
export type ReconcileStatus = z.infer<typeof ReconcileStatusSchema>;
