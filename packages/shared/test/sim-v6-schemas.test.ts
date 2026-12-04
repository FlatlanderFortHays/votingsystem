// Phase 5b: the simulator's v6 API (GET /sim/status/v6, the count and cheat jobs, their requests,
// results and limits). v5 (GET /sim/status/v5) is frozen for the deployed bd3c087 site: three
// literal bd3c087 documents still parse, and v6-only things are refused by the v5 schemas.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { z } from 'zod';
import {
  MAX_COUNT_REFUSALS,
  SIM_CHEAT,
  SIM_PATHS,
  SIM_PUBLIC_LIMITS,
  SIM_STATUS_MAX_ELECTIONS,
  SIM_STATUS_V6_FORMAT,
  SimCheatMethodSchema,
  SimCheatRequestSchema,
  SimCheatResultSchema,
  SimCheatViewSchema,
  SimCountRequestSchema,
  SimCountResultSchema,
  SimCountSummarySchema,
  SimElectionViewSchema,
  SimElectionViewV6Schema,
  SimJobKindV5Schema,
  SimJobKindV6Schema,
  SimJobResultV6Schema,
  SimJobViewV5Schema,
  SimJobViewV6Schema,
  SimLimitsV5Schema,
  SimLimitsV6Schema,
  SimShareRefusalSchema,
  SimStatusV5Schema,
  SimStatusV6Schema,
} from '../src/index.js';
import {
  FIXTURE_HASH as K,
  LIMITS_V5_BD3C087,
  STATUS_V5_LOCAL_IDLE,
  STATUS_V5_PUBLIC_CREATE_RUNNING,
  STATUS_V5_PUBLIC_NEXT_YEAR_DONE,
} from './fixtures/sim-v5-bd3c087.js';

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

const limitsV6 = {
  ...LIMITS_V5_BD3C087,
  countPerClient: rate(4, 3600),
  countGlobal: rate(12, 3600),
  cheatPerClient: rate(4, 3600),
  cheatGlobal: rate(12, 3600),
  cheatsPerElection: 10,
  cheatMaxBallots: 50,
};
const refusal = {
  trusteeId: 'aurora',
  countyId: 'pine',
  contestId: 'president',
  optionId: 'team-a',
  at: T1,
};
const countResult = {
  kind: 'count',
  electionId: E,
  basisHash: K,
  counties: [
    { countyId: 'pine', outcome: 'agreed', oddTier: null, reason: null },
    { countyId: 'cedar', outcome: 'two_of_three', oddTier: 'cedar', reason: null },
    { countyId: 'harbor', outcome: 'withheld', oddTier: null, reason: 'no_majority' },
  ],
  refusals: [refusal],
  results: { published: 19, total: 19 },
  certified: true,
  comparison: { counted: 12, simulated: 10, untallied: 1, people: 1 },
};
const cheatResult = {
  kind: 'cheat',
  electionId: E,
  method: 'stuff',
  tierId: 'pine',
  countyId: 'pine',
  optionId: 'team-a',
  requested: 12,
  affected: 12,
};
const jobV6 = (over: Record<string, unknown>) => ({
  jobId: UUID,
  kind: 'count',
  state: 'running',
  startedAt: T0,
  finishedAt: null,
  step: 'Waiting for every tier to publish its results',
  done: 3,
  total: 6,
  error: null,
  result: null,
  electionId: E,
  ...over,
});
const cheatView = {
  method: 'edit',
  tierId: 'aurora',
  countyId: 'pine',
  optionId: 'team-b',
  requested: 5,
  affected: 4,
  at: T0,
};
const countSummary = {
  finishedAt: T1,
  basisHash: K,
  certified: true,
  refusals: [],
  simulated: [{ countyId: 'pine', simulated: 5, untallied: 0 }],
};
const electionV6 = {
  ...STATUS_V5_PUBLIC_CREATE_RUNNING.elections[0],
  cheats: [cheatView],
  count: countSummary,
};
const statusV6 = {
  ...STATUS_V5_PUBLIC_CREATE_RUNNING,
  format: SIM_STATUS_V6_FORMAT,
  elections: [electionV6],
  job: jobV6({}),
  cheat: { available: true },
  limits: limitsV6,
};

