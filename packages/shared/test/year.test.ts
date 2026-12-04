// Phase 5a: registration years. The year boundary is midnight January 1st in America/Chicago
// (06:00 UTC, since January is always CST); a tier's current year is the larger of that calendar
// year and the newest verified year record.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  calendarYear,
  defaultElectionTitle,
  DEMO_TIME_ZONE,
  DEMO_YEAR_MAX_AHEAD,
  effectiveYear,
  LEGACY_REGISTRATION_YEAR,
  manifestYear,
  YearSchema,
  yearStartsAt,
  type ElectionManifest,
} from '../src/index.js';

describe('constants', () => {
  test('fixed values', () => {
    assert.equal(DEMO_TIME_ZONE, 'America/Chicago');
    assert.equal(LEGACY_REGISTRATION_YEAR, 2026);
    assert.equal(DEMO_YEAR_MAX_AHEAD, 5);
  });
  test('YearSchema: an integer 2000..2100', () => {
    assert.equal(YearSchema.safeParse(2026).success, true);
    assert.equal(YearSchema.safeParse(2000).success, true);
    assert.equal(YearSchema.safeParse(2100).success, true);
    for (const bad of [1999, 2101, 2026.5, '2026', null]) {
      assert.equal(YearSchema.safeParse(bad).success, false, String(bad));
    }
  });
});

describe('calendarYear (America/Chicago)', () => {
  test('the last millisecond of 2026 in Chicago is still 2026', () => {
    assert.equal(calendarYear(new Date('2026-12-31T23:59:59.999-06:00')), 2026);
    assert.equal(calendarYear(new Date('2027-01-01T05:59:59.999Z')), 2026);
  });
  test('midnight January 1st in Chicago (06:00 UTC) is 2027', () => {
    assert.equal(calendarYear(new Date('2027-01-01T06:00:00.000Z')), 2027);
    assert.equal(calendarYear(new Date('2027-01-01T00:00:00.000-06:00')), 2027);
  });
  test('a summer (CDT) date', () => {
    assert.equal(calendarYear(new Date('2027-07-04T03:00:00.000Z')), 2027);
  });
  test('throws RangeError for an invalid Date', () => {
    assert.throws(() => calendarYear(new Date('nope')), RangeError);
  });
});

describe('effectiveYear and yearStartsAt', () => {
  const at = new Date('2026-12-03T12:00:00.000Z');
  test('max(calendar year, record year)', () => {
    assert.equal(effectiveYear(at, null), 2026);
    assert.equal(effectiveYear(at, 2025), 2026);
    assert.equal(effectiveYear(at, 2026), 2026);
    assert.equal(effectiveYear(at, 2028), 2028);
  });
  test('yearStartsAt is midnight January 1st in Chicago', () => {
    assert.equal(yearStartsAt(2027).toISOString(), '2027-01-01T06:00:00.000Z');
    assert.equal(calendarYear(yearStartsAt(2027)), 2027);
    assert.equal(calendarYear(new Date(yearStartsAt(2027).getTime() - 1)), 2026);
  });
});

describe('manifestYear and defaultElectionTitle', () => {
  test('version 1 is 2026; version 2 carries its year', () => {
    assert.equal(manifestYear({ version: 1 } as ElectionManifest), 2026);
    assert.equal(manifestYear({ version: 2, year: 2029 } as ElectionManifest), 2029);
  });
  test('the default name', () => {
    assert.equal(defaultElectionTitle(2027), '2027 Presidential Election');
  });
});
