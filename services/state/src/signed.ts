// The tier-signed routes a state serves to its counties (spec 9.3). One ReplayCache per app is
// shared by every signed route, so a request captured on one route cannot be replayed on another.
import type { FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import {
  HttpError,
  ReplayCache,
  requireTierSignature,
  TIER_HEADER,
  type TierContext,
} from '@vs/server-core';

export function countySignatureCheck(ctx: TierContext): preHandlerAsyncHookHandler {
  return requireTierSignature({
    audience: ctx.tier.id,
    jurisdictions: ctx.jurisdictions,
    allowedKinds: ['county'],
    maxSkewMs: ctx.env.requestMaxSkewMs,
    replayCache: new ReplayCache(ctx.env.requestMaxSkewMs * 2),
  });
}

/** The verified sender (the preHandler already checked its signature); 403 unless it is ours. */
export function countyOfThisState(ctx: TierContext, request: FastifyRequest): string {
  const sender = request.headers[TIER_HEADER];
  if (typeof sender !== 'string') throw new HttpError(401, 'bad_tier_signature');
  if (!ctx.tier.scope.includes(sender)) {
    throw new HttpError(
      403,
      'county_not_in_state',
      `county ${sender} is not in state ${ctx.tier.id}`,
    );
  }
  return sender;
}

export function requireSameCounty(sender: string, countyId: string): void {
  if (countyId !== sender) {
    throw new HttpError(400, 'county_mismatch', 'countyId must be the signing county');
  }
}
