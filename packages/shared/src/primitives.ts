import { z } from 'zod';

export const TIER_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
export const ELECTION_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const ITEM_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/; // contest, option, style ids
export const DATABASE_RE = /^vote_[a-z0-9_]{1,50}$/;
// Canonical base64url without padding. The last character carries the leftover bits, which must be
// zero; restricting it makes every byte string have exactly one accepted spelling.
export const B64U16_RE = /^[A-Za-z0-9_-]{21}[AQgw]$/; // 16 bytes (alias)
export const B64U32_RE = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/; // 32 bytes (points, scalars, hashes, keys)
export const B64U64_RE = /^[A-Za-z0-9_-]{85}[AQgw]$/; // 64 bytes (Ed25519 signatures)

// Trustee ids become file names (trustees/<electionId>/<trusteeId>.share.json): no dots or separators.
export const TRUSTEE_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
export const FIPS_RE = /^[0-9]{5}$/; // state (2) + county (3) FIPS code

export const TierIdSchema = z.string().regex(TIER_ID_RE);
export const TrusteeIdSchema = z.string().regex(TRUSTEE_ID_RE);
export const FipsSchema = z.string().regex(FIPS_RE);
export const ElectionIdSchema = z.string().regex(ELECTION_ID_RE);
export const ContestIdSchema = z.string().regex(ITEM_ID_RE);
export const OptionIdSchema = z.string().regex(ITEM_ID_RE);
export const StyleIdSchema = z.string().regex(ITEM_ID_RE);
export const AliasSchema = z.string().regex(B64U16_RE);
export const B64u32Schema = z.string().regex(B64U32_RE);
export const B64u64Schema = z.string().regex(B64U64_RE);
export const b64uString = (minChars: number, maxChars: number) =>
  z
    .string()
    .min(minChars)
    .max(maxChars)
    .regex(/^[A-Za-z0-9_-]*$/);
export const IsoTimestampSchema = z.iso.datetime({ precision: 3 }); // Date#toISOString() form, 'Z' only
export const SeqSchema = z.int().min(1).max(1_000_000); // voter ballot seq (DESIGN 10.2)
export const BoardSeqSchema = z.int().min(1); // z.int() = safe integer
export const CountSchema = z.int().min(0);
export const UuidSchema = z.uuid(); // lower-case RFC 9562 UUID, e.g. from crypto.randomUUID()
export const TierKindSchema = z.enum(['county', 'state', 'federal']);
export const ElectionStateSchema = z.enum([
  'DRAFT',
  'KEY_CEREMONY',
  'OPEN',
  'CLOSED',
  'TALLYING',
  'CERTIFIED',
]);
export type TierKind = z.infer<typeof TierKindSchema>;
export type ElectionState = z.infer<typeof ElectionStateSchema>;
