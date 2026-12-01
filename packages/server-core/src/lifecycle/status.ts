// GET /election-status/:electionId (spec 11): one tier's own view of an election, from the records
// and manifest this tier itself verified and applied. The website compares these views across all
// six tiers and checks each lastRecord against the pinned federal key.
import type { TierElectionStatus } from '@vs/shared';
import type { Queryable } from '../db.js';
import { readElectionHead } from './store.js';

/** Unknown election: every field but tier/electionId is null ("not yet" for a lagging tier). */
export async function readTierElectionStatus(
  q: Queryable,
  tierId: string,
  electionId: string,
): Promise<TierElectionStatus> {
  const head = await readElectionHead(q, electionId);
  if (head === null) {
    return {
      tier: tierId,
      electionId,
      state: null,
      manifestHash: null,
      lastRecord: null,
      lastRecordBoardSeq: null,
      updatedAt: null,
    };
  }
  return {
    tier: tierId,
    electionId,
    state: head.state,
    manifestHash: head.manifest?.manifestHash ?? null,
    lastRecord: head.last?.signed ?? null,
    lastRecordBoardSeq: head.last?.boardSeq ?? null,
    updatedAt: head.updatedAt.toISOString(),
  };
}
