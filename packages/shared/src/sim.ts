// The simulator's API (DESIGN 17, 20; hosting spec 4): tools/simulator serves these on
// 127.0.0.1:SIM_PORT. In 'local' mode (`npm run demo`) the website's test-controls panel reads them
// through the Vite /sim proxy; in 'public' mode (`npm run host`) through the front proxy at the
// API origin, cross-origin from the production site. Browser-safe (zod only).
import { z } from 'zod';
import { EnrollmentCodeSchema } from './codes.js';
import { CountyOutcomeSchema, MAX_COUNT_REFUSALS, WithheldReasonSchema } from './count.js';
import {
  B64u32Schema,
  ContestIdSchema,
  CountSchema,
  ElectionIdSchema,
  IsoTimestampSchema,
  OptionIdSchema,
  TierIdSchema,
  TrusteeIdSchema,
  UuidSchema,
} from './primitives.js';
import {
  ApplicationStatusSchema,
  RecoverAccountOutcomeSchema,
  StatusTokenSchema,
} from './registration.js';
import { MAX_OPTION_REFS, OptionRefSchema } from './template.js';
import { YearSchema } from './year.js';

export const SIM_DEFAULT_PORT = 8700;
// v2 (hosting phase): no enrollment codes in the status any more; mode, access and limits added.
// v3 (site restructure): the Approve pending job is gone (no 'approve_pending' job kind, no
// /sim/approve-pending route); the automatic simulated registrar's view `autoApprove` added.
// v4 (Phase 4b voting): the 'vote' and 'close' job kinds, their limits and the `voting` summary.
// Served at GET /sim/status/v4. GET /sim/status keeps serving v3 in the frozen 0bef3fd shape
// (SimStatusV3Schema below) for sites built before Phase 4b, whose strict schemas would refuse
// any new field or job kind.
// v4 (GET /sim/status/v4) is frozen at its 0e245c0 shape for the deployed site; v5 is
// GET /sim/status/v5 (Phase 5a: the demo year, the simulator's elections with their names and
// teams, per-election voting progress, registration per year).
export const SIM_STATUS_FORMAT = 'vs-sim-status/v4';
export const SIM_STATUS_V5_FORMAT = 'vs-sim-status/v5';
export const SIM_CHECK_IN_FORMAT = 'vs-sim-check-in/v1';
export const SIM_RECOVERY_FORMAT = 'vs-sim-recovery/v1';
/** At most this many of the simulator's elections in the v5 status (newest first). */
export const SIM_STATUS_MAX_ELECTIONS = 50;
export const SIM_STATUS_V3_FORMAT = 'vs-sim-status/v3';
export const SIM_GRANT_FORMAT = 'vs-sim-grant/v1';
export const SIM_MY_CODE_FORMAT = 'vs-sim-my-code/v1';

/** Every /sim route (the path the simulator serves and the website requests, after the origin). */
export const SIM_PATHS = {
  status: '/sim/status',
  randomize: '/sim/randomize',
  register: '/sim/register',
  myCode: '/sim/my-code',
  becomeRegistrar: '/sim/become-registrar',
  becomeAdmin: '/sim/become-admin',
  statusV4: '/sim/status/v4', // `status` stays the frozen v3 document
  vote: '/sim/vote',
  close: '/sim/close',
  // Phase 5a
  statusV5: '/sim/status/v5',
  elections: '/sim/elections', // POST: create with the form's values
  checkIn: '/sim/check-in',
  recoveryCheckIn: '/sim/recovery-check-in',
  nextYear: '/sim/next-year',
  // Phase 5b
  statusV6: '/sim/status/v6',
  count: '/sim/count', // POST: the Count job (start, shares, results, certify)
  cheat: '/sim/cheat', // POST: Simulate cheating
} as const;

/**
 * Simulate voting (DESIGN 20): `concurrency` voter flows in flight; each election and county draws
 * its turnout once, uniformly in turnoutMinPct..turnoutMaxPct; a new voting key is polled every
 * keyReadyPollMs until its state and federal stored it, at most keyReadyTimeoutMs.
 */
export const SIM_VOTE = {
  concurrency: 8,
  turnoutMinPct: 55,
  turnoutMaxPct: 85,
  keyReadyPollMs: 1_000,
  keyReadyTimeoutMs: 30_000,
} as const satisfies Record<string, number>;

/**
 * The automatic simulated registrar (site restructure spec B). In both demo modes the simulator,
 * acting as each county's registrar with the sessions setup made, approves every submitted
 * application it did not create (never one with a simulated voter's identity), in passes:
 * - one pass at a time; the next starts `activeIntervalMs` after a pass that approved or issued
 *   something, stopped at a per-pass cap, or left a code request open, else `idleIntervalMs` after
 *   it. A POST /sim/my-code that finds a registered application without a held code (a "code
 *   request") starts the next pass early, but never sooner than `nudgeMinGapMs` after the
 *   previous one ended;
 * - at most `maxApprovalsPerPass` approvals and `maxCodesPerPass` enrollment codes per pass (all
 *   counties together), at most `countyConcurrency` counties at once, every tier call at most
 *   `callTimeoutMs` and tried once;
 * - a county that fails (unreachable, 5xx, 429, the state unavailable, a session refused) is
 *   skipped for countyBackoffBaseMs * 2^(n-1), at most countyBackoffMaxMs (or a longer
 *   retry-after), after its n-th failure in a row;
 * - enrollment codes only (a) from an approval that registered the applicant at once, and (b) for a
 *   code request, which is remembered for `wantedCodeTtlMs` (at most `maxWantedCodes` at once).
 * Never runs setup and never enrolls anything; it only uses registrar sessions already signed in.
 */
