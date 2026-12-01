// Deterministic fake identities (spec 6). The state DMV seed and the web "sample identity" helper
// both call these functions, so the algorithm is exact: changing any draw order changes every
// identity. All output is fictional; it still flows through the PII-handling paths unchanged.
import { concatBytes, lpUtf8, sha256 } from '@vs/crypto/ledger';
import {
  SIM_MAX_VOTERS_PER_COUNTY,
  SIM_VOTER_IDENTITY_OFFSET,
  type IdentityInput,
  type JurisdictionsConfig,
} from '@vs/shared';
import {
  FAMILY_NAMES,
  GIVEN_NAMES,
  REAL_TOWNS,
  STREETS,
  STREET_SUFFIXES,
  TOWN_SUFFIXES,
} from './data.js';
import { createRng, type Rng } from './rng.js';

export interface FakeIdentity extends IdentityInput {
  stateId: string;
  countyId: string;
}
/** One state and its counties, in config order. */
export interface StateLayout {
  stateId: string;
  counties: readonly string[];
}
export type SampleKind = 'regular' | 'mover' | 'namesake';

export const DMV_REGULAR_PER_COUNTY = 200;
export const DMV_NAMESAKES_PER_COUNTY = 3;
export const DMV_MOVERS = 5;

const DAY_MS = 86_400_000;
const DOB_FIRST_MS = Date.UTC(1940, 0, 1);
const DOB_DAYS = (Date.UTC(2006, 11, 31) - DOB_FIRST_MS) / DAY_MS + 1; // inclusive

export function stateLayouts(cfg: JurisdictionsConfig): StateLayout[] {
  return cfg.states.map((s) => ({ stateId: s.id, counties: s.counties.map((c) => c.id) }));
}

/** Throws if the county is not in the config. */
export function layoutOfCounty(cfg: JurisdictionsConfig, countyId: string): StateLayout {
  const layout = stateLayouts(cfg).find((l) => l.counties.includes(countyId));
  if (layout === undefined) throw new Error(`unknown county "${countyId}"`);
  return layout;
}

function checkIndex(name: string, index: number, count: number): void {
  if (!Number.isInteger(index) || index < 0 || index >= count) {
    throw new RangeError(`${name}: index ${index} is not an integer in 0..${count - 1}`);
  }
}

function countyOrdinal(layout: StateLayout, countyId: string): number {
  const i = layout.counties.indexOf(countyId);
  if (i < 0) throw new Error(`county "${countyId}" is not in state "${layout.stateId}"`);
  return i + 1;
}

function titleCase(id: string): string {
  return id
    .split('-')
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, '0');
}

function licencePrefix(stateId: string): string {
  const letters = stateId
    .replace(/[^a-z]/g, '')
    .toUpperCase()
    .slice(0, 2);
  return letters.padEnd(2, 'X');
}

function countyPostalBase(stateId: string, countyId: string): number {
  const h = sha256(
    concatBytes(lpUtf8('vs/identities/postal/v1'), lpUtf8(stateId), lpUtf8(countyId)),
  );
  const first = new DataView(h.buffer, h.byteOffset, h.byteLength).getUint32(0, false);
  return 10_000 + (first % 80_000);
}

interface Person {
  givenName: string;
  familyName: string;
  dateOfBirth: string;
  ssn4: string;
}

function drawDateOfBirth(rng: Rng): string {
  return new Date(DOB_FIRST_MS + rng.int(DOB_DAYS) * DAY_MS).toISOString().slice(0, 10);
}

function drawSsn4(rng: Rng): string {
  return pad(1 + rng.int(9999), 4);
}

function drawPerson(rng: Rng): Person {
  const givenName = rng.pick(GIVEN_NAMES);
  const familyName = rng.pick(FAMILY_NAMES);
  const dateOfBirth = drawDateOfBirth(rng);
  const ssn4 = drawSsn4(rng);
  return { givenName, familyName, dateOfBirth, ssn4 };
}

function drawAddress(
  rng: Rng,
  stateId: string,
  countyId: string,
): { addressLine1: string; city: string; postalCode: string } {
  const addressLine1 = `${1 + rng.int(9899)} ${rng.pick(STREETS)} ${rng.pick(STREET_SUFFIXES)}`;
  const town = rng.int(5);
  // The 15 real counties of the default map get real towns; every other county (the test
  // fixture's) keeps the generated town, byte for byte. The draws are the same either way.
  const real = REAL_TOWNS[`${stateId}/${countyId}`]?.[town];
  if (real !== undefined) return { addressLine1, city: real.name, postalCode: real.postalCode };
  const city = `${titleCase(countyId)} ${TOWN_SUFFIXES[town] as string}`;
  const postalCode = String(countyPostalBase(stateId, countyId) + town);
  return { addressLine1, city, postalCode };
}

function assemble(
  stateId: string,
  countyId: string,
  person: Person,
  address: { addressLine1: string; city: string; postalCode: string },
  licenceNumber: string,
): FakeIdentity {
  return {
    givenName: person.givenName,
    familyName: person.familyName,
    dateOfBirth: person.dateOfBirth,
    addressLine1: address.addressLine1,
    city: address.city,
    postalCode: address.postalCode,
    licenceNumber,
    ssn4: person.ssn4,
    stateId,
    countyId,
  };
}

