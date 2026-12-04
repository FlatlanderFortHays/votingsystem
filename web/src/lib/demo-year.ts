// The demo year in the browser (Phase 5a, DESIGN 5, 7): federal's GET /demo-year lists the signed
// "Start next year" records it made; this browser checks every one against the federal key pinned
// in the site's build (forward only, at most five years past the calendar year) before it believes
// a year. The year is the larger of the calendar year in America/Chicago and the newest record
// that verified here, and only while federal says the feature is on. Federal's own unsigned
// `currentYear` claim is shown next to it, never in its place. Pure (no DOM, no Vite).
//
// The calendar year is the SERVER's (federal's `calendarYear`) whenever federal answered, not this
// device's clock: a phone a few minutes slow across January 1st would otherwise register for a
// year the county has closed (409 registration_year_passed) or one it has not reached (503), on
// every try. Trusting that unsigned claim is harmless: the county checks the year again itself.
import { calendarYear, type DemoYearStatus, type JurisdictionsConfig } from '@vs/shared';
import { evaluateDemoYearRecords } from '@vs/crypto/election';

export interface DemoYearView {
  /** The year this browser works with (registration year, the form's default name). */
  year: number;
  /** 'record': a federal-signed record verified in this browser moved it; else the calendar. */
  source: 'record' | 'calendar';
  calendar: number;
  /** Federal's own (unsigned) claim; null when federal did not answer. */
  claimed: number | null;
  /** DEMO_YEAR_ENABLED at federal as it says; null when federal did not answer. */
  enabled: boolean | null;
  /** Records that federal listed but this browser refused (forged, out of order, too far). */
  refused: number;
  /** Records that verified. */
  verified: number;
}

/** The view from federal's /demo-year answer, checked against the pinned federal key. */
export function demoYearView(
  cfg: JurisdictionsConfig,
  status: DemoYearStatus,
  now: Date,
): DemoYearView {
  const fromFederal = status.tier === cfg.federal.id;
  const calendar = fromFederal ? status.calendarYear : calendarYear(now);
  const key = cfg.federal.publicKey;
  if (key === null || !fromFederal) {
    // Nothing federal signs can be checked here (or another tier answered): calendar year only.
    return {
      year: calendar,
      source: 'calendar',
      calendar,
      claimed: status.currentYear,
      enabled: status.enabled,
      refused: status.records.length,
      verified: 0,
    };
  }
  const evaluation = evaluateDemoYearRecords(status.records, key, now);
  const newest = status.enabled ? evaluation.newestYear : null;
  const year = newest !== null && newest > calendar ? newest : calendar;
  return {
    year,
    source: newest !== null && newest > calendar ? 'record' : 'calendar',
    calendar,
    claimed: status.currentYear,
    enabled: status.enabled,
    refused: evaluation.refused.length,
    verified: evaluation.accepted.length,
  };
}

/** Federal did not answer: the calendar year, with nothing verified. */
export function calendarYearView(now: Date): DemoYearView {
  const calendar = calendarYear(now);
  return {
    year: calendar,
    source: 'calendar',
    calendar,
    claimed: null,
    enabled: null,
    refused: 0,
    verified: 0,
  };
}

/** One line under the year: where it comes from, and any disagreement with federal's claim. */
export function demoYearText(v: DemoYearView): string {
  const base =
    v.source === 'record'
      ? `Demo year ${v.year} (federal's signed record checked in this browser).`
      : `${v.year} (calendar year).`;
  const notes: string[] = [];
  if (v.claimed !== null && v.claimed !== v.year) {
    notes.push(
      `Federal says the demo is in ${v.claimed}, but only ${v.year} verifies in this browser.`,
    );
  }
  if (v.refused > 0) {
    notes.push(
      `${v.refused} year record${v.refused === 1 ? ' was' : 's were'} refused in this browser.`,
    );
  }
  if (v.claimed === null)
    notes.push("Federal's year could not be read, so this is the calendar year.");
  return [base, ...notes].join(' ');
}

/** Start next year is possible from this browser's point of view (federal's flag on). */
export function nextYearAvailable(v: DemoYearView | null): boolean {
  return v !== null && v.enabled === true;
}
