// Registration years and the demo year (Phase 5a, DESIGN 5, 7). Registration expires every
// January 1st at midnight US Central time (America/Chicago: every county in this project is
// Central). A tier's current year is the calendar year there, or a later year moved to by
// federal's signed "Start next year" record (demo-year.ts). Browser-safe (zod and Intl only).
import { z } from 'zod';
import type { ElectionManifest } from './manifest.js';

export const DEMO_TIME_ZONE = 'America/Chicago';
/** The year of every registration and election that existed before Phase 5a. */
export const LEGACY_REGISTRATION_YEAR = 2026;
/** A year record may move the demo at most this many years past the calendar year. */
export const DEMO_YEAR_MAX_AHEAD = 5;

export const YearSchema = z.int().min(2000).max(2100);
export type Year = z.infer<typeof YearSchema>;

let yearFormatter: Intl.DateTimeFormat | null = null;

/**
 * The calendar year of `at` in America/Chicago. Throws RangeError for an invalid Date.
 */
export function calendarYear(at: Date): number {
  if (!(at instanceof Date) || Number.isNaN(at.getTime())) {
    throw new RangeError('calendarYear needs a valid Date');
  }
  yearFormatter ??= new Intl.DateTimeFormat('en-US', {
    timeZone: DEMO_TIME_ZONE,
    year: 'numeric',
  });
  const part = yearFormatter.formatToParts(at).find((p) => p.type === 'year');
  const year = Number(part?.value);
  if (!Number.isInteger(year)) throw new RangeError('calendarYear could not read the year');
  return year;
}

/** max(calendarYear(at), recordYear ?? -Infinity). */
export function effectiveYear(at: Date, recordYear: number | null): number {
  const calendar = calendarYear(at);
  return recordYear === null ? calendar : Math.max(calendar, recordYear);
}

/** The UTC instant of midnight January 1st of `year` in America/Chicago (always CST, UTC-6). */
export function yearStartsAt(year: number): Date {
  return new Date(Date.UTC(year, 0, 1, 6));
}

/** The election's year: a version 2 manifest says it; a version 1 manifest is 2026's. */
export function manifestYear(manifest: ElectionManifest): number {
  return manifest.version === 2 ? manifest.year : LEGACY_REGISTRATION_YEAR;
}

/** The election form's default name. */
export function defaultElectionTitle(year: number): string {
  return `${year} Presidential Election`;
}
