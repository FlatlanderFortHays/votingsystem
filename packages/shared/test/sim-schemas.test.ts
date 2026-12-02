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
  SIM_VOTER_IDENTITY_OFFSET,
  SimAccessGrantSchema,
  SimApprovePendingRequestSchema,
  SimApprovePendingResultSchema,
  SimBecomeAdminRequestSchema,
  SimBecomeRegistrarRequestSchema,
  SimErrorSchema,
  SimJobResultSchema,
  SimJobViewSchema,
  SimLimitsSchema,
  SimManualCodeSchema,
  SimMyCodeRequestSchema,
  SimMyCodeResponseSchema,
  SimRandomizeRequestSchema,
  SimRandomizeResultSchema,
  SimRegisterRequestSchema,
  SimRegisterResultSchema,
  SimSetupResultSchema,
  SimStatusSchema,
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
      '/sim/approve-pending',
      '/sim/my-code',
      '/sim/become-registrar',
      '/sim/become-admin',
    ]);
    assert.equal(SIM_GRANTS_TOTAL, 500);
    assert.equal(SIM_PUBLIC_KEPT_ELECTIONS, 5);
    ok(SimLimitsSchema, {
      ...SIM_PUBLIC_LIMITS,
      grantsTotal: SIM_GRANTS_TOTAL,
      keptElections: SIM_PUBLIC_KEPT_ELECTIONS,
    });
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
  test('randomize and approve-pending take {}', () => {
    ok(SimRandomizeRequestSchema, {});
    bad(SimRandomizeRequestSchema, { electionId: 'x' });
    ok(SimApprovePendingRequestSchema, {});
    bad(SimApprovePendingRequestSchema, { all: true });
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
const approveResult = {
  kind: 'approve_pending',
  approved: [{ countyId: 'pine', applicationId: UUID, status: 'registered', reason: null }],
  codesIssued: 1,
};

describe('job results', () => {
  test('each kind', () => {
    for (const r of [setupResult, randomizeResult, registerResult, approveResult]) {
      ok(SimJobResultSchema, r);
    }
    ok(SimSetupResultSchema, setupResult);
    ok(SimRandomizeResultSchema, randomizeResult);
    ok(SimRegisterResultSchema, registerResult);
    ok(SimApprovePendingResultSchema, approveResult);
    ok(SimApprovePendingResultSchema, {
      ...approveResult,
      approved: [
        {
          countyId: 'pine',
          applicationId: UUID,
          status: 'pending_review',
          reason: 'same_name_and_dob',
        },
      ],
    });
  });
  test('refusals', () => {
    bad(SimJobResultSchema, { ...setupResult, kind: 'vote' });
    bad(SimRandomizeResultSchema, { ...randomizeResult, manifestHash: 'x' });
    bad(SimRandomizeResultSchema, { ...randomizeResult, followers: { open: 1 } });
    bad(SimRegisterResultSchema, {
      kind: 'register',
      counties: [{ countyId: 'pine', target: 3, enrolled: -1, waiting: 0, failed: 0 }],
    });
    bad(SimApprovePendingResultSchema, {
      ...approveResult,
      approved: [{ countyId: 'pine', applicationId: 'nope', status: 'registered', reason: null }],
    });
    bad(SimApprovePendingResultSchema, {
      ...approveResult,
      approved: [{ countyId: 'pine', applicationId: UUID, status: 'enrolled', reason: null }],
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
    bad(SimJobViewSchema, { ...running, kind: 'vote' });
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
const limits = {
  ...SIM_PUBLIC_LIMITS,
  grantsTotal: SIM_GRANTS_TOTAL,
  keptElections: SIM_PUBLIC_KEPT_ELECTIONS,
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
  access: { available: true, registrarGrants: 2, adminGrants: 1, remaining: 497 },
  limits: null,
};

describe('SimStatusSchema', () => {
  test('a local status, a public one and a fresh one', () => {
    assert.equal(SIM_STATUS_FORMAT, 'vs-sim-status/v2');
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
      access: { available: false, registrarGrants: 0, adminGrants: 0, remaining: 500 },
    });
  });
  test('refusals', () => {
    bad(SimStatusSchema, { ...status, format: 'vs-sim-status/v1' });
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
  test("SimManualCodeSchema (the simulator's in-memory shape)", () => {
    ok(SimManualCodeSchema, manualCode);
    bad(SimManualCodeSchema, { ...manualCode, expiresAt: 'tomorrow' });
    bad(SimManualCodeSchema, { ...manualCode, applicationId: 'x' });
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
