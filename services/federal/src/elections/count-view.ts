// Federal's public count view (Phase 5b spec 7.4.5): GET /elections/:electionId/count. The signed
// count basis, each trustee's verified decryption shares (share-target order) and the refused
// uploads (newest 50, oldest first). Every state and county pulls it in its count step and verifies
// every proof itself; the trustee CLI, the simulator and the browser verify the basis. A new route,
// so the election detail the deployed site parses keeps its shape.
import { basisShareTargets } from '@vs/crypto/election';
import { listStoredShares, readStoredBasis } from '@vs/server-core/count';
import { readElectionHead } from '@vs/server-core/lifecycle';
import type { Queryable } from '@vs/server-core';
import {
  COUNT_VIEW_FORMAT,
  CountViewSchema,
  listTrustees,
  MAX_COUNT_REFUSALS,
  type CountRefusal,
  type CountTrusteeView,
  type CountView,
  type DecryptionShareWire,
  type JurisdictionsConfig,
} from '@vs/shared';

/** null: unknown election. Throws on a corrupted row. */
export async function readCountView(
  q: Queryable,
  cfg: JurisdictionsConfig,
  electionId: string,
): Promise<CountView | null> {
  const head = await readElectionHead(q, electionId);
  if (head === null) return null;
  const stored = await readStoredBasis(q, electionId);
  const trusteeIds =
    head.manifest !== null
      ? head.manifest.signed.manifest.trustees.map((t) => t.trusteeId)
      : listTrustees(cfg).map((t) => t.id);

  const order = new Map<string, number>();
  if (stored !== null) {
    basisShareTargets(stored.signed.basis).forEach((t, i) => {
      order.set(`${t.countyId}/${t.contestId}/${t.optionId}`, i);
    });
  }
  const rows = stored === null ? [] : await listStoredShares(q, electionId);
  const trustees = trusteeIds.map((trusteeId): CountTrusteeView => {
    const mine = rows.filter((r) => r.trusteeId === trusteeId);
    const first = mine[0];
    if (first === undefined) {
      return { trusteeId, shares: null, uploadedAt: null, boardSeq: null };
    }
    const rank = (s: DecryptionShareWire): number =>
      order.get(`${s.countyId}/${s.contestId}/${s.optionId}`) ?? Number.MAX_SAFE_INTEGER;
    return {
      trusteeId,
      shares: mine.map((r) => r.share).sort((a, b) => rank(a) - rank(b)),
      uploadedAt: first.storedAt.toISOString(),
      boardSeq: first.boardSeq,
    };
  });

  const refused = await q.query<{ detail: Record<string, unknown>; created_at: Date }>(
    `SELECT detail, created_at FROM election_admin_actions
      WHERE election_id = $1 AND action = 'shares_refused'
      ORDER BY id DESC LIMIT $2`,
    [electionId, MAX_COUNT_REFUSALS],
  );
  const refusals = refused.rows.reverse().map((r): CountRefusal => ({
    trusteeId: String(r.detail.trusteeId),
    countyId: String(r.detail.countyId),
    contestId: String(r.detail.contestId),
    optionId: String(r.detail.optionId),
    reason: 'invalid_share',
    at: r.created_at.toISOString(),
  }));

  return CountViewSchema.parse({
    format: COUNT_VIEW_FORMAT,
    electionId,
    state: head.state,
    basis: stored?.signed ?? null,
    basisHash: stored?.basisHash ?? null,
    basisBoardSeq: stored?.boardSeq ?? null,
    trustees,
    refusals,
  });
}
