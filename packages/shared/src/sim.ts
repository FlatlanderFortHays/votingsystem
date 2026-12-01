// The local simulator's API (DESIGN 17, 20): tools/simulator serves these on 127.0.0.1:SIM_PORT and
// the website's test-controls panel reads them through the Vite /sim proxy. Never on a public
// deployment. Browser-safe (zod only).
import { z } from 'zod';
import { EnrollmentCodeSchema } from './codes.js';
import {
  B64u32Schema,
  CountSchema,
  ElectionIdSchema,
  IsoTimestampSchema,
  TierIdSchema,
  UuidSchema,
} from './primitives.js';
import { ApplicationReasonSchema, ApplicationStatusSchema } from './registration.js';
import { MAX_OPTION_REFS, OptionRefSchema } from './template.js';

export const SIM_DEFAULT_PORT = 8700;
export const SIM_STATUS_FORMAT = 'vs-sim-status/v1';
export const SIM_MIN_VOTERS_PER_COUNTY = 20;
export const SIM_MAX_VOTERS_PER_COUNTY = 130;
export const SIM_POPULATION_PER_VOTER = 20_000;
export const SIM_DEFAULT_VOTERS_NO_POPULATION = 3; // counties without a population (the fixture)
// DMV regular identities 70..199 of each county belong to simulated voters; 0..69 are left for the
// website's "regular" sample identities, so a person trying the site never collides with one.
export const SIM_VOTER_IDENTITY_OFFSET = 70;

const clamp = (n: number, min: number, max: number): number => Math.min(max, Math.max(min, n));

/**
 * Simulated voters for one county. perCounty wins; otherwise
 * base = population === null ? 3 : clamp(round(population / 20000), 20, 130) and
 * target = clamp(round(base * (scale ?? 1)), 1, 130).
 */
export function simVoterTarget(
  population: number | null,
  request?: { scale?: number; perCounty?: number },
): number {
  if (request?.perCounty !== undefined) {
    return clamp(Math.round(request.perCounty), 1, SIM_MAX_VOTERS_PER_COUNTY);
  }
  const base =
    population === null
      ? SIM_DEFAULT_VOTERS_NO_POPULATION
      : clamp(
          Math.round(population / SIM_POPULATION_PER_VOTER),
          SIM_MIN_VOTERS_PER_COUNTY,
          SIM_MAX_VOTERS_PER_COUNTY,
        );
  return clamp(Math.round(base * (request?.scale ?? 1)), 1, SIM_MAX_VOTERS_PER_COUNTY);
}

export const SimJobKindSchema = z.enum(['setup', 'randomize', 'register', 'approve_pending']);
export const SimJobStateSchema = z.enum(['running', 'succeeded', 'failed']);
export const SimErrorSchema = z.strictObject({
  code: z.string().regex(/^[a-z0-9_]{1,64}$/),
  message: z.string().max(500),
});

// ---- requests ----

export const SimRandomizeRequestSchema = z.strictObject({});
export const SimRegisterRequestSchema = z
  .strictObject({
    scale: z.number().gt(0).max(10).optional(),
    perCounty: z.int().min(1).max(SIM_MAX_VOTERS_PER_COUNTY).optional(),
  })
  .refine((b) => b.scale === undefined || b.perCounty === undefined, {
    message: 'give scale or perCounty, not both',
  });
export const SimApprovePendingRequestSchema = z.strictObject({});

// ---- job results ----

export const SimSetupResultSchema = z.strictObject({
  kind: z.literal('setup'),
  admin: z.boolean(),
  registrars: CountSchema, // counties with a working registrar session
});
export const SimRandomizeResultSchema = z.strictObject({
  kind: z.literal('randomize'),
  electionId: ElectionIdSchema,
  includeOptional: z.array(OptionRefSchema).max(MAX_OPTION_REFS),
  manifestHash: B64u32Schema,
  followers: z.strictObject({ open: CountSchema, total: CountSchema }), // states + counties OPEN under it
});
export const SimRegisterCountySchema = z.strictObject({
  countyId: TierIdSchema,
  target: CountSchema,
  enrolled: CountSchema, // simulated voters of this county with a passkey (cumulative)
  waiting: CountSchema, // applied or approved but not registered within the timeout
  failed: CountSchema, // rejected, pending_review or a non-retryable error
});
export const SimRegisterResultSchema = z.strictObject({
  kind: z.literal('register'),
  counties: z.array(SimRegisterCountySchema).max(256),
});
export const SimApprovedApplicationSchema = z.strictObject({
  countyId: TierIdSchema,
  applicationId: UuidSchema,
  status: ApplicationStatusSchema, // as last seen by this job
  reason: ApplicationReasonSchema.nullable(),
});
export const SimApprovePendingResultSchema = z.strictObject({
  kind: z.literal('approve_pending'),
  approved: z.array(SimApprovedApplicationSchema).max(1000),
  codesIssued: CountSchema, // the codes themselves are in SimStatus.manualCodes
});
export const SimJobResultSchema = z.discriminatedUnion('kind', [
  SimSetupResultSchema,
  SimRandomizeResultSchema,
  SimRegisterResultSchema,
  SimApprovePendingResultSchema,
]);

