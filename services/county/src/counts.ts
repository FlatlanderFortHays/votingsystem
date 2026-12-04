// The county's registered-voter count for GET /counts (DESIGN 11.4, 15): its own applications in
// status 'registered' for the asked year (Phase 5a: registration is per year). A number per county
// id, never a row: no PII leaves this query.
import type { RegisteredVotersQuery } from '@vs/server-core/counts';

export const countyRegisteredVoters: RegisteredVotersQuery = async (q, countyIds, year) => {
  const { rows } = await q.query<{ county_id: string; n: number }>(
    `SELECT county_id, count(*)::int AS n
       FROM applications
      WHERE status = 'registered' AND registration_year = $2 AND county_id = ANY($1::text[])
      GROUP BY county_id`,
    [[...countyIds], year],
  );
  return new Map(rows.map((r) => [r.county_id, r.n]));
};
