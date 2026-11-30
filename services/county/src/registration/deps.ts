import { randomUUID } from 'node:crypto';
import { HttpError, type AuthService, type PeerClient, type TierContext } from '@vs/server-core';
import { UuidSchema } from '@vs/shared';

/** What every county registration module needs. */
export interface CountyRegistrationDeps {
  ctx: TierContext;
  auth: AuthService;
  peers: PeerClient;
  /** This county's state. */
  stateId: string;
}

export function makeDeps(
  ctx: TierContext,
  deps: { auth: AuthService; peers?: PeerClient },
): CountyRegistrationDeps {
  if (ctx.tier.kind !== 'county' || ctx.tier.stateId === null) {
    throw new Error(`${ctx.tier.id} is not a county tier`);
  }
  return { ctx, auth: deps.auth, peers: deps.peers ?? ctx.peers, stateId: ctx.tier.stateId };
}

/** A route's `:id`: anything that is not a UUID is simply not found. */
export function applicationIdParam(params: unknown): string {
  const id = (params as { id?: unknown } | null)?.id;
  const parsed = UuidSchema.safeParse(id);
  if (!parsed.success) throw new HttpError(404, 'not_found');
  return parsed.data.toLowerCase();
}

export function newApplicationId(): string {
  return randomUUID();
}