/** 0 <= index < 200. */
export function regularIdentity(
  layout: StateLayout,
  countyId: string,
  index: number,
): FakeIdentity {
  checkIndex('regularIdentity', index, DMV_REGULAR_PER_COUNTY);
  const ord = countyOrdinal(layout, countyId);
  const rng = createRng(`regular/${layout.stateId}/${countyId}/${index}`);
  const person = drawPerson(rng);
  const address = drawAddress(rng, layout.stateId, countyId);
  const licence = `${licencePrefix(layout.stateId)}${pad(ord, 2)}${pad(index, 6)}`;
  return assemble(layout.stateId, countyId, person, address, licence);
}

/**
 * Simulated voter k (0 <= k < SIM_MAX_VOTERS_PER_COUNTY = 130) of a county (DESIGN 20):
 * regularIdentity(layout, countyId, SIM_VOTER_IDENTITY_OFFSET + k), i.e. DMV regular indexes
 * 70..199. The website's "regular" samples use 0..69, so a person trying the site never collides
 * with a simulated voter. RangeError otherwise.
 */
export function simulatedVoterIdentity(
  layout: StateLayout,
  countyId: string,
  k: number,
): FakeIdentity {
  checkIndex('simulatedVoterIdentity', k, SIM_MAX_VOTERS_PER_COUNTY);
  return regularIdentity(layout, countyId, SIM_VOTER_IDENTITY_OFFSET + k);
}

/** Same name and date of birth as regularIdentity(county, index), different person. 0 <= index < 3. */
export function namesakeIdentity(
  layout: StateLayout,
  countyId: string,
  index: number,
): FakeIdentity {
  checkIndex('namesakeIdentity', index, DMV_NAMESAKES_PER_COUNTY);
  const ord = countyOrdinal(layout, countyId);
  const twin = regularIdentity(layout, countyId, index);
  const rng = createRng(`namesake/${layout.stateId}/${countyId}/${index}`);
  const ssn4 = drawSsn4(rng);
  const address = drawAddress(rng, layout.stateId, countyId);
  const person: Person = {
    givenName: twin.givenName,
    familyName: twin.familyName,
    dateOfBirth: twin.dateOfBirth,
    ssn4,
  };
  const licence = `${licencePrefix(layout.stateId)}${pad(ord, 2)}${pad(800_000 + index, 6)}`;
  return assemble(layout.stateId, countyId, person, address, licence);
}

/** The same person (name, dob, ssn4) in every state, with a per-state address. 0 <= index < 5. */
export function moverIdentity(layout: StateLayout, index: number): FakeIdentity {
  checkIndex('moverIdentity', index, DMV_MOVERS);
  if (layout.counties.length === 0) throw new Error(`state "${layout.stateId}" has no counties`);
  const countyId = layout.counties[index % layout.counties.length] as string;
  const person = drawPerson(createRng(`mover/${index}`));
  const address = drawAddress(
    createRng(`mover/${index}/${layout.stateId}`),
    layout.stateId,
    countyId,
  );
  const licence = `${licencePrefix(layout.stateId)}00${pad(900_000 + index, 6)}`;
  return assemble(layout.stateId, countyId, person, address, licence);
}

export function moverIndexesForCounty(layout: StateLayout, countyId: string): number[] {
  countyOrdinal(layout, countyId); // throws for a county of another state
  const out: number[] = [];
  for (let i = 0; i < DMV_MOVERS; i++) {
    if (layout.counties[i % layout.counties.length] === countyId) out.push(i);
  }
  return out;
}

/**
 * Every DMV record of one state, deterministic order: per county (config order) regulars 0..199
 * then namesakes 0..2; then movers 0..4. Licence numbers are unique.
 */
export function dmvSeed(layout: StateLayout): FakeIdentity[] {
  const out: FakeIdentity[] = [];
  for (const countyId of layout.counties) {
    for (let i = 0; i < DMV_REGULAR_PER_COUNTY; i++) out.push(regularIdentity(layout, countyId, i));
    for (let i = 0; i < DMV_NAMESAKES_PER_COUNTY; i++) {
      out.push(namesakeIdentity(layout, countyId, i));
    }
  }
  for (let i = 0; i < DMV_MOVERS; i++) out.push(moverIdentity(layout, i));
  return out;
}

/**
 * Convenience for the web helper; null when `kind` has no identity in that county. `index` is any
 * integer >= 0 (e.g. a random one): it is reduced modulo the number of identities of that kind in
 * the county (regular 200, namesake 3, mover moverIndexesForCounty(...).length).
 */
export function sampleIdentity(
  layout: StateLayout,
  countyId: string,
  kind: SampleKind,
  index: number,
): FakeIdentity | null {
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new RangeError(`sampleIdentity: index ${index} is not an integer >= 0`);
  }
  countyOrdinal(layout, countyId);
  switch (kind) {
    case 'regular':
      return regularIdentity(layout, countyId, index % DMV_REGULAR_PER_COUNTY);
    case 'namesake':
      return namesakeIdentity(layout, countyId, index % DMV_NAMESAKES_PER_COUNTY);
    case 'mover': {
      const movers = moverIndexesForCounty(layout, countyId);
      if (movers.length === 0) return null;
      return moverIdentity(layout, movers[index % movers.length] as number);
    }
  }
}
