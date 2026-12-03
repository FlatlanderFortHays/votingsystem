import { z } from 'zod';
import { SignedConfirmationSchema } from './confirmation.js';
import {
  AliasSchema,
  B64u32Schema,
  BoardSeqSchema,
  CountSchema,
  ElectionIdSchema,
  IsoTimestampSchema,
  SeqSchema,
  TierIdSchema,
} from './primitives.js';

const AlertBase = {
  electionId: ElectionIdSchema,
  countyId: TierIdSchema,
  observer: TierIdSchema,
  detectedAt: IsoTimestampSchema,
};

export const SnapshotDigestSchema = z.strictObject({
  ballotCount: CountSchema,
  submissionCount: CountSchema,
  activeSetHash: B64u32Schema,
  submissionSetHash: B64u32Schema,
  totalsHash: B64u32Schema,
});

// Why a peer could not be compared: the PairStatus `detail` values of an unreachable pair.
export const PeerFailureReasonSchema = z
  .string()
  .regex(/^(timeout|network|bad_response|http_[1-5][0-9]{2})$/);

export const AlertBodySchema = z.discriminatedUnion('kind', [
  // A ballot the peer holds that this tier does not ("missing here").
  z.strictObject({
    kind: z.literal('missing_ballot'),
    ...AlertBase,
    peer: TierIdSchema,
    alias: AliasSchema,
    seq: SeqSchema,
    tc: B64u32Schema,
  }),
  // A ballot this tier holds that the peer does not ("extra here").
  z.strictObject({
    kind: z.literal('extra_ballot'),
    ...AlertBase,
    peer: TierIdSchema,
    alias: AliasSchema,
    seq: SeqSchema,
    tc: B64u32Schema,
  }),
  // Same (alias, seq) with different tracking codes here and at the peer.
  z.strictObject({
    kind: z.literal('conflicting_ballot'),
    ...AlertBase,
    peer: TierIdSchema,
    alias: AliasSchema,
    seq: SeqSchema,
    tcHere: B64u32Schema,
    tcPeer: B64u32Schema,
  }),
  // Same ballots, different sealed totals.
  z.strictObject({
    kind: z.literal('totals_mismatch'),
    ...AlertBase,
    peer: TierIdSchema,
    totalsHashHere: B64u32Schema,
    totalsHashPeer: B64u32Schema,
  }),
  // Snapshots differ although the tc lists and totals agree (inconsistent peer); persisted past grace.
  z.strictObject({
    kind: z.literal('snapshot_mismatch'),
    ...AlertBase,
    peer: TierIdSchema,
    digestHere: SnapshotDigestSchema,
    digestPeer: SnapshotDigestSchema,
  }),
  // The peer could not be compared for longer than the unreachable threshold, or kept answering
  // with data that fails validation for longer than the grace period. One alert per outage;
  // `since` is when the outage began on the observer's clock, `reason` the latest failure.
  z.strictObject({
    kind: z.literal('peer_unreachable'),
    ...AlertBase,
    peer: TierIdSchema,
    since: IsoTimestampSchema,
    reason: PeerFailureReasonSchema,
  }),
  // More persisting differences with the peer than the reconciler records one by one in a run
  // (bounds what a lying peer can append to this board); the first `recordedLimit` are recorded
  // individually, ballots this tier holds first.
  z.strictObject({
    kind: z.literal('diff_overflow'),
    ...AlertBase,
    peer: TierIdSchema,
    itemCount: CountSchema,
    recordedLimit: CountSchema,
  }),
  // DESIGN 10.3 step 6 (Phase 3 intake): same (alias, seq) submitted with a different tc.
  z.strictObject({
    kind: z.literal('equivocation'),
    ...AlertBase,
    alias: AliasSchema,
    seq: SeqSchema,
    tcStored: B64u32Schema,
    tcSubmitted: B64u32Schema,
  }),
  // A voter's browser reported a provable confirmation mismatch (POST /alerts/mismatch): `confirmation`
  // is validly signed by `peer` (another tier of the county), is about the same (election, county,
  // alias, seq), and names another tc than `tcCast`, the one this observer holds. The two tiers
  // disagree: the peer lied, or the voter's key signed two ballots sent to different tiers.
  z.strictObject({
    kind: z.literal('confirmation_mismatch'),
    ...AlertBase,
    peer: TierIdSchema,
    alias: AliasSchema,
    seq: SeqSchema,
    tcCast: B64u32Schema,
    confirmation: SignedConfirmationSchema,
  }),
  // This observer's OWN stored ballot row no longer matches its tracking code: the stored request
  // does not hash to the tc column, or its fields differ from the row's (THREAT_MODEL S03; found by
  // a re-vote, Check my vote or the reconciler's own-row sweep). `alias`, `seq`, `tc` are the row's.
  z.strictObject({
    kind: z.literal('stored_ballot_invalid'),
    ...AlertBase,
    alias: AliasSchema,
    seq: SeqSchema,
    tc: B64u32Schema,
  }),
]);

export const AlertStatusSchema = z.enum(['open', 'acknowledged', 'resolved']);

export const AlertRecordSchema = z.strictObject({
  id: z.int().min(1),
  status: AlertStatusSchema,
  createdAt: IsoTimestampSchema,
  boardSeq: BoardSeqSchema,
  body: AlertBodySchema,
});

export const AlertListSchema = z.strictObject({
  tier: TierIdSchema,
  alerts: z.array(AlertRecordSchema),
});

export type SnapshotDigest = z.infer<typeof SnapshotDigestSchema>;
export type PeerFailureReason = z.infer<typeof PeerFailureReasonSchema>;
export type AlertBody = z.infer<typeof AlertBodySchema>;
export type AlertKind = AlertBody['kind'];
export type AlertStatus = z.infer<typeof AlertStatusSchema>;
export type AlertRecord = z.infer<typeof AlertRecordSchema>;
export type AlertList = z.infer<typeof AlertListSchema>;
