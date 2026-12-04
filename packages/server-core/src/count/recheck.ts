// A follower's re-check of federal's count basis (Phase 5b spec 7.3.3 step 2; DESIGN 8.6, 12). A
// state or county stores the basis only after checking, for the counties it holds, everything it
// can see for itself, in this order (first refusal wins):
//   1. checkCountBasis: federal's signature under the PINNED key, this election, the manifest and
//      record 5 it applied itself, the counties, the observations' tiers, the two-of-three rule,
//      and the agreed totals hashing to the agreed hash and fitting the ballot style;
//   2. its own snapshot: what the basis says federal saw at THIS tier must be what this tier holds
//      (basis_misstates_self); a county withheld as totals_malformed although this tier agreed and
//      its own (= the agreed) totals fit the ballot style is refused (basis_misstates_totals); a
//      county withheld as totals_unavailable or as unobserved here although this tier could have
//      supplied it is logged at error as evidence;
//   3. federal's own snapshot now (GET /reconcile/summary at federal): what the basis says federal
//      saw at itself must be what federal reports (basis_misstates_federal); federal unreachable
//      postpones the re-check (nothing stored, tried again next pass);
//   4. the third tier (a county: its state; a state: each of its counties), as evidence only: a
//      peer whose snapshot differs from the basis is logged at error, never a refusal (the peer may
//      be the odd one the basis already names);
//   5. its own totals against the agreed ones (recorded; a tier whose own totals differ later
//      publishes "disputed" for that county).
// A basis that misstates something this tier can see is federal equivocating (THREAT_MODEL S23):
// it is refused, logged at error on every pass while it persists, and never stored.
import { checkCountBasis, countBasisHash } from '@vs/crypto/election';
import { bytesToB64u, totalsJsonHash, totalsToJson } from '@vs/crypto/ledger';
import {
  decideCountyOutcome,
  digestsEqual,
  ReconcileSummarySchema,
  stateOfCounty,
  totalsFitStyle,
  type BasisCheck,
  type CountBasis,
  type ElectionManifest,
  type ElectionRecord,
  type ReconcileSummary,
  type SignedCountBasis,
  type SnapshotDigest,
} from '@vs/shared';
import type { TierContext } from '../extension.js';
import type { PeerClient, PeerResult } from '../peer-client.js';
import { listTotalsRows, snapshotDigest, snapshotDigestWith } from '../reconcile/snapshot.js';

export type RecheckOutcome =
  | {
      status: 'accepted';
      signed: SignedCountBasis;
      basis: CountBasis;
      basisHash: string;
      checks: BasisCheck[];
    }
  | {
      status: 'refused';
      basisHash: string;
      reason: string;
      countyId: string | null;
      detail: string;
    }
  | { status: 'postponed'; basisHash: string; detail: string };

function failureText(result: PeerResult<unknown>): string {
  if (result.ok) return 'ok';
  return result.kind === 'http' ? `http_${String(result.status)}` : result.kind;
}

/** GET /reconcile/summary at a peer, checked to be that tier's answer for this election. */
async function fetchSummary(
  peers: PeerClient,
  tierId: string,
  electionId: string,
): Promise<{ ok: true; summary: ReconcileSummary } | { ok: false; why: string }> {
  const result = await peers.call(tierId, {
    method: 'GET',
    path: `/reconcile/summary?election=${encodeURIComponent(electionId)}`,
    schema: ReconcileSummarySchema,
  });
  if (!result.ok) return { ok: false, why: failureText(result) };
  if (result.body.tier !== tierId || result.body.electionId !== electionId) {
    return { ok: false, why: 'bad_response' };
  }
  return { ok: true, summary: result.body };
}

function summaryDigest(summary: ReconcileSummary, countyId: string): SnapshotDigest | null {
  const entry = summary.counties.find((c) => c.snapshot.countyId === countyId);
  return entry === undefined ? null : snapshotDigest(entry.snapshot);
}

