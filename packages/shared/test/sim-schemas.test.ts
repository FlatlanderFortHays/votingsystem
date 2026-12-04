// The simulator's API shapes (DESIGN 17, 20): simVoterTarget, requests, job views and status.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { z } from 'zod';
import {
  SIM_DEFAULT_PORT,
  SIM_GRANT_FORMAT,
  SIM_GRANTS_TOTAL,
  SIM_MAX_VOTERS_PER_COUNTY,
  SIM_MY_CODE_FORMAT,
  SIM_PATHS,
  SIM_PUBLIC_KEPT_ELECTIONS,
  SIM_PUBLIC_LIMITS,
  SIM_STATUS_FORMAT,
  SIM_STATUS_V3_FORMAT,
  SIM_VOTE,
  SIM_VOTER_IDENTITY_OFFSET,
  SIM_AUTO_APPROVE,
  SimAccessGrantSchema,
  SimAutoApprovePassSchema,
  SimAutoApproveSchema,
  SimBecomeAdminRequestSchema,
  SimBecomeRegistrarRequestSchema,
  SimCloseRequestSchema,
  SimCloseResultSchema,
  SimErrorSchema,
  SimJobKindSchema,
  SimJobResultSchema,
  SimJobKindV3Schema,
  SimJobResultV3Schema,
  SimJobViewSchema,
  SimJobViewV3Schema,
  SimLimitsSchema,
  SimLimitsV3Schema,
  SimManualCodeSchema,
  SimMyCodeRequestSchema,
  SimMyCodeResponseSchema,
  SimRandomizeRequestSchema,
  SimRandomizeResultSchema,
  SimRegisterRequestSchema,
  SimRegisterResultSchema,
  SimSetupResultSchema,
  SimStatusSchema,
  SimStatusV3Schema,
  SimVoteRequestSchema,
  SimVoteResultSchema,
  SimVotingSummarySchema,
  simVoterTarget,
} from '../src/index.js';

const T0 = '2026-12-01T00:00:00.000Z';
const T1 = '2026-12-01T00:01:00.000Z';
const K = 'A'.repeat(43);
const UUID = '0b6f8c1e-7d1a-4c3b-9a55-2f8e4d6c1b70';

const ok = (schema: z.ZodType, value: unknown): void => {
  const r = schema.safeParse(value);
  assert.equal(r.success, true, r.success ? '' : JSON.stringify(r.error.issues));
};
const bad = (schema: z.ZodType, value: unknown): void => {
  assert.equal(schema.safeParse(value).success, false, JSON.stringify(value));
};

describe('constants', () => {
  test('ports and identity ranges', () => {
    assert.equal(SIM_DEFAULT_PORT, 8700);
    assert.equal(SIM_VOTER_IDENTITY_OFFSET, 70);
    assert.equal(SIM_MAX_VOTERS_PER_COUNTY, 130);
    // Simulated voters use DMV regular indexes 70..199.
    assert.equal(SIM_VOTER_IDENTITY_OFFSET + SIM_MAX_VOTERS_PER_COUNTY - 1, 199);
  });
  test('routes and public limits (hosting spec 4)', () => {
    assert.deepEqual(Object.values(SIM_PATHS), [
      '/sim/status',
      '/sim/randomize',
      '/sim/register',
      '/sim/my-code',
      '/sim/become-registrar',
      '/sim/become-admin',
      '/sim/status/v4',
      '/sim/vote',
      '/sim/close',
      '/sim/status/v5',
      '/sim/elections',
      '/sim/check-in',
      '/sim/recovery-check-in',
      '/sim/next-year',
      '/sim/status/v6',
      '/sim/count',
      '/sim/cheat',
    ]);
    assert.equal(SIM_GRANTS_TOTAL, 500);
    assert.equal(SIM_PUBLIC_KEPT_ELECTIONS, 5);
    ok(SimLimitsSchema, limits);
    // Phase 5a's limits are not in the frozen v4 shape.
    bad(SimLimitsSchema, {
      ...SIM_PUBLIC_LIMITS,
      grantsTotal: SIM_GRANTS_TOTAL,
      keptElections: SIM_PUBLIC_KEPT_ELECTIONS,
    });
  });
  test('Simulate voting and Close voting constants (Phase 4b)', () => {
    assert.deepEqual(SIM_VOTE, {
      concurrency: 8,
      turnoutMinPct: 55,
      turnoutMaxPct: 85,
      keyReadyPollMs: 1_000,
      keyReadyTimeoutMs: 30_000,
    });
    assert.deepEqual(SIM_PUBLIC_LIMITS.votePerClient, { max: 4, windowS: 3600 });
    assert.deepEqual(SIM_PUBLIC_LIMITS.voteGlobal, { max: 12, windowS: 3600 });
    assert.deepEqual(SIM_PUBLIC_LIMITS.closePerClient, { max: 4, windowS: 3600 });
    assert.deepEqual(SIM_PUBLIC_LIMITS.closeGlobal, { max: 12, windowS: 3600 });
  });
});

