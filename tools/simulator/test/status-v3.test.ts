// The frozen v3 status (Phase 4b spec 2.5, 6.1; decision 8): GET /sim/status keeps serving the
// `vs-sim-status/v3` document the deployed 0bef3fd site parses with strict schemas, projected from
// the v4 status. For every job kind and state the projection parses with SimStatusV3Schema; a vote
// or close job (kinds the old site does not know) shows as `job: null`; the limits keep exactly
// the seven old rates; `voting` never appears. The v4 status parses with SimStatusSchema. Phase 5b:
// the inputs are built down the whole frozen chain v6 -> v5 (toStatusV5) -> v4 (toStatusV4).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import {
  SimLimitsV3Schema,
  SimStatusSchema,
  SimStatusV3Schema,
  SimStatusV6Schema,
  type SimJobKind,
  type SimJobResult,
  type SimJobView,
  type SimStatus,
} from '@vs/shared';
import { toStatusV3, toStatusV4, toStatusV5 } from '../src/index.js';
import { publicRequest, simRequest, startTestSim, type TestSim } from './helpers.js';

const AT = '2026-12-02T10:00:00.000Z';
const ELECTION = 'sim-20261202-100000';
const HASH = `${'H'.repeat(42)}A`;

const RESULTS: Record<SimJobKind, SimJobResult> = {
  setup: { kind: 'setup', admin: true, registrars: 3 },
  randomize: {
    kind: 'randomize',
    electionId: ELECTION,
    includeOptional: [],
    manifestHash: HASH,
    followers: { open: 5, total: 5 },
  },
  register: {
    kind: 'register',
    counties: [{ countyId: 'pine', target: 3, enrolled: 3, waiting: 0, failed: 0 }],
  },
  vote: {
    kind: 'vote',
    electionId: ELECTION,
    counties: [{ countyId: 'pine', enrolled: 3, turnoutPct: 66.6, target: 2, voted: 2, failed: 0 }],
    castThisRun: 2,
    skipped: 0,
  },
  close: { kind: 'close', electionId: ELECTION, followers: { closed: 5, total: 5 } },
};

function job(kind: SimJobKind, state: SimJobView['state']): SimJobView {
  return {
    jobId: randomUUID(),
    kind,
    state,
    startedAt: AT,
    finishedAt: state === 'running' ? null : AT,
    step: state === 'running' ? 'working' : 'done',
    done: 1,
    total: 2,
    error: state === 'failed' ? { code: 'interrupted', message: 'stopped' } : null,
    result: state === 'succeeded' ? RESULTS[kind] : null,
  };
}

const KINDS: readonly SimJobKind[] = ['setup', 'randomize', 'register', 'vote', 'close'];
const STATES: readonly SimJobView['state'][] = ['running', 'succeeded', 'failed'];

describe('toStatusV3', () => {
  let local: TestSim;
  let pub: TestSim;
  before(async () => {
    local = await startTestSim();
    pub = await startTestSim({ mode: 'public', visitorRateMultiplier: 2 });
  });
  after(async () => {
    await local?.close();
    await pub?.close();
  });

  const bases = (): SimStatus[] =>
    [local, pub].map((t) =>
      SimStatusSchema.parse(
        toStatusV4(toStatusV5(SimStatusV6Schema.parse(t.sim.statusV6())), null),
      ),
    );

  it('every job kind and state projects onto a valid v3 document', () => {
    for (const base of bases()) {
      for (const kind of KINDS) {
        for (const state of STATES) {
          const v4: SimStatus = {
            ...base,
            job: job(kind, state),
            voting: { electionId: ELECTION, counties: [{ countyId: 'pine', target: 2, voted: 1 }] },
          };
          const label = `${base.mode} ${kind} ${state}`;
          SimStatusSchema.parse(v4);
          const v3 = SimStatusV3Schema.parse(toStatusV3(v4));
          assert.equal(v3.format, 'vs-sim-status/v3', label);
          assert.equal('voting' in v3, false, label);
          if (kind === 'vote' || kind === 'close') assert.equal(v3.job, null, label);
          else assert.deepEqual(v3.job, v4.job, label);
          // Everything else is carried over unchanged.
          assert.deepEqual(v3.setup, v4.setup, label);
          assert.deepEqual(v3.voters, v4.voters, label);
          assert.deepEqual(v3.autoApprove, v4.autoApprove, label);
          assert.deepEqual(v3.access, v4.access, label);
          assert.equal(v3.codesWaiting, v4.codesWaiting, label);
          assert.equal(v3.ready, v4.ready, label);
          assert.equal(v3.mode, v4.mode, label);
        }
      }
    }
  });

  it('keeps exactly the v3 limit keys (the per-client ones still multiplied)', () => {
    const [localBase, pubBase] = bases();
    assert.equal(toStatusV3(localBase!).limits, null);
    const limits = toStatusV3(pubBase!).limits;
    assert.ok(limits);
    SimLimitsV3Schema.parse(limits);
    assert.deepEqual(Object.keys(limits).sort(), Object.keys(SimLimitsV3Schema.shape).sort());
    assert.deepEqual(limits.jobsPerClient, { max: 20, windowS: 600 });
    assert.deepEqual(limits.randomizeGlobal, { max: 12, windowS: 3600 });
  });

  it('the projection is a copy: changing it does not touch the v4 status', () => {
    const base: SimStatus = { ...bases()[0]!, job: job('register', 'succeeded') };
    const v3 = toStatusV3(base);
    v3.voters[0]!.simulated = 99;
    v3.job!.step = 'changed';
    assert.notEqual(base.voters[0]!.simulated, 99);
    assert.equal(base.job!.step, 'done');
  });

  it('GET /sim/status is v3 and GET /sim/status/v4 is v4, over HTTP in both modes', async () => {
    const v3Local = SimStatusV3Schema.parse(
      (await simRequest(local, { path: '/sim/status' })).json(),
    );
    assert.equal(v3Local.limits, null);
    SimStatusSchema.parse((await simRequest(local, { path: '/sim/status/v4' })).json());
    const v3Pub = SimStatusV3Schema.parse(
      (await publicRequest(pub, { path: '/sim/status' })).json(),
    );
    assert.ok(v3Pub.limits);
    const v4Pub = SimStatusSchema.parse(
      (await publicRequest(pub, { path: '/sim/status/v4' })).json(),
    );
    assert.deepEqual(v4Pub.limits?.votePerClient, { max: 8, windowS: 3600 });
    // The v4 document refuses to parse as v3 and the other way round (strict on both sides).
    assert.equal(SimStatusV3Schema.safeParse(v4Pub).success, false);
    assert.equal(SimStatusSchema.safeParse(v3Pub).success, false);
  });
});
