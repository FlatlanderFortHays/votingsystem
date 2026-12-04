// '@vs/server-core/lifecycle': the election lifecycle at every tier (DESIGN 7; spec 8). Storage of
// federal's signed lifecycle records and manifest, each tier's public status view, and the follow
// loop states and counties run to verify and apply what federal signs.
export {
  applyElectionRecord,
  COUNT_LOOK_LOCK_KEY,
  ELECTION_LOCK_KEY,
  listElectionRecords,
  listUnfinishedElectionIds,
  readElectionHead,
  storeElectionManifest,
} from './store.js';
export type { ElectionHead, StoredElectionManifest, StoredElectionRecord } from './store.js';
export { readTierElectionStatus } from './status.js';
export { createElectionFollowExtension, runElectionSync } from './follow.js';
export type { ElectionSyncReport, RecordAppliedHook } from './follow.js';
export {
  DEMO_YEAR_LOCK_KEY,
  listDemoYearRecords,
  readCurrentYear,
  readDemoYearStatus,
  readElectionYear,
  readNewestStoredYear,
  runDemoYearSync,
  storeDemoYearRecord,
} from './demo-year.js';
export type { DemoYearClock, DemoYearSyncReport, StoredDemoYearRecord } from './demo-year.js';