describe('simVoterTarget', () => {
  test('no population (the fixture): 3', () => {
    assert.equal(simVoterTarget(null), 3);
    assert.equal(simVoterTarget(null, {}), 3);
  });
  test('population / 20000, clamped to 20..130', () => {
    assert.equal(simVoterTarget(2_614_000), 130); // Dallas
    assert.equal(simVoterTarget(1_064_000), 53); // Collin
    assert.equal(simVoterTarget(906_000), 45); // Denton
    assert.equal(simVoterTarget(108_000), 20); // Rockwall: 5 -> 20
    assert.equal(simVoterTarget(6_000), 20); // Lafayette
    assert.equal(simVoterTarget(1_010_000), 51); // round(50.5) = 51
  });
  test('scale multiplies the base, clamped to 1..130', () => {
    assert.equal(simVoterTarget(1_064_000, { scale: 0.2 }), 11); // round(53 * 0.2) = round(10.6)
    assert.equal(simVoterTarget(108_000, { scale: 0.01 }), 1); // round(0.2) = 0 -> 1
    assert.equal(simVoterTarget(1_064_000, { scale: 10 }), 130);
    assert.equal(simVoterTarget(null, { scale: 2 }), 6);
  });
  test('perCounty wins', () => {
    assert.equal(simVoterTarget(2_614_000, { perCounty: 2 }), 2);
    assert.equal(simVoterTarget(null, { perCounty: 7 }), 7);
  });
});

describe('requests', () => {
  test('become-registrar takes a county id, become-admin {}', () => {
    ok(SimBecomeRegistrarRequestSchema, { countyId: 'pine' });
    bad(SimBecomeRegistrarRequestSchema, {});
    bad(SimBecomeRegistrarRequestSchema, { countyId: 'Pine' });
    bad(SimBecomeRegistrarRequestSchema, { countyId: 'pine', role: 'admin' });
    ok(SimBecomeAdminRequestSchema, {});
    bad(SimBecomeAdminRequestSchema, { tierId: 'federal' });
  });
  test('my-code: county, application id and status token', () => {
    const req = { countyId: 'pine', applicationId: UUID, statusToken: K };
    ok(SimMyCodeRequestSchema, req);
    bad(SimMyCodeRequestSchema, { ...req, statusToken: 'short' });
    bad(SimMyCodeRequestSchema, { ...req, applicationId: 'x' });
    bad(SimMyCodeRequestSchema, { countyId: 'pine', applicationId: UUID });
    bad(SimMyCodeRequestSchema, { ...req, extra: 1 });
  });
  test('vote and close take {} or an election id (Phase 5a)', () => {
    ok(SimVoteRequestSchema, {});
    ok(SimCloseRequestSchema, {});
    ok(SimVoteRequestSchema, { electionId: 'sim-20270101-000000' });
    ok(SimCloseRequestSchema, { electionId: 'x' });
    bad(SimVoteRequestSchema, { electionId: '-x' });
    bad(SimCloseRequestSchema, { confirm: true });
  });
  test('randomize takes {}', () => {
    ok(SimRandomizeRequestSchema, {});
    bad(SimRandomizeRequestSchema, { electionId: 'x' });
  });
  test('register: scale or perCounty, not both', () => {
    ok(SimRegisterRequestSchema, {});
    ok(SimRegisterRequestSchema, { scale: 0.2 });
    ok(SimRegisterRequestSchema, { scale: 10 });
    ok(SimRegisterRequestSchema, { perCounty: 1 });
    ok(SimRegisterRequestSchema, { perCounty: 130 });
    bad(SimRegisterRequestSchema, { scale: 0 });
    bad(SimRegisterRequestSchema, { scale: -1 });
    bad(SimRegisterRequestSchema, { scale: 10.5 });
    bad(SimRegisterRequestSchema, { perCounty: 0 });
    bad(SimRegisterRequestSchema, { perCounty: 131 });
    bad(SimRegisterRequestSchema, { perCounty: 1.5 });
    bad(SimRegisterRequestSchema, { scale: 1, perCounty: 2 });
    bad(SimRegisterRequestSchema, { extra: 1 });
  });
});

