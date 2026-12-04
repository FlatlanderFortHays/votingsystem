// Signed tier GETs (Phase 5b spec 7.1). Every peer call carries the calling tier's signature over
// method, path, audience, timestamp and the (empty) body (peer-client.ts). A public read that the
// other tiers poll in every pass (federal's count view, every tier's /results and /totals, the
// reconcile reads) would otherwise share one per-client bucket with every visitor on the same
// address, so a request whose signature verifies against the pinned key of a configured tier other
// than this one (audience this tier, inside the skew window, never replayed) is not rate-limited
// per client. Anything else (a browser, a bad, expired or replayed signature) is a visitor as
// before. Like GET /demo-year's follower exemption in app.ts, but for every configured tier.
import type { FastifyRequest } from 'fastify';
import { b64uToBytes } from '@vs/crypto/ledger';
import { listTiers, type JurisdictionsConfig, type TierInfo } from '@vs/shared';
import { ReplayCache, TIER_HEADER, verifySignedRequest } from './request-signing.js';

/** True when a body-less request carries a valid tier signature of a configured tier other than
 *  this one (its pinned key, audience this tier, the skew window, a replay cache). Peers' GETs are
 *  then not rate-limited per client (like GET /demo-year's follower exemption). Never throws. */
export function createSignedTierCheck(deps: {
  tier: TierInfo;
  jurisdictions: JurisdictionsConfig;
  maxSkewMs: number;
}): (request: FastifyRequest) => boolean {
  const keys = new Map<string, Uint8Array>();
  for (const peer of listTiers(deps.jurisdictions)) {
    if (peer.id === deps.tier.id || peer.publicKey === null) continue;
    try {
      keys.set(peer.id, b64uToBytes(peer.publicKey, 32));
    } catch {
      // A key that does not decode never verifies anything: leave that tier out.
    }
  }
  const replays = new ReplayCache(deps.maxSkewMs * 2);
  return (request: FastifyRequest): boolean => {
    try {
      if (request.headers[TIER_HEADER] === undefined) return false;
      return verifySignedRequest({
        method: request.method,
        path: request.url,
        headers: request.headers,
        body: new Uint8Array(0),
        audience: deps.tier.id,
        nowMs: Date.now(),
        maxSkewMs: deps.maxSkewMs,
        resolvePublicKey: (tierId) => keys.get(tierId) ?? null,
        replayCache: replays,
      }).ok;
    } catch {
      return false;
    }
  };
}