export const SIM_AUTO_APPROVE = {
  activeIntervalMs: 2_000,
  idleIntervalMs: 5_000,
  nudgeMinGapMs: 500,
  maxApprovalsPerPass: 20,
  maxCodesPerPass: 20,
  countyConcurrency: 4,
  callTimeoutMs: 10_000,
  countyBackoffBaseMs: 2_000,
  countyBackoffMaxMs: 60_000,
  wantedCodeTtlMs: 300_000,
  maxWantedCodes: 2_000,
  // Phase 5a: a person's own application is approved at once after its DMV check-in
  // (POST /sim/check-in), else only once it is this old: the fallback for sites that never check in.
  uncheckedApproveAfterMs: 20_000,
} as const satisfies Record<string, number>;

/** Check-ins held in memory (Phase 5a): each expires after ttlMs; at most max (oldest dropped). */
export const SIM_CHECK_IN = { ttlMs: 1_800_000, max: 2_000 } as const satisfies Record<
  string,
  number
>;

/**
 * 'local': `npm run demo`, loopback-only gate for the dev origin, no CORS, no rate limits.
 * 'public': `npm run host`, the production origin through the front proxy, CORS for that origin,
 * per-client limits keyed by the cf-connecting-ip the proxy sets (hosting spec 4).
 */
export const SimModeSchema = z.enum(['local', 'public']);

/** A fixed-window limit as the status shows it: at most `max` per `windowS` seconds. */
export const SimRateSchema = z.strictObject({
  max: z.int().min(1),
  windowS: z.int().min(1),
});

/** The public mode's limits (hosting spec 4.5). The local mode enforces only SIM_GRANTS_TOTAL. */
export const SIM_PUBLIC_LIMITS = {
  statusPerClient: { max: 1200, windowS: 600 }, // GET /sim/status
  jobsPerClient: { max: 10, windowS: 600 }, // job starts of any kind
  randomizePerClient: { max: 4, windowS: 3600 },
  randomizeGlobal: { max: 12, windowS: 3600 }, // all clients together
  grantsPerClient: { max: 5, windowS: 3600 }, // become-registrar + become-admin together
  grantsGlobal: { max: 60, windowS: 3600 },
  myCodePerClient: { max: 30, windowS: 600 },
  votePerClient: { max: 4, windowS: 3600 }, // Simulate voting
  voteGlobal: { max: 12, windowS: 3600 },
  closePerClient: { max: 4, windowS: 3600 }, // Close voting
  closeGlobal: { max: 12, windowS: 3600 },
  // Phase 5a. randomizePerClient / randomizeGlobal count POST /sim/randomize and POST /sim/elections
  // together.
  checkInPerClient: { max: 30, windowS: 600 },
  recoveryPerClient: { max: 10, windowS: 600 },
  nextYearPerClient: { max: 2, windowS: 3600 }, // Start next year disrupts every visitor
  nextYearGlobal: { max: 4, windowS: 3600 },
  // Phase 5b
  countPerClient: { max: 4, windowS: 3600 }, // Count
  countGlobal: { max: 12, windowS: 3600 },
  cheatPerClient: { max: 4, windowS: 3600 }, // Simulate cheating
  cheatGlobal: { max: 12, windowS: 3600 },
} as const satisfies Record<string, { max: number; windowS: number }>;
/** Registrar and admin grants a data folder ever hands out (both modes; persisted in sim-data). */
export const SIM_GRANTS_TOTAL = 500;
/** Public mode: trustee folders and popularity files kept for the newest N simulator elections. */
export const SIM_PUBLIC_KEPT_ELECTIONS = 5;

export const SimLimitsSchema = z.strictObject({
  statusPerClient: SimRateSchema,
  jobsPerClient: SimRateSchema,
  randomizePerClient: SimRateSchema,
  randomizeGlobal: SimRateSchema,
  grantsPerClient: SimRateSchema,
  grantsGlobal: SimRateSchema,
  myCodePerClient: SimRateSchema,
  votePerClient: SimRateSchema,
  voteGlobal: SimRateSchema,
  closePerClient: SimRateSchema,
  closeGlobal: SimRateSchema,
  grantsTotal: CountSchema,
  keptElections: CountSchema,
});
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

// 'approve_pending' was removed in the site restructure: the automatic simulated registrar
// (SIM_AUTO_APPROVE) replaced the Approve pending registrations job. 'vote' and 'close': Phase 4b.
export const SimJobKindSchema = z.enum(['setup', 'randomize', 'register', 'vote', 'close']);
export const SimJobStateSchema = z.enum(['running', 'succeeded', 'failed']);
export const SimErrorSchema = z.strictObject({
  code: z.string().regex(/^[a-z0-9_]{1,64}$/),
  message: z.string().max(500),
});