describe('v5 is frozen at bd3c087', () => {
  test('the three bd3c087 documents still parse with SimStatusV5Schema', () => {
    ok(SimStatusV5Schema, STATUS_V5_LOCAL_IDLE);
    ok(SimStatusV5Schema, STATUS_V5_PUBLIC_CREATE_RUNNING);
    ok(SimStatusV5Schema, STATUS_V5_PUBLIC_NEXT_YEAR_DONE);
    ok(SimLimitsV5Schema, LIMITS_V5_BD3C087);
  });

  test('v6-only things are refused by the v5 schemas', () => {
    bad(SimJobKindV5Schema, 'count');
    bad(SimJobKindV5Schema, 'cheat');
    bad(SimJobViewV5Schema, jobV6({}));
    bad(SimLimitsV5Schema, limitsV6);
    bad(SimElectionViewSchema, electionV6);
    bad(SimStatusV5Schema, { ...STATUS_V5_PUBLIC_CREATE_RUNNING, cheat: { available: true } });
    bad(SimStatusV5Schema, { ...STATUS_V5_PUBLIC_CREATE_RUNNING, format: SIM_STATUS_V6_FORMAT });
  });
});

describe('constants', () => {
  test('format, paths, limits and cheat bounds', () => {
    assert.equal(SIM_STATUS_V6_FORMAT, 'vs-sim-status/v6');
    assert.equal(SIM_PATHS.statusV6, '/sim/status/v6');
    assert.equal(SIM_PATHS.count, '/sim/count');
    assert.equal(SIM_PATHS.cheat, '/sim/cheat');
    assert.equal(SIM_PATHS.statusV5, '/sim/status/v5'); // unchanged
    assert.deepEqual(SIM_PUBLIC_LIMITS.countPerClient, rate(4, 3600));
    assert.deepEqual(SIM_PUBLIC_LIMITS.countGlobal, rate(12, 3600));
    assert.deepEqual(SIM_PUBLIC_LIMITS.cheatPerClient, rate(4, 3600));
    assert.deepEqual(SIM_PUBLIC_LIMITS.cheatGlobal, rate(12, 3600));
    assert.deepEqual(SIM_CHEAT, { maxBallots: 50, perElection: 10 });
    ok(SimLimitsV6Schema, {
      ...SIM_PUBLIC_LIMITS,
      grantsTotal: 500,
      keptElections: 5,
      cheatsPerElection: SIM_CHEAT.perElection,
      cheatMaxBallots: SIM_CHEAT.maxBallots,
    });
    ok(SimLimitsV6Schema, limitsV6);
    bad(SimLimitsV6Schema, LIMITS_V5_BD3C087); // the new keys are required
    bad(SimLimitsV6Schema, { ...limitsV6, extra: rate(1, 1) });
  });
});

