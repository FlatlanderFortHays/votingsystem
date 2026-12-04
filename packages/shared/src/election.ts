// Election lifecycle wire shapes (DESIGN 7, 14): federal's signed lifecycle records, the federal
// election API, and each tier's own view of an election. Browser-safe (zod only).
import { z } from 'zod';
import { TrusteePublicKeySchema } from './ballot.js';
import { ElectionTitleSchema, OptionLabelRefSchema } from './labels.js';
import { SignedManifestSchema } from './manifest.js';
import { MAX_OPTION_REFS, OptionRefSchema } from './template.js';
import {
  B64u32Schema,
  B64u64Schema,
  BoardSeqSchema,
  ElectionIdSchema,
  ElectionStateSchema,
  IsoTimestampSchema,
  TierIdSchema,
  TrusteeIdSchema,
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
  trusteeId: TrusteeIdSchema, // every configured trustee (config.trustees order), uploaded or not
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
    title: z.string().min(1).max(120), // the election's own name (Phase 5a), else the template's
    // Federal's record of the create request's choice of optional options (template order).
    // Unsigned: verifiers use matchTemplateContests on the signed manifest instead.
    includeOptional: z.array(OptionRefSchema).max(MAX_OPTION_REFS),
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

export const CreateElectionRequestSchema = z
  .strictObject({
    electionId: ElectionIdSchema, // required since 4a (no default id in config)
    includeOptional: z.array(OptionRefSchema).max(MAX_OPTION_REFS).default([]),
    // Phase 5a: the election's name and team names (free text, labels.ts). Absent: the template's
    // title and labels (requests from before 5a keep working).
    title: ElectionTitleSchema.optional(),
    optionLabels: z.array(OptionLabelRefSchema).max(MAX_OPTION_REFS).optional(),
  })
  .superRefine((b, ctx) => {
    const seen = new Set<string>();
    b.includeOptional.forEach((r, i) => {
      const k = `${r.contestId}/${r.optionId}`;
      if (seen.has(k)) {
        ctx.addIssue({ code: 'custom', path: ['includeOptional', i], message: `duplicate ${k}` });
      }
      seen.add(k);
    });
    const labelled = new Set<string>();
    b.optionLabels?.forEach((r, i) => {
      const k = `${r.contestId}/${r.optionId}`;
      if (labelled.has(k)) {
        ctx.addIssue({ code: 'custom', path: ['optionLabels', i], message: `duplicate ${k}` });
      }
      labelled.add(k);
    });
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
export type CreateElectionRequest = z.infer<typeof CreateElectionRequestSchema>; // output
export type CreateElectionRequestInput = z.input<typeof CreateElectionRequestSchema>; // what clients send
export type FinalizeManifestRequest = z.infer<typeof FinalizeManifestRequestSchema>;
export type CloseElectionRequest = z.infer<typeof CloseElectionRequestSchema>;
export type TierElectionStatus = z.infer<typeof TierElectionStatusSchema>;
