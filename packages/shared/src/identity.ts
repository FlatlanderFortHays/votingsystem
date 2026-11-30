// PII wire shape of an applicant's identity and the exact normalisation used for DMV matching,
// in-state dedup and the federal fingerprint. Every identity in this project is a generated fake,
// but these fields are still treated as sensitive: never logged, never on a board, never sent to
// federal, never in a URL or an error message.
import { z } from 'zod';

const NAME_RE = /^[\p{L}\p{M}][\p{L}\p{M}' .-]*$/u;
const ADDRESS_RE = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} '.,#/-]*$/u;

export const PersonNameSchema = z.string().min(1).max(60).regex(NAME_RE);
export const DateOfBirthSchema = z.iso
  .date()
  .refine((d) => d >= '1900-01-01' && d <= '2100-12-31', { message: 'date of birth out of range' });
export const AddressLineSchema = z.string().min(1).max(100).regex(ADDRESS_RE);
export const CityNameSchema = z.string().min(1).max(60).regex(NAME_RE);
export const PostalCodeSchema = z.string().regex(/^[0-9]{5}$/);
export const LicenceNumberSchema = z.string().regex(/^[A-Z]{2}[0-9]{8}$/);
export const Ssn4Schema = z.string().regex(/^[0-9]{4}$/);

export const IdentityInputSchema = z.strictObject({
  givenName: PersonNameSchema,
  familyName: PersonNameSchema,
  dateOfBirth: DateOfBirthSchema, // YYYY-MM-DD
  addressLine1: AddressLineSchema,
  city: CityNameSchema,
  postalCode: PostalCodeSchema,
  licenceNumber: LicenceNumberSchema,
  ssn4: Ssn4Schema,
});
export type IdentityInput = z.infer<typeof IdentityInputSchema>;
export const IDENTITY_FIELDS = [
  'givenName',
  'familyName',
  'dateOfBirth',
  'addressLine1',
  'city',
  'postalCode',
  'licenceNumber',
  'ssn4',
] as const satisfies readonly (keyof IdentityInput)[];

/**
 * Exact normalisation used for DMV matching, in-state dedup and the federal fingerprint:
 *   NFKC -> toUpperCase() -> toLowerCase() -> NFKC -> every run of /\s+/u becomes ' ' -> trim.
 * (upper-then-lower approximates Unicode case folding: 'ß' -> 'ss', final sigma is consistent).
 */
export function normalizeText(s: string): string {
  return s
    .normalize('NFKC')
    .toUpperCase()
    .toLowerCase()
    .normalize('NFKC')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** normalizeText(`${givenName} ${familyName}`) */
export function nameKey(givenName: string, familyName: string): string {
  return normalizeText(`${givenName} ${familyName}`);
}

export interface NormalizedIdentity {
  givenName: string; // normalizeText
  familyName: string; // normalizeText
  nameKey: string;
  dateOfBirth: string; // as is (already ISO)
  addressLine1: string; // normalizeText
  city: string; // normalizeText
  postalCode: string; // as is
  licenceNumber: string; // as is
  ssn4: string; // as is
}

export function normalizeIdentity(i: IdentityInput): NormalizedIdentity {
  return {
    givenName: normalizeText(i.givenName),
    familyName: normalizeText(i.familyName),
    nameKey: nameKey(i.givenName, i.familyName),
    dateOfBirth: i.dateOfBirth,
    addressLine1: normalizeText(i.addressLine1),
    city: normalizeText(i.city),
    postalCode: i.postalCode,
    licenceNumber: i.licenceNumber,
    ssn4: i.ssn4,
  };
}

const NORMALIZED_FIELDS = [
  'givenName',
  'familyName',
  'nameKey',
  'dateOfBirth',
  'addressLine1',
  'city',
  'postalCode',
  'licenceNumber',
  'ssn4',
] as const satisfies readonly (keyof NormalizedIdentity)[];

/** Every NormalizedIdentity field equal. */
export function identitiesMatch(a: IdentityInput, b: IdentityInput): boolean {
  const na = normalizeIdentity(a);
  const nb = normalizeIdentity(b);
  return NORMALIZED_FIELDS.every((field) => na[field] === nb[field]);
}
