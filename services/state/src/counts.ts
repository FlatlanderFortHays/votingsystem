// The state's registered-voter count per county for GET /counts (DESIGN 11.4, 15): its registry
// rows in status 'registered' for the asked year (Phase 5a: registration is per year). This is the reference count the website's map colours by. A
// number per county id, never a row: no PII leaves this query.
import type { RegisteredVotersQuery } from '@vs/server-core/counts';

export const stateRegisteredVoters: RegisteredVotersQuery = async (q, countyIds, year) => {
  const { rows } = await q.query<{ county_id: string; n: number }>(
    `SELECT county_id, count(*)::int AS n
       FROM registrations
      WHERE status = 'registered' AND registration_year = $2 AND county_id = ANY($1::text[])
      GROUP BY county_id`,
    [[...countyIds], year],
  );
  return new Map(rows.map((r) => [r.county_id, r.n]));
};