describe('requests', () => {
  test('count: an election and an optional lying trustee', () => {
    assert.deepEqual(SimCountRequestSchema.parse({ electionId: E }), {
      electionId: E,
      lyingTrustee: null,
    });
    ok(SimCountRequestSchema, { electionId: E, lyingTrustee: 'aurora' });
    ok(SimCountRequestSchema, { electionId: E, lyingTrustee: null });
    bad(SimCountRequestSchema, {});
    bad(SimCountRequestSchema, { electionId: E, lyingTrustee: 'Aurora' });
    bad(SimCountRequestSchema, { electionId: E, extra: 1 });
  });

  test('cheat: stuff and edit name a team, toss names none; N is 1..50', () => {
    assert.deepEqual(SimCheatMethodSchema.options, ['stuff', 'toss', 'edit']);
    const stuff = {
      electionId: E,
      method: 'stuff',
      countyId: 'pine',
      optionId: 'team-a',
      count: 5,
    };
    ok(SimCheatRequestSchema, stuff);
    ok(SimCheatRequestSchema, { ...stuff, method: 'edit' });
    assert.deepEqual(
      SimCheatRequestSchema.parse({ electionId: E, method: 'toss', countyId: 'pine', count: 3 }),
      { electionId: E, method: 'toss', countyId: 'pine', optionId: null, count: 3 },
    );
    bad(SimCheatRequestSchema, { ...stuff, method: 'toss' }); // toss with a team
    bad(SimCheatRequestSchema, { ...stuff, optionId: null }); // stuff without a team
    bad(SimCheatRequestSchema, { ...stuff, method: 'edit', optionId: null }); // edit without a team
    const { optionId, ...stuffNoTeam } = stuff;
    assert.equal(optionId, 'team-a');
    bad(SimCheatRequestSchema, stuffNoTeam); // the default null is "no team"
    bad(SimCheatRequestSchema, { ...stuff, count: 0 });
    bad(SimCheatRequestSchema, { ...stuff, count: 51 });
    bad(SimCheatRequestSchema, { ...stuff, count: 1.5 });
    ok(SimCheatRequestSchema, { ...stuff, count: 1 });
    ok(SimCheatRequestSchema, { ...stuff, count: 50 });
    bad(SimCheatRequestSchema, { ...stuff, method: 'delete' });
    bad(SimCheatRequestSchema, { ...stuff, extra: 1 });
  });
});