/** Never throws for a peer or verification problem; a database error is thrown. */
export async function recheckBasis(input: {
  ctx: TierContext;
  peers: PeerClient;
  electionId: string;
  signed: SignedCountBasis;
  manifest: ElectionManifest;
  manifestHash: string;
  tallyingRecord: { record: ElectionRecord; recordHash: string };
}): Promise<RecheckOutcome> {
  const { ctx, peers, electionId } = input;
  const cfg = ctx.jurisdictions;
  const tier = ctx.tier;
  const basisHash = countBasisHash(input.signed.basis);
  const refuse = (reason: string, countyId: string | null, detail: string): RecheckOutcome => ({
    status: 'refused',
    basisHash,
    reason,
    countyId,
    detail,
  });

  // 1. Federal's signature and everything the basis must agree with by itself.
  const federalPublicKey = cfg.federal.publicKey;
  if (federalPublicKey === null) {
    return refuse('config_incomplete', null, 'no pinned federal key in config');
  }
  const check = checkCountBasis(input.signed, {
    cfg,
    federalPublicKey,
    electionId,
    manifest: input.manifest,
    manifestHash: input.manifestHash,
    tallyingRecord: input.tallyingRecord,
  });
  if (!check.ok) return refuse(check.reason, check.countyId, check.detail);
  const { basis } = check;

  const selfIndex = tier.kind === 'county' ? 0 : 1;
  const peerIndex = tier.kind === 'county' ? 1 : 0;
  const scope = tier.scope;
  const counties = new Map(basis.counties.map((c) => [c.countyId, c]));
  for (const countyId of scope) {
    if (!counties.has(countyId)) {
      return refuse('counties_mismatch', countyId, `the basis has no county ${countyId}`);
    }
  }

  // 2. This tier's own snapshot, now, against what the basis says federal saw here.
  const own = new Map<string, SnapshotDigest>();
  const self = new Map<string, BasisCheck['self']>();
  for (const countyId of scope) {
    const digest = await snapshotDigestWith(ctx.pool, electionId, countyId);
    own.set(countyId, digest);
    const obs = counties.get(countyId)!.observations[selfIndex];
    if (obs.tier !== tier.id) {
      return refuse('observations_mismatch', countyId, `the basis does not observe ${tier.id}`);
    }
    if (obs.status === 'ok' && obs.digest !== null) {
      if (!digestsEqual(obs.digest, digest)) {
        return refuse(
          'basis_misstates_self',
          countyId,
          `the basis says ${tier.id} held ${obs.digest.ballotCount} ballots of ${countyId} (totals ${obs.digest.totalsHash}), but ${tier.id} holds ${digest.ballotCount} (totals ${digest.totalsHash})`,
        );
      }
      self.set(countyId, 'same');
    } else {
      self.set(countyId, 'not_observed');
    }
  }

  // 2b. A county the basis withholds although this tier can see it should have been counted
  //     (Phase 5b review F1). checkCountBasis already refuses totals_unavailable where federal
  //     agreed; here this tier checks what only it can see.
  for (const countyId of scope) {
    const county = counties.get(countyId)!;
    if (county.outcome !== 'withheld') continue;
    const mine = county.observations[selfIndex];
    const d = decideCountyOutcome(county.observations);
    if (
      (county.reason === 'totals_malformed' || county.reason === 'totals_unavailable') &&
      d.agreed !== null &&
      mine.status === 'ok' &&
      mine.digest !== null &&
      digestsEqual(mine.digest, d.agreed)
    ) {
      // This tier agreed, so its own totals are the agreed ones (step 2: its digest is unchanged).
      const ownTotals = totalsToJson(
        electionId,
        countyId,
        await listTotalsRows(ctx.pool, electionId, countyId),
      );
      const sameHash = bytesToB64u(totalsJsonHash(ownTotals)) === d.agreed.totalsHash;
      const fits =
        sameHash && totalsFitStyle(ownTotals, input.manifest, countyId, d.agreed.ballotCount);
      if (fits && county.reason === 'totals_malformed') {
        return refuse(
          'basis_misstates_totals',
          countyId,
          `the basis withholds ${countyId} because the agreed totals do not fit its ballot style, but ${tier.id} holds exactly those totals and they fit`,
        );
      }
      if (fits) {
        // A transient failure of federal's fetch is possible, so this is evidence, not a refusal.
        ctx.log(
          'error',
          'count: the basis withholds a county whose agreed totals this tier holds',
          {
            electionId,
            countyId,
            reason: county.reason,
          },
        );
      }
    } else if (
      county.reason === 'too_few_observations' &&
      mine.status !== 'ok' &&
      county.observations[2].status === 'ok' &&
      county.observations[2].digest !== null &&
      digestsEqual(county.observations[2].digest, own.get(countyId)!)
    ) {
      // The basis says this tier could not be observed; had it been, the county would have counted.
      // Not provable (the look may really have failed), so it is logged as evidence.
      ctx.log(
        'error',
        'count: the basis withholds a county as unobserved here, though this tier matches federal',
        {
          electionId,
          countyId,
          observed: mine.status,
        },
      );
    }
  }

  // 3. Federal's own snapshot now, against what the basis says federal saw at itself.
  const fed = await fetchSummary(peers, cfg.federal.id, electionId);
  if (!fed.ok) {
    return {
      status: 'postponed',
      basisHash,
      detail: `federal's reconcile summary is unavailable (${fed.why})`,
    };
  }
  const federal = new Map<string, BasisCheck['federal']>();
  for (const countyId of scope) {
    const obs = counties.get(countyId)!.observations[2];
    if (obs.status !== 'ok' || obs.digest === null) {
      federal.set(countyId, 'not_observed');
      continue;
    }
    const now = summaryDigest(fed.summary, countyId);
    if (now === null) {
      return {
        status: 'postponed',
        basisHash,
        detail: `federal's reconcile summary has no entry for ${countyId}`,
      };
    }
    if (!digestsEqual(obs.digest, now)) {
      return refuse(
        'basis_misstates_federal',
        countyId,
        `the basis says federal held ${obs.digest.ballotCount} ballots of ${countyId} (totals ${obs.digest.totalsHash}), but federal now reports ${now.ballotCount} (totals ${now.totalsHash})`,
      );
    }
    federal.set(countyId, 'same');
  }

  // 4. The third tier, as evidence (one call per peer, only where the basis observed it).
  const peerOf = (countyId: string): string =>
    tier.kind === 'county' ? stateOfCounty(cfg, countyId) : countyId;
  const wanted = new Set<string>();
  for (const countyId of scope) {
    if (counties.get(countyId)!.observations[peerIndex].status === 'ok')
      wanted.add(peerOf(countyId));
  }
  const summaries = new Map<string, Awaited<ReturnType<typeof fetchSummary>>>();
  await Promise.all(
    [...wanted].map(async (peerId) => {
      summaries.set(peerId, await fetchSummary(peers, peerId, electionId));
    }),
  );
  const peer = new Map<string, BasisCheck['peer']>();
  for (const countyId of scope) {
    const obs = counties.get(countyId)!.observations[peerIndex];
    if (obs.status !== 'ok' || obs.digest === null) {
      peer.set(countyId, 'not_observed');
      continue;
    }
    const peerId = peerOf(countyId);
    const answer = summaries.get(peerId);
    const now = answer?.ok === true ? summaryDigest(answer.summary, countyId) : null;
    if (now === null) {
      peer.set(countyId, 'unreachable');
    } else if (digestsEqual(obs.digest, now)) {
      peer.set(countyId, 'same');
    } else {
      peer.set(countyId, 'differs');
      ctx.log('error', "count: a peer's snapshot differs from the count basis", {
        electionId,
        countyId,
        peer: peerId,
      });
    }
  }

  // 5. This tier's own totals against the agreed ones.
  const checks: BasisCheck[] = scope.map((countyId): BasisCheck => {
    const county = counties.get(countyId)!;
    const agreed = county.outcome === 'withheld' ? null : county.agreed;
    const ownTotals: BasisCheck['ownTotals'] =
      agreed === null
        ? 'withheld'
        : own.get(countyId)!.totalsHash === agreed.totalsHash
          ? 'agreed'
          : 'differs';
    return {
      countyId,
      self: self.get(countyId)!,
      federal: federal.get(countyId)!,
      peer: peer.get(countyId)!,
      ownTotals,
    };
  });
  return { status: 'accepted', signed: check.signed, basis, basisHash: check.basisHash, checks };
}
