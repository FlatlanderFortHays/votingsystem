// County sync loop (spec 1.1, 11.8): (a) re-submits applications stuck in 'approved' (the state was
// down after the registrar approved) and (b) pulls this county's registry events from its state by
// cursor. Status propagation is pull-based: nothing ever pushes to a county. The loop never issues
// enrollment codes; the registrar does that for applications that became registered here.
// Phase 5a: a re-submission carries the application's registration year. A 503 year_not_current
// (the state has not applied federal's year record yet) is a failed call, retried next pass; an
// approved application whose year passed comes back rejected / registration_year_passed.
import { withTransaction } from '@vs/server-core';
import { RegistryEventsResponseSchema, RegistryResponseSchema } from '@vs/shared';
import type { CountyRegistrationDeps } from './deps.js';
import { listApproved, readCursor, writeCursor } from './store.js';
import { applyStateOutcome } from './transitions.js';

export const RESUBMIT_BATCH = 20;
export const EVENT_PAGE_SIZE = 200;
export const EVENT_MAX_PAGES = 10;

export async function resubmitApproved(deps: CountyRegistrationDeps): Promise<void> {
  const { ctx, peers, stateId } = deps;
  const approved = await listApproved(ctx.pool, RESUBMIT_BATCH);
  for (const row of approved) {
    const result = await peers.call(stateId, {
      method: 'POST',
      path: '/registry',
      body: {
        countyId: ctx.tier.id,
        applicationId: row.id,
        identity: row.identity,
        registrationYear: row.registrationYear,
      },
      schema: RegistryResponseSchema,
    });
    if (!result.ok) {
      ctx.log('warn', 'registry re-submission failed; will retry', {
        applicationId: row.id,
        kind: result.kind,
        status: result.status,
        error: result.errorCode,
      });
      // The state is down: the rest would fail the same way (each after a timeout).
      if (result.kind === 'timeout' || result.kind === 'network') return;
      continue;
    }
    if (result.body.applicationId !== row.id) {
      ctx.log('error', 'state answered for a different application', { applicationId: row.id });
      continue;
    }
    const outcome = result.body;
    await withTransaction(ctx.pool, (client) =>
      applyStateOutcome(client, row.id, outcome, {
        now: ctx.now(),
        auth: deps.auth,
        log: ctx.log,
      }),
    );
  }
}

export async function pullRegistryEvents(deps: CountyRegistrationDeps): Promise<void> {
  const { ctx, peers, stateId } = deps;
  let cursor = await readCursor(ctx.pool, stateId);
  for (let page = 0; page < EVENT_MAX_PAGES; page += 1) {
    const result = await peers.call(stateId, {
      method: 'GET',
      path: `/registry/events?after=${cursor}&limit=${EVENT_PAGE_SIZE}`,
      schema: RegistryEventsResponseSchema,
    });
    if (!result.ok) {
      ctx.log('warn', 'registry event pull failed; will retry', {
        kind: result.kind,
        status: result.status,
        error: result.errorCode,
      });
      return;
    }
    if (result.body.stateId !== stateId || result.body.countyId !== ctx.tier.id) {
      ctx.log('error', 'registry events answer for another state or county ignored', {
        stateId: result.body.stateId,
        countyId: result.body.countyId,
      });
      return;
    }
    const events = result.body.events.filter((e) => e.id > cursor);
    const last = events[events.length - 1];
    if (last === undefined) return;
    await withTransaction(ctx.pool, async (client) => {
      const now = ctx.now();
      for (const event of events) {
        if (event.countyId !== ctx.tier.id) {
          ctx.log('warn', 'registry event for another county skipped', {
            eventId: event.id,
            countyId: event.countyId,
          });
          continue;
        }
        await applyStateOutcome(client, event.applicationId, event, {
          now,
          auth: deps.auth,
          log: ctx.log,
        });
      }
      await writeCursor(client, stateId, last.id, now);
    });
    cursor = last.id;
    if (result.body.events.length < EVENT_PAGE_SIZE) return;
  }
}

/** One pass of the county sync loop. */
export async function runCountySync(deps: CountyRegistrationDeps): Promise<void> {
  await resubmitApproved(deps);
  await pullRegistryEvents(deps);
}