// ---- requests ----

export const SimRandomizeRequestSchema = z.strictObject({});
// Phase 5a: an election id picks the election (one of the simulator's); {} still means the newest
// OPEN simulator election (the deployed site sends {}).
export const SimVoteRequestSchema = z.strictObject({ electionId: ElectionIdSchema.optional() });
export const SimCloseRequestSchema = z.strictObject({ electionId: ElectionIdSchema.optional() });
export const SimNextYearRequestSchema = z.strictObject({
  year: YearSchema,
  confirm: z.literal(true),
});
export const SimRegisterRequestSchema = z
  .strictObject({
    scale: z.number().gt(0).max(10).optional(),
    perCounty: z.int().min(1).max(SIM_MAX_VOTERS_PER_COUNTY).optional(),
  })
  .refine((b) => b.scale === undefined || b.perCounty === undefined, {
    message: 'give scale or perCounty, not both',
  });
/** POST /sim/become-registrar: a new registrar of this county with a one-time bootstrap code. */
export const SimBecomeRegistrarRequestSchema = z.strictObject({ countyId: TierIdSchema });
/** POST /sim/become-admin: a new federal election admin with a one-time bootstrap code. */
export const SimBecomeAdminRequestSchema = z.strictObject({});
/**
 * POST /sim/my-code: the applicant's own browser asks for the enrollment code the simulator holds
 * for its application. The status token proves it is the applicant's: the simulator checks it
 * with the county's GET /applications/:id/status before it releases anything (hosting spec 4.3).
 */