const setupResult = { kind: 'setup', admin: true, registrars: 3 };
const randomizeResult = {
  kind: 'randomize',
  electionId: 'sim-20261201-000000',
  includeOptional: [{ contestId: 'president', optionId: 'team-c' }],
  manifestHash: K,
  followers: { open: 18, total: 18 },
};
const registerResult = {
  kind: 'register',
  counties: [{ countyId: 'pine', target: 3, enrolled: 2, waiting: 1, failed: 0 }],
};
const voteResult = {
  kind: 'vote',
  electionId: 'sim-20261201-000000',
  counties: [{ countyId: 'pine', enrolled: 3, turnoutPct: 66.6, target: 2, voted: 2, failed: 0 }],
  castThisRun: 2,
  skipped: 0,
};
const closeResult = {
  kind: 'close',
  electionId: 'sim-20261201-000000',
  followers: { closed: 5, total: 5 },
};
// The Approve pending job is gone (site restructure): its result no longer parses.
const approveResult = {
  kind: 'approve_pending',
  approved: [{ countyId: 'pine', applicationId: UUID, status: 'registered', reason: null }],
  codesIssued: 1,
};

describe('job results', () => {
  test('each kind', () => {
    for (const r of [setupResult, randomizeResult, registerResult, voteResult, closeResult]) {
      ok(SimJobResultSchema, r);
    }
    ok(SimVoteResultSchema, voteResult);
    ok(SimCloseResultSchema, closeResult);
    ok(SimSetupResultSchema, setupResult);
    ok(SimRandomizeResultSchema, randomizeResult);
    ok(SimRegisterResultSchema, registerResult);
  });
  test('the job kinds: setup, randomize, register, vote, close (approve_pending removed)', () => {
    assert.deepEqual(SimJobKindSchema.options, ['setup', 'randomize', 'register', 'vote', 'close']);
    bad(SimJobResultSchema, approveResult);
  });
  test('vote and close results: counts only, strict', () => {
    const county = voteResult.counties[0]!;
    bad(SimVoteResultSchema, { ...voteResult, counties: [{ ...county, turnoutPct: 101 }] });
    bad(SimVoteResultSchema, { ...voteResult, counties: [{ ...county, voted: -1 }] });
    bad(SimVoteResultSchema, { ...voteResult, counties: [{ ...county, aliases: [] }] });
    bad(SimVoteResultSchema, { ...voteResult, tally: {} });
    bad(SimVoteResultSchema, { ...voteResult, castThisRun: 1.5 });
    bad(SimCloseResultSchema, { ...closeResult, followers: { closed: 1 } });
    bad(SimCloseResultSchema, { ...closeResult, electionId: '-x' });
  });
  test('refusals', () => {
    bad(SimJobResultSchema, { ...setupResult, kind: 'vote' });
    bad(SimRandomizeResultSchema, { ...randomizeResult, manifestHash: 'x' });
    bad(SimRandomizeResultSchema, { ...randomizeResult, followers: { open: 1 } });
    bad(SimRegisterResultSchema, {
      kind: 'register',
      counties: [{ countyId: 'pine', target: 3, enrolled: -1, waiting: 0, failed: 0 }],
    });
  });
});

const running = {
  jobId: UUID,
  kind: 'register',
  state: 'running',
  startedAt: T0,
  finishedAt: null,
  step: 'Pine County: waiting for 2 registrations',
  done: 1,
  total: 3,
  error: null,
  result: null,
};

