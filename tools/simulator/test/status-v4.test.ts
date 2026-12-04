// The frozen v4 status (Phase 5a spec 7.8; deploy order, DESIGN 17): GET /sim/status/v4 keeps
// serving the `vs-sim-status/v4` document the deployed 0e245c0 site parses with strict schemas,
// projected from the v5 status (GET /sim/status/v5); GET /sim/status stays the v3 projection of
// that. For every v5 job kind and state both projections parse with the frozen schemas; a create
// job shows as the old 'randomize' kind with the old result; a register result loses its per-year
// fields; a next_year job shows as `job: null`; the job view loses `electionId`; the limits keep
// exactly the v4 keys; `election` and `voting` describe the newest simulator election. The key
// order of both documents is the 0e245c0 one. Phase 5b: the v5 inputs are built through
// toStatusV5 from the v6 status (v5 is itself frozen; status-v5.test.ts covers that projection).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import {
  SimJobViewSchema,
  SimLimitsSchema,
  SimStatusSchema,
  SimStatusV3Schema,
  SimStatusV5Schema,
  SimStatusV6Schema,
  type SimJobKindV5,
  type SimJobResultV5,
  type SimJobViewV5,
  type SimStatusV5,
} from '@vs/shared';
import {
  toJobViewV4,
  toStatusV3,
  toStatusV4,
  toStatusV5,
  type SimIndexEntry,
} from '../src/index.js';
import { publicRequest, simRequest, startTestSim, type TestSim } from './helpers.js';

const AT = '2026-12-02T10:00:00.000Z';
const ELECTION = 'sim-20261202-100000';
const HASH = `${'H'.repeat(42)}A`;
const TEAMS = [
  { optionId: 'rivers', label: 'Owls' },
  { optionId: 'summit', label: 'Foxes' },
];

const RESULTS: Record<SimJobKindV5, SimJobResultV5> = {
  setup: { kind: 'setup', admin: true, registrars: 3 },
  create: {
    kind: 'create',
    electionId: ELECTION,
    title: 'Mock Election Night',
    year: 2027,
    includeOptional: [{ contestId: 'president', optionId: 'vale' }],
    teams: TEAMS,
    manifestHash: HASH,
    followers: { open: 5, total: 5 },
    closedPrevious: 1,
  },
  register: {
    kind: 'register',
    year: 2027,
    counties: [
      {
        countyId: 'pine',
        target: 3,
        enrolled: 3,
        registered: 2,
        renewed: 2,
        waiting: 1,
        failed: 0,
      },
    ],
  },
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
};

function job(kind: SimJobKindV5, state: SimJobViewV5['state']): SimJobViewV5 {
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
    electionId: kind === 'register' || kind === 'next_year' || kind === 'setup' ? null : ELECTION,
  };
}

const KINDS: readonly SimJobKindV5[] = [
  'setup',
  'create',
  'register',
  'vote',
  'close',
  'next_year',
];
const STATES: readonly SimJobViewV5['state'][] = ['running', 'succeeded', 'failed'];
const NEWEST: SimIndexEntry = {
  electionId: ELECTION,
  createdAt: AT,
  title: 'Mock Election Night',
  year: 2027,
  teams: TEAMS,
  includeOptional: [{ contestId: 'president', optionId: 'vale' }],
};
const V4_KEYS = [
  'format',
  'ready',
  'setup',
  'election',
  'voters',
  'job',
  'mode',
  'codesWaiting',
  'autoApprove',
  'access',
  'limits',
  'voting',
];
const V3_KEYS = V4_KEYS.slice(0, -1);

