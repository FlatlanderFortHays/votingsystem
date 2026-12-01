// Deterministic fake identities (browser-safe). Used by the state DMV seed, the web sample helper
// and the simulator. Every identity is fictional.
export { createRng } from './rng.js';
export type { Rng } from './rng.js';
export {
  FAMILY_NAMES,
  GIVEN_NAMES,
  REAL_TOWNS,
  STREETS,
  STREET_SUFFIXES,
  TOWN_SUFFIXES,
} from './data.js';
export {
  DMV_MOVERS,
  DMV_NAMESAKES_PER_COUNTY,
  DMV_REGULAR_PER_COUNTY,
  dmvSeed,
  layoutOfCounty,
  moverIdentity,
  moverIndexesForCounty,
  namesakeIdentity,
  regularIdentity,
  sampleIdentity,
  simulatedVoterIdentity,
  stateLayouts,
} from './generator.js';
export type { FakeIdentity, SampleKind, StateLayout } from './generator.js';
