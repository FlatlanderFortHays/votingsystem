import { z } from 'zod';
import {
  AliasSchema,
  B64u32Schema,
  b64uString,
  ContestIdSchema,
  ElectionIdSchema,
  OptionIdSchema,
  SeqSchema,
  StyleIdSchema,
  TierIdSchema,
  TrusteeIdSchema,
} from './primitives.js';

// Wire shapes must match packages/crypto/src/ballot/types.ts exactly (a type test checks both ways).

export const CiphertextSchema = z.strictObject({ alpha: B64u32Schema, beta: B64u32Schema });

export const ZeroOneProofSchema = z.strictObject({
  a0: B64u32Schema,
  b0: B64u32Schema,
  a1: B64u32Schema,
  b1: B64u32Schema,
  c0: B64u32Schema,
  c1: B64u32Schema,
  z0: B64u32Schema,
  z1: B64u32Schema,
});

export const SumProofSchema = z.strictObject({ a: B64u32Schema, b: B64u32Schema, z: B64u32Schema });

export const EncryptedSelectionSchema = z.strictObject({
  optionId: OptionIdSchema,
  alpha: B64u32Schema,
  beta: B64u32Schema,
  proof01: ZeroOneProofSchema,
});

export const EncryptedContestSchema = z.strictObject({
  contestId: ContestIdSchema,
  selections: z.array(EncryptedSelectionSchema).min(2).max(32),
  sumProof: SumProofSchema,
});

export const EncryptedBallotSchema = z.strictObject({
  electionId: ElectionIdSchema,
  countyId: TierIdSchema,
  styleId: StyleIdSchema,
  contests: z.array(EncryptedContestSchema).min(1).max(16),
});

export const SchnorrProofSchema = z.strictObject({ a: B64u32Schema, z: B64u32Schema });

export const TrusteePublicKeySchema = z.strictObject({
  trusteeId: TrusteeIdSchema,
  publicKey: B64u32Schema,
  pok: SchnorrProofSchema,
});

export const DecryptionProofSchema = z.strictObject({
  a: B64u32Schema,
  b: B64u32Schema,
  z: B64u32Schema,
});

export const DecryptionShareSchema = z.strictObject({
  trusteeId: TrusteeIdSchema,
  countyId: TierIdSchema,
  contestId: ContestIdSchema,
  optionId: OptionIdSchema,
  share: B64u32Schema,
  proof: DecryptionProofSchema,
});

export const SelectionSecretSchema = z.strictObject({
  optionId: OptionIdSchema,
  m: z.union([z.literal(0), z.literal(1)]),
  r: B64u32Schema,
});

export const ContestSecretSchema = z.strictObject({
  contestId: ContestIdSchema,
  selections: z.array(SelectionSecretSchema).min(2).max(32),
});

export const BallotSecretsSchema = z.strictObject({
  electionId: ElectionIdSchema,
  countyId: TierIdSchema,
  styleId: StyleIdSchema,
  contests: z.array(ContestSecretSchema).min(1).max(16),
});

export const ContestStyleSpecSchema = z.strictObject({
  contestId: ContestIdSchema,
  selections: z.int().min(1).max(31),
  options: z.array(OptionIdSchema).min(2).max(32),
});

export const BallotStyleSpecSchema = z.strictObject({
  styleId: StyleIdSchema,
  countyId: TierIdSchema,
  contests: z.array(ContestStyleSpecSchema).min(1).max(16),
});

export const WebAuthnAssertionSchema = z.strictObject({
  credentialId: b64uString(1, 1366),
  authenticatorData: b64uString(50, 4096),
  clientDataJSON: b64uString(1, 8192),
  signature: b64uString(1, 1024),
});

// DESIGN 10.2: identical body sent to all three tiers.
export const CastRequestSchema = z
  .strictObject({
    electionId: ElectionIdSchema,
    countyId: TierIdSchema,
    alias: AliasSchema,
    seq: SeqSchema,
    ballot: EncryptedBallotSchema,
    tc: B64u32Schema,
    webauthn: WebAuthnAssertionSchema,
  })
  .superRefine((req, ctx) => {
    if (req.ballot.electionId !== req.electionId) {
      ctx.addIssue({
        code: 'custom',
        path: ['ballot', 'electionId'],
        message: 'ballot.electionId must equal electionId',
      });
    }
    if (req.ballot.countyId !== req.countyId) {
      ctx.addIssue({
        code: 'custom',
        path: ['ballot', 'countyId'],
        message: 'ballot.countyId must equal countyId',
      });
    }
  });

export type CiphertextWire = z.infer<typeof CiphertextSchema>;
export type ZeroOneProofWire = z.infer<typeof ZeroOneProofSchema>;
export type SumProofWire = z.infer<typeof SumProofSchema>;
export type EncryptedSelectionWire = z.infer<typeof EncryptedSelectionSchema>;
export type EncryptedContestWire = z.infer<typeof EncryptedContestSchema>;
export type EncryptedBallotWire = z.infer<typeof EncryptedBallotSchema>;
export type SchnorrProofWire = z.infer<typeof SchnorrProofSchema>;
export type TrusteePublicKeyWire = z.infer<typeof TrusteePublicKeySchema>;
export type DecryptionProofWire = z.infer<typeof DecryptionProofSchema>;
export type DecryptionShareWire = z.infer<typeof DecryptionShareSchema>;
export type SelectionSecretWire = z.infer<typeof SelectionSecretSchema>;
export type ContestSecretWire = z.infer<typeof ContestSecretSchema>;
export type BallotSecretsWire = z.infer<typeof BallotSecretsSchema>;
export type ContestStyleSpecWire = z.infer<typeof ContestStyleSpecSchema>;
export type BallotStyleSpecWire = z.infer<typeof BallotStyleSpecSchema>;
export type WebAuthnAssertionWire = z.infer<typeof WebAuthnAssertionSchema>;
export type CastRequestWire = z.infer<typeof CastRequestSchema>;
export type BallotStyleSpec = BallotStyleSpecWire;
