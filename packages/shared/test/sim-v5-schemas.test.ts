// Phase 5a: the simulator's v5 API (GET /sim/status/v5, the create / next-year jobs, check-in and
// recovery check-in). v3 (GET /sim/status) and v4 (GET /sim/status/v4) are frozen for the deployed
// site: a literal 0e245c0 v4 document and its v3 projection still parse.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { z } from 'zod';
import {
  SIM_AUTO_APPROVE,
  SIM_CHECK_IN,
  SIM_CHECK_IN_FORMAT,
  SIM_PATHS,
  SIM_PUBLIC_LIMITS,
  SIM_RECOVERY_FORMAT,
  SIM_STATUS_FORMAT,
  SIM_STATUS_MAX_ELECTIONS,
  SIM_STATUS_V3_FORMAT,
  SIM_STATUS_V5_FORMAT,
  SimCheckInRequestSchema,
  SimCheckInResponseSchema,
  SimCreateResultSchema,
  SimJobKindSchema,
  SimJobKindV5Schema,
  SimJobResultV5Schema,
  SimJobViewSchema,
  SimJobViewV5Schema,
  SimLimitsSchema,
  SimLimitsV5Schema,
  SimNextYearRequestSchema,
  SimNextYearResultSchema,
  SimRecoveryCheckInRequestSchema,
  SimRecoveryResponseSchema,
  SimRegisterResultV5Schema,
  SimStatusSchema,
  SimStatusV3Schema,
  SimStatusV5Schema,
} from '../src/index.js';

const K = 'A'.repeat(43);
const UUID = '0b7c6f1e-3a2d-4c5b-8e9f-1a2b3c4d5e6f';
const T0 = '2027-01-02T00:00:00.000Z';
const T1 = '2027-01-02T00:05:00.000Z';
const E = 'sim-20270102-000000';

const ok = (schema: z.ZodType, value: unknown): void => {
  const r = schema.safeParse(value);
  assert.ok(r.success, r.success ? '' : JSON.stringify(r.error.issues));
};
const bad = (schema: z.ZodType, value: unknown): void => {
  assert.equal(schema.safeParse(value).success, false, JSON.stringify(value));
};

const rate = (max: number, windowS: number) => ({ max, windowS });
// The v4 limits exactly as the 0e245c0 simulator served them.
const limitsV4 = {
  statusPerClient: rate(1200, 600),
  jobsPerClient: rate(10, 600),
  randomizePerClient: rate(4, 3600),
  randomizeGlobal: rate(12, 3600),
  grantsPerClient: rate(5, 3600),
  grantsGlobal: rate(60, 3600),
  myCodePerClient: rate(30, 600),
  votePerClient: rate(4, 3600),
  voteGlobal: rate(12, 3600),
  closePerClient: rate(4, 3600),
  closeGlobal: rate(12, 3600),
  grantsTotal: 500,
  keptElections: 5,
};
const limitsV5 = {
  ...limitsV4,
  checkInPerClient: rate(30, 600),
  recoveryPerClient: rate(10, 600),
  nextYearPerClient: rate(2, 3600),
  nextYearGlobal: rate(4, 3600),
};
const autoApprove = {
  enabled: true,
  state: 'on',
  lastPass: null,
  totals: { passes: 0, approved: 0, codesIssued: 0 },
};
const access = { available: true, registrarGrants: 0, adminGrants: 0, remaining: 500 };
const teams = [
  { optionId: 'team-a', label: 'Red Team' },
  { optionId: 'team-b', label: 'Blue Team' },
  { optionId: 'team-c', label: 'Green Team' },
];
const createResult = {
  kind: 'create',
  electionId: E,
  title: '2027 Presidential Election',
  year: 2027,
  includeOptional: [{ contestId: 'president', optionId: 'team-c' }],
  teams,
  manifestHash: K,
  followers: { open: 18, total: 18 },
  closedPrevious: 1,
};
const nextYearResult = {
  kind: 'next_year',
  year: 2028,
  closedElections: 1,
  followers: { current: 18, total: 18 },
};
const registerResult = {
  kind: 'register',
  year: 2027,
  counties: [
    { countyId: 'pine', target: 3, enrolled: 3, registered: 3, renewed: 2, waiting: 0, failed: 0 },
  ],
};
const job = (over: Record<string, unknown>) => ({
  jobId: UUID,
  kind: 'create',
  state: 'running',
  startedAt: T0,
  finishedAt: null,
  step: 'Creating the election',
  done: 1,
  total: 12,
  error: null,
  result: null,
  electionId: null,
  ...over,
});
const statusV5 = {
  format: SIM_STATUS_V5_FORMAT,
  mode: 'local',
  ready: true,
  setup: { admin: true, registrars: [{ countyId: 'pine', ready: true }] },
  year: { calendar: 2027, current: 2027, enabled: true, checkedAt: T0 },
  elections: [
    {
      electionId: E,
      title: '2027 Presidential Election',
      year: 2027,
      createdAt: T0,
      teams,
      voting: { counties: [{ countyId: 'pine', target: 2, voted: 1 }] },
    },
  ],
  voters: [{ countyId: 'pine', defaultTarget: 3, simulated: 3, enrolled: 3, registered: 2 }],
  job: job({ electionId: E }),
  codesWaiting: 0,
  checkInsWaiting: 1,
  autoApprove,
  access,
  limits: null,
};
// A literal 0e245c0 v4 document (what the deployed site parses).
const statusV4 = {
  format: 'vs-sim-status/v4',
  mode: 'public',
  ready: true,
  setup: { admin: true, registrars: [{ countyId: 'pine', ready: true }] },
  election: {
    electionId: 'sim-20261201-000000',
    includeOptional: [{ contestId: 'president', optionId: 'team-c' }],
    createdAt: T0,
  },
  voters: [{ countyId: 'pine', defaultTarget: 3, simulated: 3, enrolled: 2 }],
  job: {
    jobId: UUID,
    kind: 'randomize',
    state: 'succeeded',
    startedAt: T0,
    finishedAt: T1,
    step: 'Done',
    done: 11,
    total: 11,
    error: null,
    result: {
      kind: 'randomize',
      electionId: 'sim-20261201-000000',
      includeOptional: [],
      manifestHash: K,
      followers: { open: 18, total: 18 },
    },
  },
  codesWaiting: 0,
  autoApprove,
  access,
  limits: limitsV4,
  voting: null,
};

