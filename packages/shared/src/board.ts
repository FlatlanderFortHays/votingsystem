import { z } from 'zod';
import { AlertBodySchema } from './alerts.js';
import {
  CredentialEnrollViaSchema,
  CredentialRevokeReasonSchema,
  PrincipalRoleSchema,
} from './auth.js';
import { DecryptionSharesBodySchema, ResultBodySchema, SignedCountBasisSchema } from './count.js';
import { SignedDemoYearRecordSchema } from './demo-year.js';
import { SignedElectionRecordSchema } from './election.js';
import { SignedManifestSchema } from './manifest.js';
import {
  AliasSchema,
  B64u32Schema,
  B64u64Schema,
  b64uString,
  BoardSeqSchema,
  CountSchema,
  ElectionIdSchema,
  ElectionStateSchema,
  IsoTimestampSchema,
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
  'alias_links_deleted',
  'demo_year',
  'count_basis',
] as const;
export const BoardEntryTypeSchema = z.enum(BOARD_ENTRY_TYPES);
export type BoardEntryType = z.infer<typeof BoardEntryTypeSchema>;

// One voting-key credential in a roster_entry body (DESIGN 10.1).
export const RosterCredentialSchema = z.strictObject({
  credentialId: b64uString(1, 1366),
  publicKey: b64uString(1, 1366),
  algorithm: z.int(), // COSE alg id
});

export const BoardBodySchemas = {
  manifest: SignedManifestSchema,
  // One entry per lifecycle step, at every tier (DESIGN 7). `federal` is federal's signed lifecycle
  // record the entry applies: evidence anyone can check against the pinned federal key.
  state_change: z
    .strictObject({
      electionId: ElectionIdSchema,
      from: ElectionStateSchema.nullable(),
      to: ElectionStateSchema,
      at: IsoTimestampSchema,
      federal: SignedElectionRecordSchema,
    })
    .superRefine((b, ctx) => {
      const r = b.federal.record;
      if (r.electionId !== b.electionId || r.from !== b.from || r.to !== b.to || r.at !== b.at) {
        ctx.addIssue({
          code: 'custom',
          path: ['federal', 'record'],
          message: 'the federal record must match electionId, from, to and at',
        });
      }
    }),
  // The alias's COMPLETE active voting-key set after the change. In this system it always holds
  // exactly one credential: a new key revokes every earlier key of that alias, so a reader
  // reconstructs an alias's active key from its newest roster_entry (there is no separate
  // "revoked" entry).
  roster_entry: z.strictObject({
    electionId: ElectionIdSchema,
    countyId: TierIdSchema,
    alias: AliasSchema,
    credentials: z.array(RosterCredentialSchema).min(1).max(10),
  }),
  // Non-PII and election-independent: no credential id or alias, so an enrollment time can never be
  // linked to a later roster alias. Per-county counts by role / via / reason are public.
  credential_enroll: z.strictObject({
    countyId: TierIdSchema,
    role: PrincipalRoleSchema,
    via: CredentialEnrollViaSchema,
  }),
  credential_revoke: z.strictObject({
    countyId: TierIdSchema,
    role: PrincipalRoleSchema,
    reason: CredentialRevokeReasonSchema,
    credentials: z.int().min(1).max(100), // passkeys revoked by this one action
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
  // Phase 5b: one entry per trustee per tier, the shares this tier verified and stored.
  decryption_share: DecryptionSharesBodySchema,
  // Phase 5b: this tier's result for one county (counted, disputed or withheld).
  result: ResultBodySchema,
  // The county deleted every alias -> voter link of the election in the transaction that applied
  // CLOSED (THREAT_MODEL S24); `deleted` is how many. County boards only.
  alias_links_deleted: z.strictObject({
    electionId: ElectionIdSchema,
    countyId: TierIdSchema,
    deleted: CountSchema,
    at: IsoTimestampSchema,
  }),
  // Phase 5a: federal's signed "Start next year" record, appended word for word by every tier that
  // verified and applied it (federal too, when it signs one).
  demo_year: SignedDemoYearRecordSchema,
  // Phase 5b: federal's signed count basis, appended word for word by federal and by every tier
  // that re-checked and accepted it.
  count_basis: SignedCountBasisSchema,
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
  wireEntry('alias_links_deleted'),
  wireEntry('demo_year'),
  wireEntry('count_basis'),
]);
export type BoardEntryWire = z.infer<typeof BoardEntryWireSchema>;

// A roster_entry as served by GET /board and carried by POST /roster (tier-signed by the county).
export const RosterEntryWireSchema = wireEntry('roster_entry');
export type RosterEntryWire = z.infer<typeof RosterEntryWireSchema>;
export type RosterCredential = z.infer<typeof RosterCredentialSchema>;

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
