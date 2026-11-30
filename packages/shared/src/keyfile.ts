import { z } from 'zod';
import { B64u32Schema, IsoTimestampSchema, TierIdSchema } from './primitives.js';

// keys/<tierId>.key, JSON, mode 0600 where the OS supports it. Never committed (keys/ is gitignored).
export const TierKeyFileSchema = z.strictObject({
  format: z.literal('vs-tier-key/v1'),
  tierId: TierIdSchema,
  algorithm: z.literal('Ed25519'),
  secretKey: B64u32Schema, // 32-byte Ed25519 seed
  publicKey: B64u32Schema,
  createdAt: IsoTimestampSchema,
});

export type TierKeyFile = z.infer<typeof TierKeyFileSchema>;
