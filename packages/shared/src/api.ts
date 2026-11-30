import { z } from 'zod';
import { BoardEntryWireSchema } from './board.js';
import {
  B64u32Schema,
  B64u64Schema,
  ElectionIdSchema,
  TierIdSchema,
  TierKindSchema,
} from './primitives.js';

export const ErrorBodySchema = z.strictObject({
  error: z.string(),
  message: z.string().optional(),
});

export const HealthSchema = z.strictObject({
  status: z.enum(['ok', 'error']),
  tier: TierIdSchema,
  kind: TierKindSchema,
  db: z.enum(['ok', 'error']),
  boardSeq: z.int().min(0).nullable(),
});

export const BoardQuerySchema = z.strictObject({
  after: z.coerce.number().pipe(z.int().min(0)).default(0),
  limit: z.coerce.number().pipe(z.int().min(1).max(500)).default(100),
});

export const BoardHeadSchema = z.strictObject({
  tier: TierIdSchema,
  seq: z.int().min(0),
  entryHash: B64u32Schema,
  sig: B64u64Schema.nullable(),
});

export const BoardPageSchema = z.strictObject({
  tier: TierIdSchema,
  entries: z.array(BoardEntryWireSchema),
  head: z.strictObject({ seq: z.int().min(0), entryHash: B64u32Schema }),
});

export const AlertQuerySchema = z.strictObject({
  election: ElectionIdSchema.optional(),
  county: TierIdSchema.optional(),
  limit: z.coerce.number().pipe(z.int().min(1).max(500)).default(100),
});

export type ErrorBody = z.infer<typeof ErrorBodySchema>;
export type Health = z.infer<typeof HealthSchema>;
export type BoardQuery = z.infer<typeof BoardQuerySchema>;
export type BoardHead = z.infer<typeof BoardHeadSchema>;
export type BoardPage = z.infer<typeof BoardPageSchema>;
export type AlertQuery = z.infer<typeof AlertQuerySchema>;