describe('toStatusV4 (the frozen v4 document from v5)', () => {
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

  const bases = (): SimStatusV5[] =>
    [local, pub].map((t) =>
      SimStatusV5Schema.parse(toStatusV5(SimStatusV6Schema.parse(t.sim.statusV6()))),
    );

  it('every v5 job kind and state projects onto valid v4 and v3 documents', () => {
    for (const base of bases()) {
      for (const kind of KINDS) {
        for (const state of STATES) {
          const v5: SimStatusV5 = {
            ...base,
            job: job(kind, state),
            elections: [
              {
                electionId: ELECTION,
                title: NEWEST.title,
                year: 2027,
                createdAt: AT,
                teams: TEAMS,
                voting: { counties: [{ countyId: 'pine', target: 2, voted: 1 }] },
              },
            ],
          };
          const label = `${base.mode} ${kind} ${state}`;
          SimStatusV5Schema.parse(v5);
          const raw4 = toStatusV4(v5, NEWEST);
          const raw3 = toStatusV3(raw4);
          // The 0e245c0 key order (zod's parse would reorder; the raw projection must not).
          assert.deepEqual(Object.keys(raw4), V4_KEYS, label);
          assert.deepEqual(Object.keys(raw3), V3_KEYS, label);
          const v4 = SimStatusSchema.parse(raw4);
          const v3 = SimStatusV3Schema.parse(raw3);
          assert.deepEqual(
            v4.election,
            { electionId: ELECTION, includeOptional: NEWEST.includeOptional, createdAt: AT },
            label,
          );
          assert.deepEqual(v4.voting, {
            electionId: ELECTION,
            counties: [{ countyId: 'pine', target: 2, voted: 1 }],
          });
          if (kind === 'next_year') {
            assert.equal(v4.job, null, label);
            assert.equal(v3.job, null, label);
            continue;
          }
          assert.ok(v4.job, label);
          assert.equal('electionId' in v4.job, false, label);
          assert.equal(v4.job.kind, kind === 'create' ? 'randomize' : kind, label);
          if (state === 'succeeded' && kind === 'create') {
            assert.deepEqual(v4.job.result, {
              kind: 'randomize',
              electionId: ELECTION,
              includeOptional: [{ contestId: 'president', optionId: 'vale' }],
              manifestHash: HASH,
              followers: { open: 5, total: 5 },
            });
          }
          if (state === 'succeeded' && kind === 'register') {
            assert.deepEqual(v4.job.result, {
              kind: 'register',
              counties: [{ countyId: 'pine', target: 3, enrolled: 3, waiting: 1, failed: 0 }],
            });
          }
          // Nothing from v5's new fields leaks into the frozen documents (names, teams, years).
          for (const text of [JSON.stringify(v4), JSON.stringify(v3)]) {
            assert.equal(text.includes('Owls'), false, label);
            assert.equal(text.includes('Mock Election'), false, label);
            assert.equal(text.includes('checkIns'), false, label);
          }
          // Everything else is carried over.
          assert.deepEqual(v4.setup, v5.setup, label);
          assert.equal(v4.codesWaiting, v5.codesWaiting, label);
          assert.deepEqual(v4.autoApprove, v5.autoApprove, label);
          assert.deepEqual(v4.access, v5.access, label);
          assert.deepEqual(
            v4.voters,
            v5.voters.map(({ registered: _r, ...rest }) => rest),
            label,
          );
        }
      }
    }
  });

  it('no simulator election: election and voting are null', () => {
    const v4 = SimStatusSchema.parse(toStatusV4(bases()[0]!, null));
    assert.equal(v4.election, null);
    assert.equal(v4.voting, null);
  });

  it('toJobViewV4 parses with the frozen job view schema (null only for next_year)', () => {
    assert.equal(toJobViewV4(null), null);
    for (const kind of KINDS) {
      for (const state of STATES) {
        const out = toJobViewV4(job(kind, state));
        if (kind === 'next_year') assert.equal(out, null);
        else SimJobViewSchema.parse(out);
      }
    }
  });

  it('keeps exactly the v4 limit keys; v5 has the new ones too', () => {
    const [localBase, pubBase] = bases();
    assert.equal(toStatusV4(localBase!, null).limits, null);
    const limits = toStatusV4(pubBase!, null).limits;
    assert.ok(limits);
    assert.deepEqual(Object.keys(limits), Object.keys(SimLimitsSchema.shape));
    assert.deepEqual(limits.votePerClient, { max: 8, windowS: 3600 });
    assert.deepEqual(pubBase!.limits?.nextYearPerClient, { max: 4, windowS: 3600 });
    assert.deepEqual(pubBase!.limits?.nextYearGlobal, { max: 4, windowS: 3600 });
  });

  it('GET /sim/status (v3), /sim/status/v4 and /sim/status/v5 over HTTP in both modes', async () => {
    for (const [t, req] of [
      [local, (p: string) => simRequest(local, { path: p })],
      [pub, (p: string) => publicRequest(pub, { path: p })],
    ] as const) {
      const v3 = (await req('/sim/status')).json() as Record<string, unknown>;
      const v4 = (await req('/sim/status/v4')).json() as Record<string, unknown>;
      const v5 = SimStatusV5Schema.parse((await req('/sim/status/v5')).json());
      SimStatusV3Schema.parse(v3);
      SimStatusSchema.parse(v4);
      assert.deepEqual(Object.keys(v3), V3_KEYS);
      assert.deepEqual(Object.keys(v4), V4_KEYS);
      assert.equal(v5.mode, t === local ? 'local' : 'public');
      assert.deepEqual(v5.year, { calendar: 2026, current: 2026, enabled: false, checkedAt: null });
      assert.equal(v5.checkInsWaiting, 0);
      // Strict on every side: no document parses as another version.
      assert.equal(SimStatusSchema.safeParse(v5).success, false);
      assert.equal(SimStatusV5Schema.safeParse(v4).success, false);
      assert.equal(SimStatusV3Schema.safeParse(v4).success, false);
    }
  });
});