describe('SimJobViewSchema', () => {
  test('running', () => {
    ok(SimJobViewSchema, running);
    bad(SimJobViewSchema, { ...running, finishedAt: T1 });
    bad(SimJobViewSchema, { ...running, error: { code: 'internal', message: 'x' } });
    bad(SimJobViewSchema, { ...running, result: registerResult });
  });
  test('succeeded', () => {
    const done = {
      ...running,
      state: 'succeeded',
      finishedAt: T1,
      done: 3,
      result: registerResult,
    };
    ok(SimJobViewSchema, done);
    bad(SimJobViewSchema, { ...done, finishedAt: null });
    bad(SimJobViewSchema, { ...done, result: null });
    bad(SimJobViewSchema, { ...done, error: { code: 'internal', message: 'x' } });
    bad(SimJobViewSchema, { ...done, result: setupResult }); // kind mismatch
  });
  test('failed', () => {
    const failed = {
      ...running,
      state: 'failed',
      finishedAt: T1,
      error: { code: 'tier_unreachable', message: 'pine did not answer' },
    };
    ok(SimJobViewSchema, failed);
    bad(SimJobViewSchema, { ...failed, error: null });
    bad(SimJobViewSchema, { ...failed, finishedAt: null });
    bad(SimJobViewSchema, { ...failed, result: registerResult });
  });
  test('done <= total; step length; strict', () => {
    bad(SimJobViewSchema, { ...running, done: 4 });
    bad(SimJobViewSchema, { ...running, step: 'x'.repeat(201) });
    bad(SimJobViewSchema, { ...running, kind: 'cheat' });
    bad(SimJobViewSchema, { ...running, kind: 'approve_pending' });
    bad(SimJobViewSchema, { ...running, extra: 1 });
  });
  test('SimErrorSchema: code format and message length', () => {
    ok(SimErrorSchema, { code: 'sim_data_mismatch', message: 'x' });
    bad(SimErrorSchema, { code: 'Bad-Code', message: 'x' });
    bad(SimErrorSchema, { code: '', message: 'x' });
    bad(SimErrorSchema, { code: 'internal', message: 'x'.repeat(501) });
  });
});

const manualCode = {
  countyId: 'pine',
  applicationId: UUID,
  code: 'ABCD-EFGH-JKMN',
  expiresAt: T1,
};
const LIMIT_KEYS_V4 = [
  'statusPerClient',
  'jobsPerClient',
  'randomizePerClient',
  'randomizeGlobal',
  'grantsPerClient',
  'grantsGlobal',
  'myCodePerClient',
  'votePerClient',
  'voteGlobal',
  'closePerClient',
  'closeGlobal',
] as const;
// The frozen v4 limits: only the keys v4 knows (SIM_PUBLIC_LIMITS gained Phase 5a keys).
function limitsV4(): Record<string, unknown> {
  return {
    ...Object.fromEntries(LIMIT_KEYS_V4.map((k) => [k, SIM_PUBLIC_LIMITS[k]])),
    grantsTotal: SIM_GRANTS_TOTAL,
    keptElections: SIM_PUBLIC_KEPT_ELECTIONS,
  };
}
const limits = limitsV4();
const lastPass = {
  finishedAt: T1,
  countiesChecked: 3,
  countiesSkipped: 0,
  approved: 1,
  codesIssued: 1,
  problem: null,
};
const autoApprove = {
  enabled: true,
  state: 'on',
  lastPass,
  totals: { passes: 12, approved: 4, codesIssued: 3 },
};
const autoApproveOff = {
  enabled: false,
  state: 'off',
  lastPass: null,
  totals: { passes: 0, approved: 0, codesIssued: 0 },
};
const status = {
  format: SIM_STATUS_FORMAT,
  mode: 'local',
  ready: true,
  setup: { admin: true, registrars: [{ countyId: 'pine', ready: true }] },
  election: { electionId: 'sim-20261201-000000', includeOptional: [], createdAt: T0 },
  voters: [{ countyId: 'pine', defaultTarget: 3, simulated: 3, enrolled: 2 }],
  job: running,
  codesWaiting: 1,
  autoApprove,
  access: { available: true, registrarGrants: 2, adminGrants: 1, remaining: 497 },
  limits: null,
  voting: {
    electionId: 'sim-20261201-000000',
    counties: [{ countyId: 'pine', target: 2, voted: 1 }],
  },
};

