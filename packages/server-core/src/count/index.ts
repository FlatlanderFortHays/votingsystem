// '@vs/server-core/count': the count at every tier (Phase 5b spec 7.3; DESIGN 8.6, 12). Storage of
// federal's signed count basis, the trustees' verified decryption shares and this tier's per-county
// results; the follower's re-check of the basis; the count step (states, counties and federal's own
// results); and the public GET /totals and GET /results.
export { createCountExtension } from './extension.js';
export type { CountExtension } from './extension.js';
export {
  listStoredResults,
  listStoredShares,
  readStoredBasis,
  storeCountBasis,
  storeResult,
  storeTrusteeShares,
} from './store.js';
export type { StoredBasis, StoredResult, StoredShareRow } from './store.js';
export {
  COUNT_BACKOFF_BASE_MS,
  COUNT_BACKOFF_MAX_MS,
  COUNT_IDLE_PASSES,
  CountMemory,
  runCountSync,
} from './step.js';
export type { BasisRefusal, CountSyncReport } from './step.js';
export { recheckBasis } from './recheck.js';
export type { RecheckOutcome } from './recheck.js';
export { readTierResults, readTierTotals } from './routes.js';
