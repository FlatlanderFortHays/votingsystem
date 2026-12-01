// Election lifecycle wire shapes (DESIGN 7, 14): federal's signed lifecycle records, the federal
// election API, and each tier's own view of an election. Browser-safe (zod only).
import { z } from 'zod';
import { TrusteePublicKeySchema } from './ballot.js';
import { SignedManifestSchema } from './manifest.js';
import {
  B64u32Schema,
  B64u64Schema,
  BoardSeqSchema,
  ElectionIdSchema,
  ElectionStateSchema,
  IsoTimestampSchema,
  TierIdSchema,
  type ElectionState,
} from './primitives.js';

/** The lifecycle is linear: record n moves an election into ELECTION_STATE_ORDER[n - 1]. */
export const ELECTION_STATE_ORDER: readonly ElectionState[] = ElectionStateSchema.options;
export const MAX_ELECTION_RECORDS = 6; // === ELECTION_STATE_ORDER.length (a test asserts it)

/** The state a record moves to from `from` (null = not created yet); null after CERTIFIED. */
export function nextElectionState(from: ElectionState | null): ElectionState | null {
  const index = from === null ? 0 : ELECTION_STATE_ORDER.indexOf(from) + 1;
  return ELECTION_STATE_ORDER[index] ?? null;
}

/** OPEN and every later state are entered under a published manifest (its hash is in the record). */
export function stateRequiresManifest(state: ElectionState): boolean {
  return ELECTION_STATE_ORDER.indexOf(state) >= ELECTION_STATE_ORDER.indexOf('OPEN');
}

// Signed by federal: Ed25519 over lpUtf8('vs/sig/election-state/v1') || JCS(record).
// Shape only; the lifecycle rules (sequence, chain, transition, manifest hash) are checked by
// verifyNextElectionRecord in @vs/crypto/election, which knows the verifier's current head.
export const ElectionRecordSchema = z.strictObject({
  version: z.literal(1),
  electionId: ElectionIdSchema,
  seq: z.int().min(1).max(MAX_ELECTION_RECORDS),
  from: ElectionStateSchema.nullable(), // null only in record 1
  to: ElectionStateSchema,
  at: IsoTimestampSchema, // federal's clock when it signed
  manifestHash: B64u32Schema.nullable(), // required from OPEN on, null before
  prevRecordHash: B64u32Schema.nullable(), // electionRecordHash(previous record); null in record 1
});
export const SignedElectionRecordSchema = z.strictObject({
  record: ElectionRecordSchema,
  signature: B64u64Schema,
});

// ---- federal election API (public reads) ----

export const TrusteeSlotSchema = z.strictObject({
  trusteeId: TierIdSchema, // every configured trustee (listTiers order), uploaded or not
  key: TrusteePublicKeySchema.nullable(),
  uploadedAt: IsoTimestampSchema.nullable(),
});

export const ElectionSummarySchema = z.strictObject({
  electionId: ElectionIdSchema,
  state: ElectionStateSchema,
  manifestHash: B64u32Schema.nullable(),
  createdAt: IsoTimestampSchema, // record 1's `at`
  updatedAt: IsoTimestampSchema,
});

// GET /elections (federal): newest createdAt first, then electionId; at most 100. Followers also
// fetch the detail of every election they already follow that is not final, listed or not.
export const MAX_ELECTION_LIST = 100;
export const ElectionListSchema = z.strictObject({
  tier: TierIdSchema,
  elections: z.array(ElectionSummarySchema).max(MAX_ELECTION_LIST),
});

// GET /elections/:electionId (federal), and the body of every admin route's success answer.
// Followers and the browser trust none of the unsigned fields (state, manifestHash): they verify
// `manifest` and `records` themselves.
export const ElectionDetailSchema = z
  .strictObject({
    electionId: ElectionIdSchema,
    title: z.string().min(1).max(120),
    state: ElectionStateSchema,
    createdAt: IsoTimestampSchema,
    updatedAt: IsoTimestampSchema,
    trustees: z.array(TrusteeSlotSchema).min(1).max(16),
    manifest: SignedManifestSchema.nullable(),
    manifestHash: B64u32Schema.nullable(),
    records: z.array(SignedElectionRecordSchema).min(1).max(MAX_ELECTION_RECORDS), // ascending seq
  })
  .superRefine((d, ctx) => {
    if ((d.manifest === null) !== (d.manifestHash === null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['manifestHash'],
        message: 'manifestHash must be present exactly when manifest is',
      });
    }
  });

// ---- admin requests (federal) ----

export const CreateElectionRequestSchema = z.strictObject({
  electionId: ElectionIdSchema.optional(), // default: config demoElection.electionId
});
export const FinalizeManifestRequestSchema = z
  .strictObject({ opensAt: IsoTimestampSchema, closesAt: IsoTimestampSchema })
  .refine((b) => b.opensAt < b.closesAt, {
    path: ['closesAt'],
    message: 'closesAt must be after opensAt',
  });
export const CloseElectionRequestSchema = z.strictObject({ confirm: z.literal(true) });
// POST /elections/:id/trustees takes TrusteePublicKeySchema (ballot.ts) unchanged.
// POST /elections/:id/start-ceremony and /open take EmptyRequestSchema (auth.ts).

// ---- every tier: GET /election-status/:electionId ----

export const TierElectionStatusSchema = z.strictObject({
  tier: TierIdSchema,
  electionId: ElectionIdSchema,
  state: ElectionStateSchema.nullable(), // null: this tier has not applied record 1 yet
  manifestHash: B64u32Schema.nullable(), // the manifest this tier stored (verified), if any
  lastRecord: SignedElectionRecordSchema.nullable(), // the last federal record this tier applied
  lastRecordBoardSeq: BoardSeqSchema.nullable(), // this tier's state_change entry for it
  updatedAt: IsoTimestampSchema.nullable(),
});

export type ElectionRecord = z.infer<typeof ElectionRecordSchema>;
export type SignedElectionRecord = z.infer<typeof SignedElectionRecordSchema>;
export type TrusteeSlot = z.infer<typeof TrusteeSlotSchema>;
export type ElectionSummary = z.infer<typeof ElectionSummarySchema>;
export type ElectionList = z.infer<typeof ElectionListSchema>;
export type ElectionDetail = z.infer<typeof ElectionDetailSchema>;
export type CreateElectionRequest = z.infer<typeof CreateElectionRequestSchema>;
export type FinalizeManifestRequest = z.infer<typeof FinalizeManifestRequestSchema>;
export type CloseElectionRequest = z.infer<typeof CloseElectionRequestSchema>;
export type TierElectionStatus = z.infer<typeof TierElectionStatusSchema>;