describe('constants and requests', () => {
  test('formats, paths and limits', () => {
    assert.equal(SIM_STATUS_V5_FORMAT, 'vs-sim-status/v5');
    assert.equal(SIM_STATUS_FORMAT, 'vs-sim-status/v4'); // frozen
    assert.equal(SIM_CHECK_IN_FORMAT, 'vs-sim-check-in/v1');
    assert.equal(SIM_RECOVERY_FORMAT, 'vs-sim-recovery/v1');
    assert.equal(SIM_STATUS_MAX_ELECTIONS, 50);
    assert.equal(SIM_PATHS.statusV5, '/sim/status/v5');
    assert.equal(SIM_PATHS.elections, '/sim/elections');
    assert.equal(SIM_PATHS.checkIn, '/sim/check-in');
    assert.equal(SIM_PATHS.recoveryCheckIn, '/sim/recovery-check-in');
    assert.equal(SIM_PATHS.nextYear, '/sim/next-year');
    assert.equal(SIM_PATHS.status, '/sim/status');
    assert.equal(SIM_PATHS.statusV4, '/sim/status/v4');
    assert.equal(SIM_AUTO_APPROVE.uncheckedApproveAfterMs, 20_000);
    assert.deepEqual(SIM_CHECK_IN, { ttlMs: 1_800_000, max: 2_000 });
    assert.deepEqual(SIM_PUBLIC_LIMITS.nextYearPerClient, rate(2, 3600));
    assert.deepEqual(SIM_PUBLIC_LIMITS.nextYearGlobal, rate(4, 3600));
    // Phase 5b added the count and cheat limits to SIM_PUBLIC_LIMITS; v5 shows only its own keys.
    const { countPerClient, countGlobal, cheatPerClient, cheatGlobal, ...limitsInV5 } =
      SIM_PUBLIC_LIMITS;
    ok(SimLimitsV5Schema, {
      ...limitsInV5,
      grantsTotal: 500,
      keptElections: 5,
    });
    ok(SimLimitsV5Schema, limitsV5);
    bad(SimLimitsV5Schema, limitsV4); // the new keys are required
  });
  test('next-year, check-in and recovery check-in requests', () => {
    ok(SimNextYearRequestSchema, { year: 2028, confirm: true });
    bad(SimNextYearRequestSchema, { year: 2028 });
    bad(SimNextYearRequestSchema, { year: 2028, confirm: true, extra: 1 });
    const req = { countyId: 'pine', applicationId: UUID, statusToken: K };
    ok(SimCheckInRequestSchema, req);
    ok(SimRecoveryCheckInRequestSchema, req);
    bad(SimCheckInRequestSchema, { countyId: 'pine', applicationId: UUID });
    bad(SimRecoveryCheckInRequestSchema, { ...req, identity: {} });
  });
  test('check-in answer: only a submitted application is checked in', () => {
    const r = {
      format: SIM_CHECK_IN_FORMAT,
      countyId: 'pine',
      applicationId: UUID,
      status: 'submitted',
      checkedIn: true,
    };
    ok(SimCheckInResponseSchema, r);
    ok(SimCheckInResponseSchema, { ...r, status: 'registered', checkedIn: false });
    bad(SimCheckInResponseSchema, { ...r, status: 'approved' });
  });
  test('recovery answer: a code exactly unless revoked_held', () => {
    const r = {
      format: SIM_RECOVERY_FORMAT,
      countyId: 'pine',
      applicationId: UUID,
      outcome: 'recovered',
      enrollmentCode: { code: 'ABCD-EFGH-JKMN', expiresAt: T1 },
    };
    ok(SimRecoveryResponseSchema, r);
    ok(SimRecoveryResponseSchema, { ...r, outcome: 'code_issued' });
    ok(SimRecoveryResponseSchema, { ...r, outcome: 'revoked_held', enrollmentCode: null });
    bad(SimRecoveryResponseSchema, { ...r, enrollmentCode: null });
    bad(SimRecoveryResponseSchema, { ...r, outcome: 'revoked_held' });
    bad(SimRecoveryResponseSchema, { ...r, enrollmentCode: { code: 'nope', expiresAt: T1 } });
  });
});

