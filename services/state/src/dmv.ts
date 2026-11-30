// Simulated DMV check (spec 1.3, 11.5). A match is a DMV record with this licence number, in the
// asking county, whose every field equals the application's after normalisation. The answer is only
// match / no_match: nothing about the record ever leaves the state.
import type { Queryable } from '@vs/server-core';
import { identitiesMatch, type IdentityInput } from '@vs/shared';

export interface DmvRecord {
  countyId: string;
  identity: IdentityInput;
}

interface DmvRow {
  licence_number: string;
  county_id: string;
  given_name: string;
  family_name: string;
  date_of_birth: string;
  address_line1: string;
  city: string;
  postal_code: string;
  ssn4: string;
}

export async function findDmvRecord(
  q: Queryable,
  licenceNumber: string,
): Promise<DmvRecord | null> {
  // date_of_birth::text: pg would otherwise build a local-time Date and could shift the day.
  const { rows } = await q.query<DmvRow>(
    `SELECT licence_number, county_id, given_name, family_name, date_of_birth::text AS date_of_birth,
       address_line1, city, postal_code, ssn4
     FROM dmv_records WHERE licence_number = $1`,
    [licenceNumber],
  );
  const row = rows[0];
  if (row === undefined) return null;
  return {
    countyId: row.county_id,
    identity: {
      givenName: row.given_name,
      familyName: row.family_name,
      dateOfBirth: row.date_of_birth,
      addressLine1: row.address_line1,
      city: row.city,
      postalCode: row.postal_code,
      licenceNumber: row.licence_number,
      ssn4: row.ssn4,
    },
  };
}

export type DmvResult = 'match' | 'no_match' | 'unavailable';

/** Whether the DMV holds any record for this county (none: the seed never ran). */
async function countyHasDmvRecords(q: Queryable, countyId: string): Promise<boolean> {
  const { rows } = await q.query('SELECT 1 FROM dmv_records WHERE county_id = $1 LIMIT 1', [
    countyId,
  ]);
  return rows.length > 0;
}

/**
 * The DMV answer for one identity. 'unavailable' when the county has no DMV records at all (an
 * unseeded or emptied DMV): that is a fault of the state, not a verdict, so callers answer 503 and
 * the county keeps the application (a no_match would reject it for good).
 */
export async function dmvCheck(
  q: Queryable,
  countyId: string,
  identity: IdentityInput,
): Promise<DmvResult> {
  const record = await findDmvRecord(q, identity.licenceNumber);
  if (record !== null && record.countyId === countyId) {
    return identitiesMatch(record.identity, identity) ? 'match' : 'no_match';
  }
  return (await countyHasDmvRecords(q, countyId)) ? 'no_match' : 'unavailable';
}
