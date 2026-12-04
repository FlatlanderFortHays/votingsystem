// The frozen v5 status (Phase 5b spec 8.6; deploy order, DESIGN 17): GET /sim/status/v5 keeps
// serving the `vs-sim-status/v5` document the deployed bd3c087 site parses with strict schemas,
// projected from the v6 status (GET /sim/status/v6). For every v6 job kind and state the
// projection parses with SimStatusV5Schema; a count or cheat job shows as `job: null`; elections
// lose `cheats` and `count`; `cheat` is dropped; the limits keep exactly the v5 keys. The frozen v4
// and v3 documents derived from it still parse. The three literal bd3c087 documents, extended to
// v6, project back to exactly themselves.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import {
  SIM_PUBLIC_LIMITS,
  SimJobViewV5Schema,
  SimLimitsV5Schema,
  SimStatusSchema,
  SimStatusV3Schema,
  SimStatusV5Schema,
  SimStatusV6Schema,
  type SimJobKindV6,
  type SimJobResultV6,
  type SimJobViewV6,
  type SimStatusV5,
  type SimStatusV6,
} from '@vs/shared';
import {
  LIMITS_V5_BD3C087,
  STATUS_V5_LOCAL_IDLE,
  STATUS_V5_PUBLIC_CREATE_RUNNING,
  STATUS_V5_PUBLIC_NEXT_YEAR_DONE,
} from '../../../packages/shared/test/fixtures/sim-v5-bd3c087.js';
import { toJobViewV5, toStatusV3, toStatusV4, toStatusV5 } from '../src/index.js';
import { publicRequest, simRequest, startTestSim, type TestSim } from './helpers.js';

const AT = '2026-12-03T10:00:00.000Z';
const ELECTION = 'sim-20261203-100000';
const HASH = `${'H'.repeat(42)}A`;
const TEAMS = [
  { optionId: 'rivers', label: 'Owls' },
  { optionId: 'summit', label: 'Foxes' },
];

const RESULTS: Record<SimJobKindV6, SimJobResultV6> = {
  setup: { kind: 'setup', admin: true, registrars: 3 },
  create: {
    kind: 'create',
    electionId: ELECTION,
    title: 'Mock Election Night',
    year: 2026,
    includeOptional: [],
    teams: TEAMS,
    manifestHash: HASH,
    followers: { open: 5, total: 5 },
    closedPrevious: 0,
  },
  register: { kind: 'register', year: 2026, counties: [] },
  vote: {
    kind: 'vote',
    electionId: ELECTION,
    counties: [{ countyId: 'pine', enrolled: 3, turnoutPct: 66.6, target: 2, voted: 2, failed: 0 }],
    castThisRun: 2,
    skipped: 0,
  },
  close: { kind: 'close', electionId: ELECTION, followers: { closed: 5, total: 5 } },
  next_year: {
    kind: 'next_year',
    year: 2027,
    closedElections: 1,
    followers: { current: 5, total: 5 },
  },
  count: {
    kind: 'count',
    electionId: ELECTION,
    basisHash: HASH,
    counties: [{ countyId: 'pine', outcome: 'two_of_three', oddTier: 'pine', reason: null }],
    refusals: [
      { trusteeId: 'aurora', countyId: 'pine', contestId: 'president', optionId: 'rivers', at: AT },
    ],
    results: { published: 6, total: 6 },
    certified: true,
    comparison: { counted: 10, simulated: 8, untallied: 1, people: 1 },
  },
  cheat: {
    kind: 'cheat',
    electionId: ELECTION,
    method: 'stuff',
    tierId: 'pine',
    countyId: 'pine',
    optionId: 'rivers',
    requested: 5,
    affected: 5,
  },
};

const KINDS = Object.keys(RESULTS) as SimJobKindV6[];
const STATES: readonly SimJobViewV6['state'][] = ['running', 'succeeded', 'failed'];

function job(kind: SimJobKindV6, state: SimJobViewV6['state']): SimJobViewV6 {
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
    electionId: kind === 'setup' || kind === 'register' || kind === 'next_year' ? null : ELECTION,
  };
}