describe('SimStatusSchema', () => {
  test('a local status, a public one and a fresh one', () => {
    assert.equal(SIM_STATUS_FORMAT, 'vs-sim-status/v4');
    ok(SimStatusSchema, { ...status, voting: null });
    ok(SimVotingSummarySchema, status.voting);
    ok(SimStatusSchema, status);
    ok(SimStatusSchema, { ...status, mode: 'public', limits });
    ok(SimStatusSchema, {
      ...status,
      ready: false,
      setup: { admin: false, registrars: [] },
      election: null,
      voters: [],
      job: null,
      codesWaiting: 0,
      autoApprove: autoApproveOff,
      access: { available: false, registrarGrants: 0, adminGrants: 0, remaining: 500 },
      voting: null,
    });
    const voteJob = { ...running, kind: 'vote', step: 'Voting in Pine County (1 of 2)' };
    ok(SimStatusSchema, { ...status, job: voteJob });
  });
  test('refusals', () => {
    bad(SimStatusSchema, { ...status, format: 'vs-sim-status/v1' });
    bad(SimStatusSchema, { ...status, format: 'vs-sim-status/v2' });
    bad(SimStatusSchema, { ...status, format: SIM_STATUS_V3_FORMAT });
    const withoutVoting: Record<string, unknown> = { ...status };
    delete withoutVoting.voting;
    bad(SimStatusSchema, withoutVoting);
    bad(SimStatusSchema, {
      ...status,
      voting: {
        electionId: 'x',
        counties: [{ countyId: 'pine', target: 1, voted: 1, alias: 'a' }],
      },
    });
    const v3LimitsOnly: Record<string, unknown> = { ...limits };
    delete v3LimitsOnly.votePerClient;
    bad(SimStatusSchema, { ...status, mode: 'public', limits: v3LimitsOnly });
    const withoutAutoApprove: Record<string, unknown> = { ...status };
    delete withoutAutoApprove.autoApprove;
    bad(SimStatusSchema, withoutAutoApprove);
    bad(SimStatusSchema, { ...status, extra: 1 });
    bad(SimStatusSchema, { ...status, job: { ...running, state: 'paused' } });
    bad(SimStatusSchema, { ...status, election: { ...status.election, electionId: '-x' } });
    // Enrollment codes never travel in the status any more (hosting spec 4.3).
    bad(SimStatusSchema, { ...status, manualCodes: [manualCode] });
    bad(SimStatusSchema, { ...status, codesWaiting: -1 });
    bad(SimStatusSchema, { ...status, mode: 'remote' });
    // limits exactly in public mode
    bad(SimStatusSchema, { ...status, limits });
    bad(SimStatusSchema, { ...status, mode: 'public' });
    bad(SimStatusSchema, { ...status, mode: 'public', limits: { ...limits, grantsTotal: -1 } });
    bad(SimStatusSchema, {
      ...status,
      mode: 'public',
      limits: { ...limits, jobsPerClient: { max: 0, windowS: 600 } },
    });
  });
  test('autoApprove: off exactly when not enabled; counts only', () => {
    ok(SimAutoApproveSchema, autoApprove);
    ok(SimAutoApproveSchema, autoApproveOff);
    ok(SimAutoApproveSchema, { ...autoApprove, state: 'waiting_for_setup', lastPass: null });
    // A test may run a pass by hand while the loop is off.
    ok(SimAutoApproveSchema, { ...autoApproveOff, lastPass, totals: autoApprove.totals });
    ok(SimAutoApprovePassSchema, {
      ...lastPass,
      countiesSkipped: 1,
      problem: { code: 'tier_unreachable', message: 'cedar could not be reached' },
    });
    bad(SimAutoApproveSchema, { ...autoApprove, state: 'off' });
    bad(SimAutoApproveSchema, { ...autoApproveOff, state: 'on' });
    bad(SimAutoApproveSchema, { ...autoApprove, state: 'running' });
    bad(SimAutoApproveSchema, { ...autoApprove, intervalMs: 2000 });
    bad(SimAutoApproveSchema, {
      ...autoApprove,
      totals: { passes: 1, approved: -1, codesIssued: 0 },
    });
    bad(SimAutoApprovePassSchema, { ...lastPass, approved: 1.5 });
    bad(SimAutoApprovePassSchema, { ...lastPass, finishedAt: 'now' });
    // Never an application id, a code or a token.
    bad(SimAutoApprovePassSchema, { ...lastPass, applicationIds: [UUID] });
    bad(SimAutoApprovePassSchema, { ...lastPass, codes: ['ABCD-EFGH-JKMN'] });
    bad(SimAutoApprovePassSchema, { ...lastPass, problem: { code: 'Bad Code', message: 'x' } });
  });
  test('SIM_AUTO_APPROVE timings and bounds', () => {
    assert.deepEqual(SIM_AUTO_APPROVE, {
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
      uncheckedApproveAfterMs: 20_000,
    });
    assert.ok(SIM_AUTO_APPROVE.nudgeMinGapMs < SIM_AUTO_APPROVE.activeIntervalMs);
    assert.ok(SIM_AUTO_APPROVE.activeIntervalMs < SIM_AUTO_APPROVE.idleIntervalMs);
    assert.ok(SIM_AUTO_APPROVE.countyBackoffBaseMs <= SIM_AUTO_APPROVE.countyBackoffMaxMs);
  });
  test("SimManualCodeSchema (the simulator's in-memory shape)", () => {
    ok(SimManualCodeSchema, manualCode);
    bad(SimManualCodeSchema, { ...manualCode, expiresAt: 'tomorrow' });
    bad(SimManualCodeSchema, { ...manualCode, applicationId: 'x' });
  });
});

