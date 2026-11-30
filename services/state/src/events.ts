// registry_events: every status a registration takes, in order. Counties pull theirs by cursor
// (spec 1.1, 11.5). Every write to registrations / registry_events happens while holding the
// transaction-scoped registry lock, so ids become visible in id order and a cursor can never skip
// an id that commits later.
import type { PoolClient, Queryable } from '@vs/server-core';
import type { RegistryEvent, ReviewReason } from '@vs/shared';

export const REGISTRY_LOCK_KEY = 7_316_802_022;

export type RegistrationStatus = 'pending_federal' | 'registered' | 'pending_review';

/** Must be the first statement of every transaction that writes the registry. */
export async function lockRegistry(client: PoolClient): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock($1)', [REGISTRY_LOCK_KEY]);
}

export async function appendRegistryEvent(
  client: PoolClient,
  event: {
    countyId: string;
    applicationId: string;
    statewideId: string;
    status: RegistrationStatus;
    reason: ReviewReason | null;
    at: Date;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO registry_events (county_id, application_id, statewide_id, status, review_reason, created_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [event.countyId, event.applicationId, event.statewideId, event.status, event.reason, event.at],
  );
}

interface EventRow {
  id: string;
  county_id: string;
  application_id: string;
  statewide_id: string;
  status: RegistrationStatus;
  review_reason: ReviewReason | null;
  created_at: Date;
}

function toEvent(row: EventRow): RegistryEvent {
  const base = {
    id: Number(row.id),
    countyId: row.county_id,
    applicationId: row.application_id,
    statewideId: row.statewide_id,
    at: row.created_at.toISOString(),
  };
  if (row.status === 'pending_review') {
    if (row.review_reason === null) throw new Error(`registry event ${row.id} has no reason`);
    return { ...base, status: 'pending_review', reason: row.review_reason };
  }
  return { ...base, status: row.status, reason: null };
}

export async function listRegistryEvents(
  q: Queryable,
  countyId: string,
  after: number,
  limit: number,
): Promise<RegistryEvent[]> {
  const { rows } = await q.query<EventRow>(
    `SELECT id, county_id, application_id, statewide_id, status, review_reason, created_at
     FROM registry_events WHERE county_id = $1 AND id > $2 ORDER BY id LIMIT $3`,
    [countyId, after, limit],
  );
  return rows.map(toEvent);
}