const V5_KEYS = Object.keys(STATUS_V5_LOCAL_IDLE);
const V5_ELECTION_KEYS = ['electionId', 'title', 'year', 'createdAt', 'teams', 'voting'];

/** A bd3c087 v5 document as the v6 simulator would hold it (the new fields added). */
function asV6(v5: Record<string, unknown>, job6: SimJobViewV6 | null = null): SimStatusV6 {
  const doc = structuredClone(v5) as unknown as SimStatusV5;
  return SimStatusV6Schema.parse({
    ...doc,
    format: 'vs-sim-status/v6',
    elections: doc.elections.map((e) => ({
      ...e,
      cheats: [
        {
          method: 'toss',
          tierId: 'pine',
          countyId: 'pine',
          optionId: null,
          requested: 2,
          affected: 2,
          at: AT,
        },
      ],
      count: null,
    })),
    job: job6 ?? doc.job,
    cheat: { available: true },
    limits:
      doc.limits === null
        ? null
        : {
            ...doc.limits,
            countPerClient: SIM_PUBLIC_LIMITS.countPerClient,
            countGlobal: SIM_PUBLIC_LIMITS.countGlobal,
            cheatPerClient: SIM_PUBLIC_LIMITS.cheatPerClient,
            cheatGlobal: SIM_PUBLIC_LIMITS.cheatGlobal,
            cheatsPerElection: 10,
            cheatMaxBallots: 50,
          },
  });
}