describe('job results and views', () => {
  test('count and cheat results', () => {
    ok(SimCountResultSchema, countResult);
    ok(SimCountResultSchema, {
      ...countResult,
      comparison: { ...countResult.comparison, people: -2 }, // people may be negative
    });
    bad(SimCountResultSchema, {
      ...countResult,
      comparison: { ...countResult.comparison, counted: -1 },
    });
    bad(SimCountResultSchema, {
      ...countResult,
      refusals: Array.from({ length: MAX_COUNT_REFUSALS + 1 }, () => refusal),
    });
    bad(SimCountResultSchema, {
      ...countResult,
      counties: [{ countyId: 'pine', outcome: 'counted', oddTier: null, reason: null }],
    });
    ok(SimShareRefusalSchema, refusal);
    bad(SimShareRefusalSchema, { ...refusal, reason: 'invalid_share' });
    ok(SimCheatResultSchema, cheatResult);
    ok(SimCheatResultSchema, { ...cheatResult, method: 'toss', optionId: null, affected: 0 });
    bad(SimCheatResultSchema, { ...cheatResult, requested: 51 });
    bad(SimCheatResultSchema, { ...cheatResult, requested: 0 });
  });

  test('v6 job kinds and results', () => {
    assert.deepEqual(SimJobKindV6Schema.options, [
      'setup',
      'create',
      'register',
      'vote',
      'close',
      'next_year',
      'count',
      'cheat',
    ]);
    ok(SimJobResultV6Schema, countResult);
    ok(SimJobResultV6Schema, cheatResult);
    ok(SimJobResultV6Schema, STATUS_V5_PUBLIC_NEXT_YEAR_DONE.job.result);
    bad(SimJobResultV6Schema, { ...cheatResult, kind: 'randomize' });
  });

  test('SimJobViewV6Schema keeps the v5 rules', () => {
    ok(SimJobViewV6Schema, jobV6({}));
    ok(SimJobViewV6Schema, STATUS_V5_PUBLIC_CREATE_RUNNING.job); // every v5 job is a v6 job
    ok(SimJobViewV6Schema, STATUS_V5_PUBLIC_NEXT_YEAR_DONE.job);
    const done = { state: 'succeeded', finishedAt: T1, done: 6, total: 6 };
    ok(SimJobViewV6Schema, jobV6({ ...done, result: countResult }));
    ok(SimJobViewV6Schema, jobV6({ ...done, kind: 'cheat', result: cheatResult }));
    bad(SimJobViewV6Schema, jobV6({ ...done, result: cheatResult })); // result.kind !== kind
    bad(SimJobViewV6Schema, jobV6({ ...done, result: null }));
    bad(SimJobViewV6Schema, jobV6({ finishedAt: T1 })); // running with a finishedAt
    bad(SimJobViewV6Schema, jobV6({ result: countResult })); // running with a result
    ok(
      SimJobViewV6Schema,
      jobV6({
        state: 'failed',
        finishedAt: T1,
        error: { code: 'shares_unavailable', message: 'too old to count on the shared demo' },
      }),
    );
    bad(SimJobViewV6Schema, jobV6({ state: 'failed', finishedAt: T1 }));
    bad(SimJobViewV6Schema, jobV6({ done: 7 }));
    bad(SimJobViewV6Schema, jobV6({ kind: 'randomize' }));
  });

  test('cheat views and the count summary', () => {
    ok(SimCheatViewSchema, cheatView);
    bad(SimCheatViewSchema, { ...cheatView, requested: 51 });
    ok(SimCountSummarySchema, countSummary);
    ok(SimCountSummarySchema, { ...countSummary, simulated: [] });
    bad(SimCountSummarySchema, {
      ...countSummary,
      simulated: [{ countyId: 'pine', simulated: -1, untallied: 0 }],
    });
    // F2: never a per-team split of the simulated choices (it would reveal the people's votes).
    bad(SimCountSummarySchema, {
      ...countSummary,
      simulated: [{ countyId: 'pine', simulated: 3, untallied: 0, tally: { 'team-a': 3 } }],
    });
    bad(SimCountSummarySchema, {
      ...countSummary,
      simulated: [{ countyId: 'pine', tally: { 'team-a': 3 }, untallied: 0 }],
    });
    ok(SimElectionViewV6Schema, electionV6);
    ok(SimElectionViewV6Schema, { ...electionV6, cheats: [], count: null });
    bad(SimElectionViewV6Schema, {
      ...electionV6,
      cheats: Array.from({ length: SIM_CHEAT.perElection + 1 }, () => cheatView),
    });
    bad(SimElectionViewV6Schema, { ...electionV6, count: undefined });
  });
});

describe('SimStatusV6Schema', () => {
  test('public and local documents', () => {
    ok(SimStatusV6Schema, statusV6);
    ok(SimStatusV6Schema, {
      ...statusV6,
      mode: 'local',
      limits: null,
      job: null,
      cheat: { available: false },
    });
    ok(SimStatusV6Schema, { ...statusV6, job: STATUS_V5_PUBLIC_NEXT_YEAR_DONE.job });
  });

  test('limits exactly in public mode; strict; bounded', () => {
    bad(SimStatusV6Schema, { ...statusV6, limits: null });
    bad(SimStatusV6Schema, { ...statusV6, mode: 'local' });
    bad(SimStatusV6Schema, { ...statusV6, limits: LIMITS_V5_BD3C087 });
    bad(SimStatusV6Schema, { ...statusV6, format: 'vs-sim-status/v5' });
    const { cheat, ...noCheat } = statusV6;
    assert.deepEqual(cheat, { available: true });
    bad(SimStatusV6Schema, noCheat);
    bad(SimStatusV6Schema, { ...statusV6, extra: 1 });
    bad(SimStatusV6Schema, {
      ...statusV6,
      elections: Array.from({ length: SIM_STATUS_MAX_ELECTIONS + 1 }, () => electionV6),
    });
    // a v5 election view (no cheats, no count) is not a v6 one
    bad(SimStatusV6Schema, { ...statusV6, elections: STATUS_V5_PUBLIC_CREATE_RUNNING.elections });
  });
});
