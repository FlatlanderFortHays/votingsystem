import { z } from 'zod';
import {
  B64u32Schema,
  ElectionIdSchema,
  IsoTimestampSchema,
  TierIdSchema,
  TrusteeIdSchema,
} from './primitives.js';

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

// keys/states_fp.key: K_states, the HMAC key shared by the state tiers only (fingerprints sent to
// federal). Never committed. Federal and county code never read it.
export const StatesFpKeyFileSchema = z.strictObject({
  format: z.literal('vs-states-fp-key/v1'),
  algorithm: z.literal('HMAC-SHA256'),
  secretKey: B64u32Schema, // 32 random bytes
  createdAt: IsoTimestampSchema,
});

export type StatesFpKeyFile = z.infer<typeof StatesFpKeyFileSchema>;

// trustees/<electionId>/<trusteeId>.share.json (gitignored; DESIGN 8.2, 9): one trustee's secret
// key share s_i for one election. Written once (flag wx, mode 0600) by `npm run trustee:keygen`;
// never on a server, never uploaded, never printed.
export const TrusteeShareFileSchema = z.strictObject({
  format: z.literal('vs-trustee-share/v1'),
  electionId: ElectionIdSchema,
  trusteeId: TrusteeIdSchema,
  secretScalar: B64u32Schema, // s_i: 32-byte little-endian scalar in [1, l), canonical base64url
  publicKey: B64u32Schema, // K_i = s_i·G (ristretto255)
  createdAt: IsoTimestampSchema,
});
export type TrusteeShareFile = z.infer<typeof TrusteeShareFileSchema>;
