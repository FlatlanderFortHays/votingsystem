// Start the count's fresh look (Phase 5b spec 7.4.2; DESIGN 12): for every county of the manifest,
// what federal sees right now at the county, at its state and at itself. Every state and county is
// asked at once (signed peer calls, PEER_TIMEOUT_MS each): its own view of the election
// (GET /election-status, which must show federal's record 4 under the pinned key and the same
// manifest: a tier that has not applied CLOSED is not observed, so its database may still change),
// then its reconcile summary (GET /reconcile/summary: the five digest fields of every county it
// holds). Federal's own observation comes from its own database. Nothing here throws for a peer
// problem: an unreachable or not-closed tier is an observation like any other, which the
// two-of-three rule then treats as the odd one.
import { verifyElectionRecordSignature } from '@vs/crypto/election';
import {
  computeReconcileSnapshot,
  snapshotDigest,
  type PeerClient,
  type PeerResult,
  type TierContext,
} from '@vs/server-core';
import {
  ReconcileSummarySchema,
  stateOfCounty,
  TierElectionStatusSchema,
  type ElectionManifest,
  type ReconcileSummary,
  type TierObservation,
} from '@vs/shared';

export type ObservationTriple = [TierObservation, TierObservation, TierObservation];

type FollowerView =
  | { ok: true; summary: ReconcileSummary }
  | { ok: false; status: 'unreachable' | 'not_closed'; detail: string };

function failureDetail(result: PeerResult<unknown>): string {
  if (result.ok) return 'bad_response';
  switch (result.kind) {
    case 'timeout':
      return 'timeout';
    case 'network':
      return 'network';
    case 'bad_response':
      return 'bad_response';
    case 'http':
      return `http_${String(result.status ?? 0)}`;
  }
}

async function askFollower(
  peers: PeerClient,
  tierId: string,
  input: {
    electionId: string;
    manifestHash: string;
    recordFourHash: string;
    federalPublicKey: string;
  },
): Promise<FollowerView> {
  const { electionId } = input;
  const unreachable = (detail: string): FollowerView => ({
    ok: false,
    status: 'unreachable',
    detail,
  });
  const notClosed = (detail: string): FollowerView => ({ ok: false, status: 'not_closed', detail });

  const status = await peers.call(tierId, {
    method: 'GET',
    path: `/election-status/${encodeURIComponent(electionId)}`,
    schema: TierElectionStatusSchema,
  });
  if (!status.ok) return unreachable(failureDetail(status));
  const s = status.body;
  if (s.tier !== tierId || s.electionId !== electionId) return unreachable('bad_response');
  if (s.state !== 'CLOSED') return notClosed(`state:${s.state ?? 'none'}`);
  if (s.lastRecord === null) return notClosed('no_record');
  const sig = verifyElectionRecordSignature(s.lastRecord, input.federalPublicKey);
  if (!sig.ok || sig.record.seq !== 4 || sig.recordHash !== input.recordFourHash) {
    return notClosed('record_invalid');
  }
  if (s.manifestHash !== input.manifestHash) return notClosed('other_manifest');

  const summary = await peers.call(tierId, {
    method: 'GET',
    path: `/reconcile/summary?election=${encodeURIComponent(electionId)}`,
    schema: ReconcileSummarySchema,
  });
  if (!summary.ok) return unreachable(failureDetail(summary));
  if (summary.body.tier !== tierId || summary.body.electionId !== electionId) {
    return unreachable('bad_response');
  }
  return { ok: true, summary: summary.body };
}

function observationOf(
  role: TierObservation['role'],
  tierId: string,
  view: FollowerView,
  countyId: string,
): TierObservation {
  if (!view.ok) {
    return {
      role,
      tier: tierId,
      status: view.status,
      digest: null,
      asOf: null,
      detail: view.detail,
    };
  }
  const entry = view.summary.counties.find((c) => c.snapshot.countyId === countyId);
  if (entry === undefined) {
    return {
      role,
      tier: tierId,
      status: 'unreachable',
      digest: null,
      asOf: null,
      detail: 'bad_response',
    };
  }
  return {
    role,
    tier: tierId,
    status: 'ok',
    digest: snapshotDigest(entry.snapshot),
    asOf: entry.snapshot.asOf,
    detail: null,
  };
}

/** Observations by county id: [county, state, federal] for every county of the manifest. */
export async function gatherObservations(
  ctx: TierContext,
  peers: PeerClient,
  input: {
    electionId: string;
    manifest: ElectionManifest;
    manifestHash: string;
    recordFourHash: string;
  },
): Promise<Map<string, ObservationTriple>> {
  const cfg = ctx.jurisdictions;
  const federalPublicKey = cfg.federal.publicKey;
  if (federalPublicKey === null) throw new Error('no pinned federal key in config');
  const countyIds = input.manifest.ballotStyles.map((s) => s.countyId);
  const followers = new Set<string>();
  for (const countyId of countyIds) {
    followers.add(countyId);
    followers.add(stateOfCounty(cfg, countyId));
  }
  const views = new Map<string, FollowerView>();
  await Promise.all(
    [...followers].map(async (tierId) => {
      views.set(
        tierId,
        await askFollower(peers, tierId, {
          electionId: input.electionId,
          manifestHash: input.manifestHash,
          recordFourHash: input.recordFourHash,
          federalPublicKey,
        }),
      );
    }),
  );
  const out = new Map<string, ObservationTriple>();
  for (const countyId of countyIds) {
    const stateId = stateOfCounty(cfg, countyId);
    const own = await computeReconcileSnapshot(ctx.pool, ctx.tier.id, input.electionId, countyId);
    out.set(countyId, [
      observationOf('county', countyId, views.get(countyId)!, countyId),
      observationOf('state', stateId, views.get(stateId)!, countyId),
      {
        role: 'federal',
        tier: ctx.tier.id,
        status: 'ok',
        digest: snapshotDigest(own),
        asOf: own.asOf,
        detail: null,
      },
    ]);
  }
  return out;
}