// The frozen v3 document GET /sim/status keeps serving to sites built before Phase 4b.
describe('SimStatusV3Schema (frozen 0bef3fd shape)', () => {
  const v3Limits = {
    statusPerClient: SIM_PUBLIC_LIMITS.statusPerClient,
    jobsPerClient: SIM_PUBLIC_LIMITS.jobsPerClient,
    randomizePerClient: SIM_PUBLIC_LIMITS.randomizePerClient,
    randomizeGlobal: SIM_PUBLIC_LIMITS.randomizeGlobal,
    grantsPerClient: SIM_PUBLIC_LIMITS.grantsPerClient,
    grantsGlobal: SIM_PUBLIC_LIMITS.grantsGlobal,
    myCodePerClient: SIM_PUBLIC_LIMITS.myCodePerClient,
    grantsTotal: SIM_GRANTS_TOTAL,
    keptElections: SIM_PUBLIC_KEPT_ELECTIONS,
  };
  const v3: Record<string, unknown> = { ...status, format: SIM_STATUS_V3_FORMAT };
  delete v3.voting;

  test('the old document parses; the job kinds and limit keys are the old ones', () => {
    assert.equal(SIM_STATUS_V3_FORMAT, 'vs-sim-status/v3');
    ok(SimStatusV3Schema, v3);
    ok(SimStatusV3Schema, { ...v3, mode: 'public', limits: v3Limits });
    ok(SimStatusV3Schema, { ...v3, job: null });
    assert.deepEqual(SimJobKindV3Schema.options, ['setup', 'randomize', 'register']);
    ok(SimLimitsV3Schema, v3Limits);
    ok(SimJobViewV3Schema, running);
    ok(SimJobResultV3Schema, registerResult);
  });
  test('nothing of v4 fits in it', () => {
    bad(SimStatusV3Schema, { ...v3, format: SIM_STATUS_FORMAT });
    bad(SimStatusV3Schema, { ...v3, voting: null });
    bad(SimStatusV3Schema, { ...v3, job: { ...running, kind: 'vote' } });
    bad(SimStatusV3Schema, { ...v3, job: { ...running, kind: 'close' } });
    bad(SimStatusV3Schema, { ...v3, mode: 'public', limits });
    bad(SimLimitsV3Schema, limits);
    bad(SimJobResultV3Schema, voteResult);
    bad(SimJobResultV3Schema, closeResult);
    // and the v4 schema refuses the v3 document
    bad(SimStatusSchema, v3);
  });
});

describe('grants and my-code answers', () => {
  const grant = {
    format: SIM_GRANT_FORMAT,
    role: 'registrar',
    tierId: 'pine',
    principalId: UUID,
    code: 'ABCD-EFGH-JKMN',
    expiresAt: T1,
  };
  test('SimAccessGrantSchema', () => {
    ok(SimAccessGrantSchema, grant);
    ok(SimAccessGrantSchema, { ...grant, role: 'admin', tierId: 'federal' });
    bad(SimAccessGrantSchema, { ...grant, role: 'voter' });
    bad(SimAccessGrantSchema, { ...grant, code: 'ABCDEFGHJKMN' });
    bad(SimAccessGrantSchema, { ...grant, principalId: 'x' });
    bad(SimAccessGrantSchema, { ...grant, format: 'vs-sim-grant/v2' });
  });
  test('SimMyCodeResponseSchema: a code only for a registered application', () => {
    const answer = {
      format: SIM_MY_CODE_FORMAT,
      countyId: 'pine',
      applicationId: UUID,
      status: 'registered',
      enrollmentCode: { code: 'ABCD-EFGH-JKMN', expiresAt: T1 },
    };
    ok(SimMyCodeResponseSchema, answer);
    ok(SimMyCodeResponseSchema, { ...answer, enrollmentCode: null });
    ok(SimMyCodeResponseSchema, { ...answer, status: 'submitted', enrollmentCode: null });
    bad(SimMyCodeResponseSchema, { ...answer, status: 'pending_review' });
    bad(SimMyCodeResponseSchema, { ...answer, enrollmentCode: { code: 'x', expiresAt: T1 } });
    bad(SimMyCodeResponseSchema, { ...answer, statusToken: K });
  });
});
