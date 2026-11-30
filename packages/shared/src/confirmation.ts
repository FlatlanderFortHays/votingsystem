import { z } from 'zod';
import {
  AliasSchema,
  B64u32Schema,
  B64u64Schema,
  BoardSeqSchema,
  ElectionIdSchema,
  IsoTimestampSchema,
  SeqSchema,
  TierIdSchema,
} from './primitives.js';

// DESIGN 10.3 step 8. signature = Ed25519 over lpUtf8('vs/sig/confirmation/v1') || JCS(confirmation).
export const ConfirmationSchema = z.strictObject({
  tier: TierIdSchema,
  electionId: ElectionIdSchema,
  countyId: TierIdSchema,
  alias: AliasSchema,
  seq: SeqSchema,
  tc: B64u32Schema,
  boardSeq: BoardSeqSchema,
  receivedAt: IsoTimestampSchema,
});

export const SignedConfirmationSchema = z.strictObject({
  confirmation: ConfirmationSchema,
  signature: B64u64Schema,
});

export type Confirmation = z.infer<typeof ConfirmationSchema>;
export type SignedConfirmation = z.infer<typeof SignedConfirmationSchema>;
