// State sync loop (spec 1.1, 11.5): (a) re-sends registrations stuck in pending_federal (federal
// was down) and (b) pulls federal's duplicate flags for this state by cursor, moving each flagged
// registration to pending_review / cross_state_match with an event the counties will pull.
import { withTransaction, type PoolClient, type TierContext } from '@vs/server-core';
import { FingerprintFlagsResponseSchema, type FingerprintFlag } from '@vs/shared';
import { appendRegistryEvent, lockRegistry } from './events.js';
import { checkWithFederal, listPendingFederal, type RegistryDeps } from './registry.js';

export const RESUBMIT_BATCH = 50;
export const FLAG_PAGE_SIZE = 200;
export const FLAG_MAX_PAGES = 10;

async function readCursor(ctx: TierContext, peerId: string): Promise<number> {
  const { rows } = await ctx.pool.query<{ cursor: string }>(
    'SELECT cursor FROM sync_cursors WHERE peer_tier_id = $1',
    [peerId],
  );
  return rows[0] === undefined ? 0 : Number(rows[0].cursor);
}

async function writeCursor(
  client: PoolClient,
  peerId: string,
  cursor: number,
  at: Date,
): Promise<void> {
  await client.query(
    `INSERT INTO sync_cursors (peer_tier_id, cursor, updated_at) VALUES ($1, $2, $3)
     ON CONFLICT (peer_tier_id) DO UPDATE
       SET cursor = GREATEST(sync_cursors.cursor, EXCLUDED.cursor), updated_at = EXCLUDED.updated_at`,
    [peerId, cursor, at],
  );
}

/** Applies one page of flags in one transaction; returns how many registrations changed. */
async function applyFlags(ctx: TierContext, flags: readonly FingerprintFlag[]): Promise<number> {
  const last = flags[flags.length - 1];
  if (last === undefined) return 0;
  const federalId = ctx.jurisdictions.federal.id;
  return withTransaction(ctx.pool, async (client) => {
    await lockRegistry(client);
    const now = ctx.now();
    let changed = 0;
    for (const flag of flags) {
      const { rows } = await client.query<{ county_id: string; application_id: string }>(
        `UPDATE registrations SET status = 'pending_review', review_reason = 'cross_state_match',
           updated_at = $2
         WHERE statewide_id = $1 AND status IN ('pending_federal', 'registered')
         RETURNING county_id, application_id`,
        [flag.statewideId, now],
      );
      const row = rows[0];
      if (row === undefined) continue; // unknown id, or already pending_review
      await appendRegistryEvent(client, {
        countyId: row.county_id,
        applicationId: row.application_id,
        statewideId: flag.statewideId,
        status: 'pending_review',
        reason: 'cross_state_match',
        at: now,
      });
      changed += 1;
    }
    await writeCursor(client, federalId, last.id, now);
    return changed;
  });
}

async function resubmitPending(deps: RegistryDeps): Promise<void> {
  const pending = await listPendingFederal(deps.ctx.pool, RESUBMIT_BATCH);
  for (const reg of pending) {
    const { reachable } = await checkWithFederal(deps, reg);
    // Federal is still unreachable: the rest would fail the same way (and each waits a timeout).
    if (!reachable) break;
  }
}

async function pullFlags(ctx: TierContext, deps: RegistryDeps): Promise<void> {
  const federalId = ctx.jurisdictions.federal.id;
  let cursor = await readCursor(ctx, federalId);
  for (let page = 0; page < FLAG_MAX_PAGES; page += 1) {
    const result = await deps.peers.call(federalId, {
      method: 'GET',
      path: `/fingerprints/flags?after=${cursor}&limit=${FLAG_PAGE_SIZE}`,
      schema: FingerprintFlagsResponseSchema,
    });
    if (!result.ok) {
      ctx.log('warn', 'federal flag pull failed; will retry', {
        kind: result.kind,
        status: result.status,
        error: result.errorCode,
      });
      return;
    }
    if (result.body.stateId !== ctx.tier.id) {
      ctx.log('error', 'federal returned flags for another state', {
        stateId: result.body.stateId,
      });
      return;
    }
    const flags = result.body.flags.filter((f) => f.id > cursor);
    const last = flags[flags.length - 1];
    if (last === undefined) return;
    const changed = await applyFlags(ctx, flags);
    if (changed > 0) {
      ctx.log('info', 'cross-state duplicate flags applied', { flags: flags.length, changed });
    }
    cursor = last.id;
    if (result.body.flags.length < FLAG_PAGE_SIZE) return;
  }
}

/** One pass of the state sync loop. */
export async function runFederalSync(deps: RegistryDeps): Promise<void> {
  await resubmitPending(deps);
  await pullFlags(deps.ctx, deps);
}