// ---- job view and status ----

export const SimJobViewSchema = z
  .strictObject({
    jobId: UuidSchema,
    kind: SimJobKindSchema,
    state: SimJobStateSchema,
    startedAt: IsoTimestampSchema,
    finishedAt: IsoTimestampSchema.nullable(),
    step: z.string().max(200), // human text, never PII, codes or tokens
    done: CountSchema,
    total: CountSchema,
    error: SimErrorSchema.nullable(),
    result: SimJobResultSchema.nullable(),
  })
  .superRefine((j, ctx) => {
    const issue = (path: PropertyKey[], message: string): void => {
      ctx.addIssue({ code: 'custom', path, message });
    };
    switch (j.state) {
      case 'running':
        if (j.finishedAt !== null) issue(['finishedAt'], 'a running job has no finishedAt');
        if (j.error !== null) issue(['error'], 'a running job has no error');
        if (j.result !== null) issue(['result'], 'a running job has no result');
        break;
      case 'succeeded':
        if (j.finishedAt === null) issue(['finishedAt'], 'a finished job has a finishedAt');
        if (j.error !== null) issue(['error'], 'a succeeded job has no error');
        if (j.result === null) issue(['result'], 'a succeeded job has a result');
        else if (j.result.kind !== j.kind) issue(['result', 'kind'], 'result.kind must equal kind');
        break;
      case 'failed':
        if (j.finishedAt === null) issue(['finishedAt'], 'a finished job has a finishedAt');
        if (j.error === null) issue(['error'], 'a failed job has an error');
        if (j.result !== null) issue(['result'], 'a failed job has no result');
        break;
    }
    if (j.done > j.total) issue(['done'], 'done must not exceed total');
  });

// An enrollment code the simulator issued for an applicant it did NOT create (Patrick's own),
// shown on the panel until it expires. Held in memory only: never in sim-data, never logged.
export const SimManualCodeSchema = z.strictObject({
  countyId: TierIdSchema,
  applicationId: UuidSchema,
  code: EnrollmentCodeSchema,
  expiresAt: IsoTimestampSchema,
});

export const SimStatusSchema = z.strictObject({
  format: z.literal(SIM_STATUS_FORMAT),
  ready: z.boolean(), // setup done: admin and every county's registrar work
  setup: z.strictObject({
    admin: z.boolean(),
    registrars: z.array(z.strictObject({ countyId: TierIdSchema, ready: z.boolean() })).max(256),
  }),
  election: z
    .strictObject({
      electionId: ElectionIdSchema, // the newest election the simulator randomized
      includeOptional: z.array(OptionRefSchema).max(MAX_OPTION_REFS),
      createdAt: IsoTimestampSchema,
    })
    .nullable(),
  voters: z
    .array(
      z.strictObject({
        countyId: TierIdSchema,
        defaultTarget: CountSchema, // simVoterTarget(population) with no request options
        simulated: CountSchema, // voters in sim-data
        enrolled: CountSchema,
      }),
    )
    .max(256),
  job: SimJobViewSchema.nullable(), // the running job, else the last finished one since start
  manualCodes: z.array(SimManualCodeSchema).max(1000), // unexpired only
});

export type SimJobKind = z.infer<typeof SimJobKindSchema>;
export type SimJobState = z.infer<typeof SimJobStateSchema>;
export type SimError = z.infer<typeof SimErrorSchema>;
export type SimRandomizeRequest = z.infer<typeof SimRandomizeRequestSchema>;
export type SimRegisterRequest = z.infer<typeof SimRegisterRequestSchema>;
export type SimApprovePendingRequest = z.infer<typeof SimApprovePendingRequestSchema>;
export type SimSetupResult = z.infer<typeof SimSetupResultSchema>;
export type SimRandomizeResult = z.infer<typeof SimRandomizeResultSchema>;
export type SimRegisterCounty = z.infer<typeof SimRegisterCountySchema>;
export type SimRegisterResult = z.infer<typeof SimRegisterResultSchema>;
export type SimApprovedApplication = z.infer<typeof SimApprovedApplicationSchema>;
export type SimApprovePendingResult = z.infer<typeof SimApprovePendingResultSchema>;
export type SimJobResult = z.infer<typeof SimJobResultSchema>;
export type SimJobView = z.infer<typeof SimJobViewSchema>;
export type SimManualCode = z.infer<typeof SimManualCodeSchema>;
export type SimStatus = z.infer<typeof SimStatusSchema>;