describe('toStatusV5 (the frozen v5 document from v6)', () => {
  let local: TestSim;
  let pub: TestSim;
  before(async () => {
    local = await startTestSim({ now: () => new Date(AT) });
    pub = await startTestSim({ mode: 'public', visitorRateMultiplier: 2, now: () => new Date(AT) });
  });
  after(async () => {
    await local?.close();
    await pub?.close();
  });

  const bases = (): SimStatusV6[] => [
    SimStatusV6Schema.parse(local.sim.statusV6()),
    SimStatusV6Schema.parse(pub.sim.statusV6()),
  ];

  it('every v6 job kind and state projects onto valid v5, v4 and v3 documents', () => {
    for (const base of bases()) {
      for (const kind of KINDS) {
        for (const state of STATES) {
          const label = `${base.mode} ${kind} ${state}`;
          const v6: SimStatusV6 = SimStatusV6Schema.parse({
            ...base,
            job: job(kind, state),
            elections: [
              {
                electionId: ELECTION,
                title: 'Mock Election Night',
                year: 2026,
                createdAt: AT,
                teams: TEAMS,
                voting: { counties: [{ countyId: 'pine', target: 2, voted: 1 }] },
                cheats: [
                  {
                    method: 'stuff',
                    tierId: 'pine',
                    countyId: 'pine',
                    optionId: 'rivers',
                    requested: 5,
                    affected: 5,
                    at: AT,
                  },
                ],
                count: {
                  finishedAt: AT,
                  basisHash: HASH,
                  certified: true,
                  refusals: [],
                  simulated: [{ countyId: 'pine', simulated: 1, untallied: 0 }],
                },
              },
            ],
          });
          const raw5 = toStatusV5(v6);
          // The bd3c087 key order (zod's parse would reorder; the raw projection must not).
          assert.deepEqual(Object.keys(raw5), V5_KEYS, label);
          assert.deepEqual(Object.keys(raw5.elections[0] ?? {}), V5_ELECTION_KEYS, label);
          const v5 = SimStatusV5Schema.parse(raw5);
          if (kind === 'count' || kind === 'cheat') {
            assert.equal(v5.job, null, label);
          } else {
            assert.ok(v5.job, label);
            assert.deepEqual(v5.job, v6.job, label);
          }
          assert.deepEqual(v5.elections[0], {
            electionId: ELECTION,
            title: 'Mock Election Night',
            year: 2026,
            createdAt: AT,
            teams: TEAMS,
            voting: { counties: [{ countyId: 'pine', target: 2, voted: 1 }] },
          });
          const text = JSON.stringify(v5);
          for (const word of ['cheat', 'basisHash', 'countPerClient']) {
            assert.equal(text.includes(word), false, `${label}: ${word}`);
          }
          // Everything else is carried over.
          for (const key of [
            'mode',
            'ready',
            'setup',
            'year',
            'voters',
            'codesWaiting',
            'checkInsWaiting',
            'autoApprove',
            'access',
          ] as const) {
            assert.deepEqual(v5[key], v6[key], `${label}: ${key}`);
          }
          // Down the frozen chain: v4 and v3 still parse.
          const v4 = SimStatusSchema.parse(toStatusV4(v5, null));
          SimStatusV3Schema.parse(toStatusV3(v4));
          if (kind === 'count' || kind === 'cheat') assert.equal(v4.job, null, label);
        }
      }
    }
  });

  it('toJobViewV5: null for count and cheat; any other view parses unchanged', () => {
    assert.equal(toJobViewV5(null), null);
    for (const kind of KINDS) {
      for (const state of STATES) {
        const view = job(kind, state);
        const out = toJobViewV5(view);
        if (kind === 'count' || kind === 'cheat') assert.equal(out, null, `${kind} ${state}`);
        else assert.deepEqual(SimJobViewV5Schema.parse(out), view, `${kind} ${state}`);
      }
    }
  });

  it('limits keep exactly the v5 keys (the bd3c087 set); v6 has the new ones too', () => {
    const [localBase, pubBase] = bases();
    assert.equal(toStatusV5(localBase!).limits, null);
    const limits = toStatusV5(pubBase!).limits;
    assert.ok(limits);
    assert.deepEqual(Object.keys(limits), Object.keys(SimLimitsV5Schema.shape));
    assert.deepEqual(Object.keys(limits).sort(), Object.keys(LIMITS_V5_BD3C087).sort());
    assert.deepEqual(limits.nextYearPerClient, { max: 4, windowS: 3600 });
    assert.deepEqual(pubBase!.limits?.countPerClient, { max: 8, windowS: 3600 });
    assert.deepEqual(pubBase!.limits?.cheatGlobal, { max: 12, windowS: 3600 });
    assert.equal(pubBase!.limits?.cheatsPerElection, 10);
    assert.equal(pubBase!.limits?.cheatMaxBallots, 50);
  });

  it('the three bd3c087 documents, extended to v6, project back to exactly themselves', () => {
    for (const doc of [
      STATUS_V5_LOCAL_IDLE,
      STATUS_V5_PUBLIC_CREATE_RUNNING,
      STATUS_V5_PUBLIC_NEXT_YEAR_DONE,
    ]) {
      const back = toStatusV5(asV6(doc));
      assert.deepEqual(back, SimStatusV5Schema.parse(doc));
      assert.deepEqual(Object.keys(back), Object.keys(doc));
    }
    // With a running count job the same document shows no job at all.
    const counting = toStatusV5(asV6(STATUS_V5_PUBLIC_CREATE_RUNNING, job('count', 'running')));
    assert.equal(counting.job, null);
  });

  it('GET /sim/status/v6 and the frozen v5 over HTTP in both modes', async () => {
    for (const [t, req] of [
      [local, (p: string) => simRequest(local, { path: p })],
      [pub, (p: string) => publicRequest(pub, { path: p })],
    ] as const) {
      const v6 = SimStatusV6Schema.parse((await req('/sim/status/v6')).json());
      const v5 = (await req('/sim/status/v5')).json() as Record<string, unknown>;
      SimStatusV5Schema.parse(v5);
      assert.deepEqual(Object.keys(v5), V5_KEYS);
      assert.equal(v6.mode, t === local ? 'local' : 'public');
      assert.deepEqual(v6.cheat, { available: false });
      // Strict on every side: no document parses as another version.
      assert.equal(SimStatusV5Schema.safeParse(v6).success, false);
      assert.equal(SimStatusV6Schema.safeParse(v5).success, false);
    }
  });
});
