// "Start next year" (Phase 5a, DESIGN 5, 7): a demo-wide year moved forward by a FEDERAL-SIGNED
// record that every state and county pulls and verifies against the pinned federal key, like the
// election lifecycle records. A tier's current year is max(calendar year in America/Chicago, the
// newest record it verified and stored), and only while DEMO_YEAR_ENABLED is on there. Forward
// only, at most DEMO_YEAR_MAX_AHEAD years past the calendar year. Browser-safe (zod only).
import { z } from 'zod';
import { B64u64Schema, IsoTimestampSchema, TierIdSchema } from './primitives.js';
import { YearSchema } from './year.js';

export const DEMO_YEAR_RECORD_FORMAT = 'vs-demo-year/v1';
export const DEMO_YEAR_STATUS_FORMAT = 'vs-demo-year-status/v1';

// Signed by federal: Ed25519 over lpUtf8('vs/sig/demo-year/v1') || JCS(record).
export const DemoYearRecordSchema = z.strictObject({
  format: z.literal(DEMO_YEAR_RECORD_FORMAT),
  year: YearSchema, // the year the demo moves to
  at: IsoTimestampSchema, // federal's clock when it signed
});
export const SignedDemoYearRecordSchema = z.strictObject({
  record: DemoYearRecordSchema,
  signature: B64u64Schema,
});

export const MAX_DEMO_YEAR_RECORDS = 100;

// GET /demo-year at every tier: this tier's own view.
export const DemoYearStatusSchema = z
  .strictObject({
    format: z.literal(DEMO_YEAR_STATUS_FORMAT),
    tier: TierIdSchema,
    enabled: z.boolean(), // DEMO_YEAR_ENABLED at this tier
    calendarYear: YearSchema, // calendarYear(now) at this tier
    currentYear: YearSchema, // effectiveYear(now, enabled ? newest stored : null)
    records: z.array(SignedDemoYearRecordSchema).max(MAX_DEMO_YEAR_RECORDS), // stored, ascending year
  })
  .refine((s) => s.currentYear >= s.calendarYear, {
    path: ['currentYear'],
    message: 'currentYear >= calendarYear',
  });

// POST /demo-year (federal, election admin): move the demo to `year` (must be current + 1).
export const StartNextYearRequestSchema = z.strictObject({
  year: YearSchema,
  confirm: z.literal(true),
});

export type DemoYearRecord = z.infer<typeof DemoYearRecordSchema>;
export type SignedDemoYearRecord = z.infer<typeof SignedDemoYearRecordSchema>;
export type DemoYearStatus = z.infer<typeof DemoYearStatusSchema>;
export type StartNextYearRequest = z.infer<typeof StartNextYearRequestSchema>;