export const SimMyCodeRequestSchema = z.strictObject({
  countyId: TierIdSchema,
  applicationId: UuidSchema,
  statusToken: StatusTokenSchema,
  // New, optional: the page can show a 16-character code (a registration with a passphrase). The
  // old site never sends it, so it is never given one.
  acceptLongCodes: z.literal(true).optional(),
  // New, optional (review PP-1): the code this page saw fail (used up, cancelled after 5 wrong
  // passphrases, or expired). A held code equal to it is dropped and a new one requested, even when
  // the county's registrar queue no longer shows the application. Never logged or stored.
  failedCode: EnrollmentCodeSchema.optional(),
});
/** POST /sim/check-in: the wizard's "DMV check-in (simulated)" step, proved by the status token. */
export const SimCheckInRequestSchema = z.strictObject({
  countyId: TierIdSchema,
  applicationId: UuidSchema,
  statusToken: StatusTokenSchema,
});
/** POST /sim/recovery-check-in ("Lost your passkey?"): a fresh application re-proves the details. */
export const SimRecoveryCheckInRequestSchema = z.strictObject({
  countyId: TierIdSchema,
  applicationId: UuidSchema,
  statusToken: StatusTokenSchema,
  acceptLongCodes: z.literal(true).optional(), // forwarded to recover-account only when sent
});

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
export const SimVoteCountySchema = z.strictObject({
  countyId: TierIdSchema,
  enrolled: CountSchema, // simulated voters of this county with a passkey
  turnoutPct: z.number().min(0).max(100), // drawn once per election and county
  target: CountSchema, // round(enrolled * turnoutPct / 100)
  voted: CountSchema, // confirmed at all three tiers (cumulative)
  failed: CountSchema,
});
export const SimVoteResultSchema = z.strictObject({
  kind: z.literal('vote'),
  electionId: ElectionIdSchema,
  counties: z.array(SimVoteCountySchema).max(256),
  castThisRun: CountSchema,
  skipped: CountSchema, // had already voted
});
export const SimCloseResultSchema = z.strictObject({
  kind: z.literal('close'),
  electionId: ElectionIdSchema,
  followers: z.strictObject({ closed: CountSchema, total: CountSchema }), // states + counties CLOSED
});
export const SimJobResultSchema = z.discriminatedUnion('kind', [
  SimSetupResultSchema,
  SimRandomizeResultSchema,
  SimRegisterResultSchema,
  SimVoteResultSchema,
  SimCloseResultSchema,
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

// An enrollment code the simulator issued for an applicant it did NOT create (a person's own, from
// the website's Register to vote flow). Held in memory only until it expires (or until the county
// no longer reports it as that application's active code): never in sim-data, never logged, never
// in the status. Released only through POST /sim/my-code to the holder of that application's status
// token.
export const SimManualCodeSchema = z.strictObject({
  countyId: TierIdSchema,
  applicationId: UuidSchema,
  code: EnrollmentCodeSchema,
  expiresAt: IsoTimestampSchema,
});

/** What the status shows about visitors' registrar and admin grants (counts only, never a code). */
export const SimAccessSummarySchema = z.strictObject({
  available: z.boolean(), // false: the simulator has no grant callback (become-* answer 503)
  registrarGrants: CountSchema, // ever handed out by this data folder
  adminGrants: CountSchema,
  remaining: CountSchema, // SIM_GRANTS_TOTAL minus both
});

/**
 * The automatic simulated registrar's state:
 * 'off': this simulator runs without it (SimulatorOptions.autoApprove not set; tests);
 * 'waiting_for_setup': on, but no county registrar session is signed in yet, so passes do nothing;
 * 'on': passes run (counties without a session are counted in `countiesSkipped`).
 */
export const SimAutoApproveStateSchema = z.enum(['off', 'waiting_for_setup', 'on']);

/** One finished pass of the automatic simulated registrar (counts only: no ids, codes or PII). */
export const SimAutoApprovePassSchema = z.strictObject({
  finishedAt: IsoTimestampSchema,
  countiesChecked: CountSchema, // registrar queues read successfully in this pass
  countiesSkipped: CountSchema, // no registrar session, backing off, or failed in this pass
  approved: CountSchema, // approvals the county accepted in this pass (whatever the state decided)
  codesIssued: CountSchema, // enrollment codes issued in this pass (each only via POST /sim/my-code)
  // The first county failure of this pass, else null. The message names tiers, HTTP statuses and
  // error codes only (like a job's error).
  problem: SimErrorSchema.nullable(),
});

export const SimAutoApproveSchema = z
  .strictObject({
    enabled: z.boolean(),
    state: SimAutoApproveStateSchema,
    lastPass: SimAutoApprovePassSchema.nullable(), // null: no pass has finished since start
    totals: z.strictObject({
      passes: CountSchema, // finished passes since the simulator started
      approved: CountSchema,
      codesIssued: CountSchema,
    }),
  })
  .refine((a) => a.enabled === (a.state !== 'off'), {
    path: ['state'],
    message: "state is 'off' exactly when the automatic registrar is not enabled",
  });

/** Simulate voting's progress for the newest simulator election (counts only). */
export const SimVotingSummarySchema = z.strictObject({
  electionId: ElectionIdSchema,
  counties: z
    .array(z.strictObject({ countyId: TierIdSchema, target: CountSchema, voted: CountSchema }))
    .max(256),
});

export const SimStatusSchema = z
  .strictObject({
    format: z.literal(SIM_STATUS_FORMAT),
    mode: SimModeSchema,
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
    // Unexpired enrollment codes held for applicants the simulator did not create. Only the count:
    // each code goes to its applicant's own browser through POST /sim/my-code.
    codesWaiting: CountSchema,
    autoApprove: SimAutoApproveSchema, // the automatic simulated registrar (SIM_AUTO_APPROVE)
    access: SimAccessSummarySchema,
    limits: SimLimitsSchema.nullable(), // public mode: the limits in force; local mode: null
    voting: SimVotingSummarySchema.nullable(), // null: no votes file for the newest election
  })
  .refine((st) => (st.mode === 'public') === (st.limits !== null), {
    path: ['limits'],
    message: 'limits are shown exactly in public mode',
  });

// ---- the frozen v3 status (GET /sim/status), exactly the 0bef3fd shapes ----
// Sites built before Phase 4b parse GET /sim/status with these strict schemas. Never change them:
// the simulator projects its v4 status onto them (a vote or close job shows as `job: null`).

export const SimJobKindV3Schema = z.enum(['setup', 'randomize', 'register']);
export const SimJobResultV3Schema = z.discriminatedUnion('kind', [
  SimSetupResultSchema,
  SimRandomizeResultSchema,
  SimRegisterResultSchema,
]);
export const SimJobViewV3Schema = z
  .strictObject({
    jobId: UuidSchema,
    kind: SimJobKindV3Schema,
    state: SimJobStateSchema,
    startedAt: IsoTimestampSchema,
    finishedAt: IsoTimestampSchema.nullable(),
    step: z.string().max(200), // human text, never PII, codes or tokens
    done: CountSchema,
    total: CountSchema,
    error: SimErrorSchema.nullable(),
    result: SimJobResultV3Schema.nullable(),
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
export const SimLimitsV3Schema = z.strictObject({
  statusPerClient: SimRateSchema,
  jobsPerClient: SimRateSchema,
  randomizePerClient: SimRateSchema,
  randomizeGlobal: SimRateSchema,
  grantsPerClient: SimRateSchema,
  grantsGlobal: SimRateSchema,
  myCodePerClient: SimRateSchema,
  grantsTotal: CountSchema,
  keptElections: CountSchema,
});
export const SimStatusV3Schema = z
  .strictObject({
    format: z.literal(SIM_STATUS_V3_FORMAT),
    mode: SimModeSchema,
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
    job: SimJobViewV3Schema.nullable(), // the running job, else the last finished one since start
    // Unexpired enrollment codes held for applicants the simulator did not create. Only the count:
    // each code goes to its applicant's own browser through POST /sim/my-code.
    codesWaiting: CountSchema,
    autoApprove: SimAutoApproveSchema, // the automatic simulated registrar (SIM_AUTO_APPROVE)
    access: SimAccessSummarySchema,
    limits: SimLimitsV3Schema.nullable(), // public mode: the limits in force; local mode: null
  })
  .refine((st) => (st.mode === 'public') === (st.limits !== null), {
    path: ['limits'],
    message: 'limits are shown exactly in public mode',
  });

// ---- Phase 5a: check-in and recovery answers ----

/** 200 answer of POST /sim/check-in. checkedIn: the county said `submitted` and it is recorded. */
export const SimCheckInResponseSchema = z
  .strictObject({
    format: z.literal(SIM_CHECK_IN_FORMAT),
    countyId: TierIdSchema,
    applicationId: UuidSchema,
    status: ApplicationStatusSchema, // what the county answered just now
    checkedIn: z.boolean(),
  })
  .refine((r) => !r.checkedIn || r.status === 'submitted', {
    path: ['checkedIn'],
    message: 'only a submitted application is checked in',
  });

/**
 * 200 answer of POST /sim/recovery-check-in. The code goes only into this answer, to the holder of
 * the application's status token: never held, stored, logged or shown in the status.
 */
export const SimRecoveryResponseSchema = z
  .strictObject({
    format: z.literal(SIM_RECOVERY_FORMAT),
    countyId: TierIdSchema,
    applicationId: UuidSchema,
    outcome: RecoverAccountOutcomeSchema,
    enrollmentCode: z
      .strictObject({ code: EnrollmentCodeSchema, expiresAt: IsoTimestampSchema })
      .nullable(),
  })
  .refine((r) => (r.enrollmentCode === null) === (r.outcome === 'revoked_held'), {
    path: ['enrollmentCode'],
    message: "a code is released exactly when the outcome is not 'revoked_held'",
  });

// ---- Phase 5a: status v5 (GET /sim/status/v5) ----

/** A team as the simulator shows it (from the verified manifest; untrusted text, render as text). */
export const SimTeamSchema = z.strictObject({
  optionId: OptionIdSchema,
  label: z.string().min(1).max(120),
});
export const SimJobKindV5Schema = z.enum([
  'setup',
  'create',
  'register',
  'vote',
  'close',
  'next_year',
]);
export const SimCreateResultSchema = z.strictObject({
  kind: z.literal('create'),
  electionId: ElectionIdSchema,
  title: z.string().min(1).max(120),
  year: YearSchema,
  includeOptional: z.array(OptionRefSchema).max(MAX_OPTION_REFS),
  teams: z.array(SimTeamSchema).min(1).max(32), // headline contest, manifest order
  manifestHash: B64u32Schema,
  followers: z.strictObject({ open: CountSchema, total: CountSchema }),
  closedPrevious: CountSchema, // earlier simulator elections closed by this job
});
export const SimRegisterCountyV5Schema = z.strictObject({
  countyId: TierIdSchema,
  target: CountSchema,
  enrolled: CountSchema, // simulated voters with a login passkey (cumulative)
  registered: CountSchema, // ... with a 'registered' registration for the result's `year`
  renewed: CountSchema, // renewals that reached 'registered' in this run
  waiting: CountSchema,
  failed: CountSchema,
});
export const SimRegisterResultV5Schema = z.strictObject({
  kind: z.literal('register'),
  year: YearSchema,
  counties: z.array(SimRegisterCountyV5Schema).max(256),
});
export const SimNextYearResultSchema = z.strictObject({
  kind: z.literal('next_year'),
  year: YearSchema, // the year the demo moved to
  closedElections: CountSchema,
  followers: z.strictObject({ current: CountSchema, total: CountSchema }), // states + counties at `year`
});
export const SimJobResultV5Schema = z.discriminatedUnion('kind', [
  SimSetupResultSchema,
  SimCreateResultSchema,
  SimRegisterResultV5Schema,
  SimVoteResultSchema,
  SimCloseResultSchema,
  SimNextYearResultSchema,
]);
export const SimJobViewV5Schema = z
  .strictObject({
    jobId: UuidSchema,
    kind: SimJobKindV5Schema,
    state: SimJobStateSchema,
    startedAt: IsoTimestampSchema,
    finishedAt: IsoTimestampSchema.nullable(),
    step: z.string().max(200), // human text, never PII, codes, tokens, names or team names
    done: CountSchema,
    total: CountSchema,
    error: SimErrorSchema.nullable(),
    result: SimJobResultV5Schema.nullable(),
    // The election this job acts on, once known (create: after federal's create answered).
    electionId: ElectionIdSchema.nullable(),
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
export const SimYearViewSchema = z.strictObject({
  calendar: YearSchema,
  current: YearSchema,
  enabled: z.boolean(), // federal's DEMO_YEAR_ENABLED as federal last reported it
  checkedAt: IsoTimestampSchema.nullable(), // when the simulator last read and verified federal's /demo-year
});
export const SimElectionViewSchema = z.strictObject({
  electionId: ElectionIdSchema,
  title: z.string().min(1).max(120),
  year: YearSchema,
  createdAt: IsoTimestampSchema,
  teams: z.array(SimTeamSchema).min(1).max(32),
  voting: z
    .strictObject({
      counties: z
        .array(z.strictObject({ countyId: TierIdSchema, target: CountSchema, voted: CountSchema }))
        .max(256),
    })
    .nullable(), // null: no votes file cached for this election
});
export const SimLimitsV5Schema = z.strictObject({
  ...SimLimitsSchema.shape,
  checkInPerClient: SimRateSchema,
  recoveryPerClient: SimRateSchema,
  nextYearPerClient: SimRateSchema,
  nextYearGlobal: SimRateSchema,
});
export const SimStatusV5Schema = z
  .strictObject({
    format: z.literal(SIM_STATUS_V5_FORMAT),
    mode: SimModeSchema,
    ready: z.boolean(), // setup done: admin and every county's registrar work
    setup: z.strictObject({
      admin: z.boolean(),
      registrars: z.array(z.strictObject({ countyId: TierIdSchema, ready: z.boolean() })).max(256),
    }),
    year: SimYearViewSchema,
    elections: z.array(SimElectionViewSchema).max(SIM_STATUS_MAX_ELECTIONS), // newest first
    voters: z
      .array(
        z.strictObject({
          countyId: TierIdSchema,
          defaultTarget: CountSchema, // simVoterTarget(population) with no request options
          simulated: CountSchema, // voters in sim-data
          enrolled: CountSchema, // with a login passkey
          registered: CountSchema, // with a 'registered' registration for year.current
        }),
      )
      .max(256),
    job: SimJobViewV5Schema.nullable(), // the running job, else the last finished one since start
    codesWaiting: CountSchema,
    checkInsWaiting: CountSchema, // unexpired check-ins held (counts only)
    autoApprove: SimAutoApproveSchema,
    access: SimAccessSummarySchema,
    limits: SimLimitsV5Schema.nullable(), // public mode: the limits in force; local mode: null
  })
  .refine((st) => (st.mode === 'public') === (st.limits !== null), {
    path: ['limits'],
    message: 'limits are shown exactly in public mode',
  });

// ---- Phase 5b: status v6 (GET /sim/status/v6), the count and cheat jobs ----
// v5 (GET /sim/status/v5) is frozen at its bd3c087 shape for the deployed site: the simulator
// projects v6 onto it (a count or cheat job shows as `job: null`, the new limits are left out).

export const SIM_STATUS_V6_FORMAT = 'vs-sim-status/v6';
/** Simulate cheating's bounds (both modes): N per cheat, cheats per election. */
export const SIM_CHEAT = { maxBallots: 50, perElection: 10 } as const;

export const SimCheatMethodSchema = z.enum(['stuff', 'toss', 'edit']);
export const SimCountRequestSchema = z.strictObject({
  electionId: ElectionIdSchema,
  lyingTrustee: TrusteeIdSchema.nullable().default(null),
});
export const SimCheatRequestSchema = z
  .strictObject({
    electionId: ElectionIdSchema,
    method: SimCheatMethodSchema,
    countyId: TierIdSchema, // whose ballots; edit writes into that county's STATE database
    optionId: OptionIdSchema.nullable().default(null), // the team (headline contest); null for toss
    count: z.int().min(1).max(SIM_CHEAT.maxBallots),
  })
  .refine((b) => (b.method === 'toss') === (b.optionId === null), {
    path: ['optionId'],
    message: 'stuff and edit name a team; toss names none',
  });
export const SimShareRefusalSchema = z.strictObject({
  trusteeId: TrusteeIdSchema,
  countyId: TierIdSchema,
  contestId: ContestIdSchema,
  optionId: OptionIdSchema,
  at: IsoTimestampSchema,
});
export const SimCountResultSchema = z.strictObject({
  kind: z.literal('count'),
  electionId: ElectionIdSchema,
  basisHash: B64u32Schema,
  counties: z
    .array(
      z.strictObject({
        countyId: TierIdSchema,
        outcome: CountyOutcomeSchema,
        oddTier: TierIdSchema.nullable(),
        reason: WithheldReasonSchema.nullable(),
      }),
    )
    .max(256),
  refusals: z.array(SimShareRefusalSchema).max(MAX_COUNT_REFUSALS),
  results: z.strictObject({ published: CountSchema, total: CountSchema }), // tiers fully verified
  certified: z.boolean(),
  comparison: z.strictObject({
    counted: CountSchema,
    simulated: CountSchema,
    untallied: CountSchema,
    people: z.int(),
  }),
});
export const SimCheatResultSchema = z.strictObject({
  kind: z.literal('cheat'),
  electionId: ElectionIdSchema,
  method: SimCheatMethodSchema,
  tierId: TierIdSchema, // the database written
  countyId: TierIdSchema,
  optionId: OptionIdSchema.nullable(),
  requested: z.int().min(1).max(SIM_CHEAT.maxBallots),
  affected: CountSchema, // ballots actually written, deleted or rewritten
});
export const SimJobKindV6Schema = z.enum([
  'setup',
  'create',
  'register',
  'vote',
  'close',
  'next_year',
  'count',
  'cheat',
]);
export const SimJobResultV6Schema = z.discriminatedUnion('kind', [
  SimSetupResultSchema,
  SimCreateResultSchema,
  SimRegisterResultV5Schema,
  SimVoteResultSchema,
  SimCloseResultSchema,
  SimNextYearResultSchema,
  SimCountResultSchema,
  SimCheatResultSchema,
]);
/** Exactly SimJobViewV5Schema's fields and rules, with the v6 kinds and results. */
export const SimJobViewV6Schema = z
  .strictObject({
    jobId: UuidSchema,
    kind: SimJobKindV6Schema,
    state: SimJobStateSchema,
    startedAt: IsoTimestampSchema,
    finishedAt: IsoTimestampSchema.nullable(),
    step: z.string().max(200), // human text, never PII, codes, tokens, names or team names
    done: CountSchema,
    total: CountSchema,
    error: SimErrorSchema.nullable(),
    result: SimJobResultV6Schema.nullable(),
    electionId: ElectionIdSchema.nullable(),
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
export const SimCheatViewSchema = z.strictObject({
  method: SimCheatMethodSchema,
  tierId: TierIdSchema,
  countyId: TierIdSchema,
  optionId: OptionIdSchema.nullable(),
  requested: z.int().min(1).max(SIM_CHEAT.maxBallots),
  affected: CountSchema,
  at: IsoTimestampSchema,
});
export const SimCountSummarySchema = z.strictObject({
  finishedAt: IsoTimestampSchema,
  basisHash: B64u32Schema,
  certified: z.boolean(),
  refusals: z.array(SimShareRefusalSchema).max(MAX_COUNT_REFUSALS),
  // the simulator's ground truth, per county, headline contest only (from the votes files): how
  // many simulated voters' choices it recorded and how many ballots it cast without recording the
  // choice. Never the per-team split: next to the county's decrypted result it would reveal how the
  // people on the site voted (review F2).
  simulated: z
    .array(
      z.strictObject({
        countyId: TierIdSchema,
        simulated: CountSchema,
        untallied: CountSchema,
      }),
    )
    .max(256),
});
export const SimElectionViewV6Schema = z.strictObject({
  ...SimElectionViewSchema.shape,
  cheats: z.array(SimCheatViewSchema).max(SIM_CHEAT.perElection), // oldest first
  count: SimCountSummarySchema.nullable(), // set by a Count job of the simulator
});
export const SimLimitsV6Schema = z.strictObject({
  ...SimLimitsV5Schema.shape,
  countPerClient: SimRateSchema,
  countGlobal: SimRateSchema,
  cheatPerClient: SimRateSchema,
  cheatGlobal: SimRateSchema,
  cheatsPerElection: CountSchema, // SIM_CHEAT.perElection
  cheatMaxBallots: CountSchema, // SIM_CHEAT.maxBallots
});
export const SimStatusV6Schema = z
  .strictObject({
    format: z.literal(SIM_STATUS_V6_FORMAT),
    mode: SimModeSchema,
    ready: z.boolean(), // setup done: admin and every county's registrar work
    setup: SimStatusV5Schema.shape.setup,
    year: SimYearViewSchema,
    elections: z.array(SimElectionViewV6Schema).max(SIM_STATUS_MAX_ELECTIONS), // newest first
    voters: SimStatusV5Schema.shape.voters,
    job: SimJobViewV6Schema.nullable(), // the running job, else the last finished one since start
    codesWaiting: CountSchema,
    checkInsWaiting: CountSchema,
    autoApprove: SimAutoApproveSchema,
    access: SimAccessSummarySchema,
    cheat: z.strictObject({ available: z.boolean() }), // a cheat callback is configured
    limits: SimLimitsV6Schema.nullable(), // public mode: the limits in force; local mode: null
  })
  .refine((st) => (st.mode === 'public') === (st.limits !== null), {
    path: ['limits'],
    message: 'limits are shown exactly in public mode',
  });

/** 201 answer of become-registrar / become-admin: shown once to the requester, never stored. */
export const SimAccessGrantSchema = z.strictObject({
  format: z.literal(SIM_GRANT_FORMAT),
  role: z.enum(['registrar', 'admin']),
  tierId: TierIdSchema, // the county, or the federal tier id for an admin
  principalId: UuidSchema, // the new account: every later action of it is recorded under it
  code: EnrollmentCodeSchema, // one-time bootstrap code, XXXX-XXXX-XXXX
  expiresAt: IsoTimestampSchema,
});

/** 200 answer of POST /sim/my-code. */
export const SimMyCodeResponseSchema = z
  .strictObject({
    format: z.literal(SIM_MY_CODE_FORMAT),
    countyId: TierIdSchema,
    applicationId: UuidSchema,
    status: ApplicationStatusSchema, // what the county answered just now
    // null: no unexpired code is held for this application (or it is not registered)
    enrollmentCode: z
      .strictObject({ code: EnrollmentCodeSchema, expiresAt: IsoTimestampSchema })
      .nullable(),
  })
  .refine((r) => r.enrollmentCode === null || r.status === 'registered', {
    path: ['enrollmentCode'],
    message: 'a code is released only for a registered application',
  });

export type SimJobKind = z.infer<typeof SimJobKindSchema>;
export type SimJobState = z.infer<typeof SimJobStateSchema>;
export type SimError = z.infer<typeof SimErrorSchema>;
export type SimRandomizeRequest = z.infer<typeof SimRandomizeRequestSchema>;
export type SimVoteRequest = z.infer<typeof SimVoteRequestSchema>;
export type SimCloseRequest = z.infer<typeof SimCloseRequestSchema>;
export type SimRegisterRequest = z.infer<typeof SimRegisterRequestSchema>;
export type SimBecomeRegistrarRequest = z.infer<typeof SimBecomeRegistrarRequestSchema>;
export type SimBecomeAdminRequest = z.infer<typeof SimBecomeAdminRequestSchema>;
export type SimMyCodeRequest = z.infer<typeof SimMyCodeRequestSchema>;
export type SimMode = z.infer<typeof SimModeSchema>;
export type SimRate = z.infer<typeof SimRateSchema>;
export type SimLimits = z.infer<typeof SimLimitsSchema>;
export type SimAccessSummary = z.infer<typeof SimAccessSummarySchema>;
export type SimAccessGrant = z.infer<typeof SimAccessGrantSchema>;
export type SimMyCodeResponse = z.infer<typeof SimMyCodeResponseSchema>;
export type SimSetupResult = z.infer<typeof SimSetupResultSchema>;
export type SimRandomizeResult = z.infer<typeof SimRandomizeResultSchema>;
export type SimRegisterCounty = z.infer<typeof SimRegisterCountySchema>;
export type SimRegisterResult = z.infer<typeof SimRegisterResultSchema>;
export type SimVoteCounty = z.infer<typeof SimVoteCountySchema>;
export type SimVoteResult = z.infer<typeof SimVoteResultSchema>;
export type SimCloseResult = z.infer<typeof SimCloseResultSchema>;
export type SimVotingSummary = z.infer<typeof SimVotingSummarySchema>;
export type SimJobResult = z.infer<typeof SimJobResultSchema>;
export type SimJobView = z.infer<typeof SimJobViewSchema>;
export type SimManualCode = z.infer<typeof SimManualCodeSchema>;
export type SimAutoApproveState = z.infer<typeof SimAutoApproveStateSchema>;
export type SimAutoApprovePass = z.infer<typeof SimAutoApprovePassSchema>;
export type SimAutoApprove = z.infer<typeof SimAutoApproveSchema>;
export type SimStatus = z.infer<typeof SimStatusSchema>;
export type SimJobKindV3 = z.infer<typeof SimJobKindV3Schema>;
export type SimJobResultV3 = z.infer<typeof SimJobResultV3Schema>;
export type SimJobViewV3 = z.infer<typeof SimJobViewV3Schema>;
export type SimLimitsV3 = z.infer<typeof SimLimitsV3Schema>;
export type SimStatusV3 = z.infer<typeof SimStatusV3Schema>;
export type SimNextYearRequest = z.infer<typeof SimNextYearRequestSchema>;
export type SimCheckInRequest = z.infer<typeof SimCheckInRequestSchema>;
export type SimRecoveryCheckInRequest = z.infer<typeof SimRecoveryCheckInRequestSchema>;
export type SimCheckInResponse = z.infer<typeof SimCheckInResponseSchema>;
export type SimRecoveryResponse = z.infer<typeof SimRecoveryResponseSchema>;
export type SimTeam = z.infer<typeof SimTeamSchema>;
export type SimJobKindV5 = z.infer<typeof SimJobKindV5Schema>;
export type SimCreateResult = z.infer<typeof SimCreateResultSchema>;
export type SimRegisterCountyV5 = z.infer<typeof SimRegisterCountyV5Schema>;
export type SimRegisterResultV5 = z.infer<typeof SimRegisterResultV5Schema>;
export type SimNextYearResult = z.infer<typeof SimNextYearResultSchema>;
export type SimJobResultV5 = z.infer<typeof SimJobResultV5Schema>;
export type SimJobViewV5 = z.infer<typeof SimJobViewV5Schema>;
export type SimYearView = z.infer<typeof SimYearViewSchema>;
export type SimElectionView = z.infer<typeof SimElectionViewSchema>;
export type SimLimitsV5 = z.infer<typeof SimLimitsV5Schema>;
export type SimStatusV5 = z.infer<typeof SimStatusV5Schema>;
export type SimCheatMethod = z.infer<typeof SimCheatMethodSchema>;
export type SimCountRequest = z.infer<typeof SimCountRequestSchema>;
export type SimCountRequestInput = z.input<typeof SimCountRequestSchema>;
export type SimCheatRequest = z.infer<typeof SimCheatRequestSchema>;
export type SimCheatRequestInput = z.input<typeof SimCheatRequestSchema>;
export type SimShareRefusal = z.infer<typeof SimShareRefusalSchema>;
export type SimCountResult = z.infer<typeof SimCountResultSchema>;
export type SimCheatResult = z.infer<typeof SimCheatResultSchema>;
export type SimJobKindV6 = z.infer<typeof SimJobKindV6Schema>;
export type SimJobResultV6 = z.infer<typeof SimJobResultV6Schema>;
export type SimJobViewV6 = z.infer<typeof SimJobViewV6Schema>;
export type SimCheatView = z.infer<typeof SimCheatViewSchema>;
export type SimCountSummary = z.infer<typeof SimCountSummarySchema>;
export type SimElectionViewV6 = z.infer<typeof SimElectionViewV6Schema>;
export type SimLimitsV6 = z.infer<typeof SimLimitsV6Schema>;
export type SimStatusV6 = z.infer<typeof SimStatusV6Schema>;
