import { z } from 'zod';
import { AlertBodySchema } from './alerts.js';
import { DecryptionShareSchema } from './ballot.js';
import { SignedManifestSchema } from './manifest.js';
import {
  AliasSchema,
  B64u32Schema,
  B64u64Schema,
  b64uString,
  BoardSeqSchema,
  ContestIdSchema,
  CountSchema,
  ElectionIdSchema,
  ElectionStateSchema,
  IsoTimestampSchema,
  OptionIdSchema,
  SeqSchema,
  TierIdSchema,
} from './primitives.js';

// Same order and values as the ledger constant in @vs/crypto (a test asserts equality).
export const BOARD_ENTRY_TYPES = [
  'manifest',
  'state_change',
  'roster_entry',
  'credential_enroll',
  'credential_revoke',
  'ballot_cast',
  'ballot_spoiled',
  'alert',
  'decryption_share',
  'result',
] as const;
export const BoardEntryTypeSchema = z.enum(BOARD_ENTRY_TYPES);
export type BoardEntryType = z.infer<typeof BoardEntryTypeSchema>;

const CredentialSchema = z.strictObject({
  credentialId: b64uString(1, 1366),
  publicKey: b64uString(1, 1366),
  algorithm: z.int(), // COSE alg id
});

export const BoardBodySchemas = {
  manifest: SignedManifestSchema,
  state_change: z.strictObject({
    electionId: ElectionIdSchema,
    from: ElectionStateSchema.nullable(),
    to: ElectionStateSchema,
    at: IsoTimestampSchema,
  }),
  roster_entry: z.strictObject({
    electionId: ElectionIdSchema,
    countyId: TierIdSchema,
    alias: AliasSchema,
    credentials: z.array(CredentialSchema).min(1).max(10),
  }),
  credential_enroll: z.strictObject({
    electionId: ElectionIdSchema,
    countyId: TierIdSchema,
    alias: AliasSchema,
    credential: CredentialSchema,
  }),
  credential_revoke: z.strictObject({
    electionId: ElectionIdSchema,
    countyId: TierIdSchema,
    alias: AliasSchema,
    credentialId: b64uString(1, 1366),
    reason: z.enum(['voter_request', 'recovery', 'admin']),
  }),
  ballot_cast: z.strictObject({
    electionId: ElectionIdSchema,
    countyId: TierIdSchema,
    alias: AliasSchema,
    seq: SeqSchema,
    tc: B64u32Schema,
  }),
  ballot_spoiled: z.strictObject({
    electionId: ElectionIdSchema,
    countyId: TierIdSchema,
    tc: B64u32Schema,
  }),
  alert: AlertBodySchema,
  decryption_share: z.strictObject({
    electionId: ElectionIdSchema,
    share: DecryptionShareSchema,
  }),
  result: z.strictObject({
    electionId: ElectionIdSchema,
    countyId: TierIdSchema,
    contests: z.array(
      z.strictObject({
        contestId: ContestIdSchema,
        options: z.array(z.strictObject({ optionId: OptionIdSchema, count: CountSchema })),
      }),
    ),
  }),
} as const satisfies Record<BoardEntryType, z.ZodType>;

export type BoardBody<T extends BoardEntryType> = z.infer<(typeof BoardBodySchemas)[T]>;

function wireEntry<T extends BoardEntryType>(entryType: T) {
  return z.strictObject({
    seq: BoardSeqSchema,
    prevHash: B64u32Schema,
    entryType: z.literal(entryType),
    body: BoardBodySchemas[entryType],
    entryHash: B64u32Schema,
    sig: B64u64Schema,
    createdAt: IsoTimestampSchema,
  });
}

// Public board entry as served by GET /board (DESIGN 13.2).
export const BoardEntryWireSchema = z.discriminatedUnion('entryType', [
  wireEntry('manifest'),
  wireEntry('state_change'),
  wireEntry('roster_entry'),
  wireEntry('credential_enroll'),
  wireEntry('credential_revoke'),
  wireEntry('ballot_cast'),
  wireEntry('ballot_spoiled'),
  wireEntry('alert'),
  wireEntry('decryption_share'),
  wireEntry('result'),
]);
export type BoardEntryWire = z.infer<typeof BoardEntryWireSchema>;

export function validateBoardBody(
  entryType: BoardEntryType,
  body: unknown,
): { ok: true } | { ok: false; message: string } {
  const schema: z.ZodType | undefined = BoardBodySchemas[entryType];
  if (schema === undefined) return { ok: false, message: `unknown entry type "${entryType}"` };
  const result = schema.safeParse(body);
  if (result.success) return { ok: true };
  return {
    ok: false,
    message: result.error.issues
      .map((i) => `${i.path.length > 0 ? i.path.map(String).join('.') : '(body)'}: ${i.message}`)
      .join('; '),
  };
}
