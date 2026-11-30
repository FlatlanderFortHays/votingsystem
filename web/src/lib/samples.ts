// "Use a sample identity": fills the form from the deterministic fake DMV (@vs/identities), so the
// registrar's DMV check matches. Every identity is fictional.
import { layoutOfCounty, sampleIdentity, type SampleKind } from '@vs/identities';
import type { IdentityInput, JurisdictionsConfig } from '@vs/shared';

export const SAMPLE_KINDS: readonly { kind: SampleKind; label: string }[] = [
  { kind: 'regular', label: 'Regular voter' },
  { kind: 'mover', label: 'Registered in another state too (mover)' },
  { kind: 'namesake', label: 'Same name and birth date as another voter (namesake)' },
];

/** Kinds that have at least one identity in this county (movers live in some counties only). */
export function availableSampleKinds(cfg: JurisdictionsConfig, countyId: string): SampleKind[] {
  const layout = layoutOfCounty(cfg, countyId);
  return SAMPLE_KINDS.map((k) => k.kind).filter(
    (kind) => sampleIdentity(layout, countyId, kind, 0) !== null,
  );
}

/** A sample identity (only the eight form fields), or null when the kind has none here. */
export function pickSampleIdentity(
  cfg: JurisdictionsConfig,
  countyId: string,
  kind: SampleKind,
  index: number,
): IdentityInput | null {
  const id = sampleIdentity(layoutOfCounty(cfg, countyId), countyId, kind, index);
  if (id === null) return null;
  return {
    givenName: id.givenName,
    familyName: id.familyName,
    dateOfBirth: id.dateOfBirth,
    addressLine1: id.addressLine1,
    city: id.city,
    postalCode: id.postalCode,
    licenceNumber: id.licenceNumber,
    ssn4: id.ssn4,
  };
}

/** A random non-negative index (sampleIdentity reduces it modulo the number of identities). */
export function randomSampleIndex(): number {
  const buf = new Uint32Array(1);
  globalThis.crypto.getRandomValues(buf);
  return buf[0] ?? 0;
}