describe('v5 jobs', () => {
  test('kinds and results', () => {
    assert.deepEqual(SimJobKindV5Schema.options, [
      'setup',
      'create',
      'register',
      'vote',
      'close',
      'next_year',
    ]);
    // The frozen v4 kinds are unchanged.
    assert.deepEqual(SimJobKindSchema.options, ['setup', 'randomize', 'register', 'vote', 'close']);
    for (const r of [createResult, nextYearResult, registerResult]) ok(SimJobResultV5Schema, r);
    ok(SimCreateResultSchema, { ...createResult, includeOptional: [], teams: teams.slice(0, 2) });
    bad(SimCreateResultSchema, { ...createResult, year: 1999 });
    bad(SimCreateResultSchema, { ...createResult, percents: [50, 50] }); // popularity stays hidden
    bad(SimRegisterResultV5Schema, { ...registerResult, year: undefined });
    bad(SimNextYearResultSchema, { ...nextYearResult, followers: { current: 1 } });
  });
  test('job view: the shared state rules, plus the election id', () => {
    ok(SimJobViewV5Schema, job({}));
    ok(SimJobViewV5Schema, job({ electionId: E }));
    ok(
      SimJobViewV5Schema,
      job({ state: 'succeeded', finishedAt: T1, done: 12, result: createResult, electionId: E }),
    );
    ok(
      SimJobViewV5Schema,
      job({
        kind: 'next_year',
        state: 'failed',
        finishedAt: T1,
        error: { code: 'demo_year_disabled', message: 'Start next year is off' },
      }),
    );
    bad(SimJobViewV5Schema, job({ state: 'succeeded', finishedAt: T1, result: nextYearResult }));
    bad(SimJobViewV5Schema, job({ finishedAt: T1 }));
    bad(SimJobViewV5Schema, job({ done: 13 }));
    const noElection: Record<string, unknown> = job({});
    delete noElection.electionId;
    bad(SimJobViewV5Schema, noElection);
    // A v5 view is not a v4 view (the deployed site never receives one).
    bad(SimJobViewSchema, job({}));
  });
});

describe('SimStatusV5Schema', () => {
  test('local, public and fresh', () => {
    ok(SimStatusV5Schema, statusV5);
    ok(SimStatusV5Schema, { ...statusV5, mode: 'public', limits: limitsV5 });
    ok(SimStatusV5Schema, {
      ...statusV5,
      ready: false,
      year: { calendar: 2026, current: 2026, enabled: false, checkedAt: null },
      elections: [],
      voters: [],
      job: null,
      checkInsWaiting: 0,
    });
  });
  test('refusals', () => {
    bad(SimStatusV5Schema, { ...statusV5, mode: 'public' }); // limits missing
    bad(SimStatusV5Schema, { ...statusV5, mode: 'public', limits: limitsV4 });
    bad(SimStatusV5Schema, { ...statusV5, format: SIM_STATUS_FORMAT });
    bad(SimStatusV5Schema, {
      ...statusV5,
      elections: Array(SIM_STATUS_MAX_ELECTIONS + 1).fill(statusV5.elections[0]),
    });
    bad(SimStatusV5Schema, {
      ...statusV5,
      elections: [{ ...statusV5.elections[0], popularity: { 'team-a': 50 } }],
    });
    bad(SimStatusV5Schema, {
      ...statusV5,
      voters: [{ ...statusV5.voters[0], codes: [] }],
    });
    const withoutCheckIns: Record<string, unknown> = { ...statusV5 };
    delete withoutCheckIns.checkInsWaiting;
    bad(SimStatusV5Schema, withoutCheckIns);
  });
});

describe('the frozen v3 and v4 documents (0e245c0)', () => {
  test('a v4 document parses with the v4 schema; its v3 projection with the v3 schema', () => {
    ok(SimStatusSchema, statusV4);
    ok(SimLimitsSchema, limitsV4);
    const v3: Record<string, unknown> = {
      ...statusV4,
      format: SIM_STATUS_V3_FORMAT,
      limits: Object.fromEntries(
        Object.entries(limitsV4).filter(
          ([k]) => !['votePerClient', 'voteGlobal', 'closePerClient', 'closeGlobal'].includes(k),
        ),
      ),
    };
    delete v3.voting;
    ok(SimStatusV3Schema, v3);
  });
  test('neither frozen schema accepts a v5 document', () => {
    bad(SimStatusSchema, statusV5);
    bad(SimStatusV3Schema, statusV5);
  });
});
