// Three literal GET /sim/status/v5 documents as the bd3c087 simulator served them (Phase 5a): what
// the deployed site parses with its strict SimStatusV5Schema. Phase 5b freezes v5: these must keep
// parsing, and the simulator's v6 -> v5 projection must produce documents of exactly this shape
// (a count or cheat job shows as `job: null`, the count and cheat limits are left out).

const K = 'A'.repeat(43);
const T0 = '2027-01-02T00:00:00.000Z';
const T1 = '2027-01-02T00:05:00.000Z';
const E = 'sim-20270102-000000';
const rate = (max: number, windowS: number) => ({ max, windowS });

/** The v5 limits exactly as the bd3c087 simulator served them in public mode. */
export const LIMITS_V5_BD3C087 = {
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
  checkInPerClient: rate(30, 600),
  recoveryPerClient: rate(10, 600),
  nextYearPerClient: rate(2, 3600),
  nextYearGlobal: rate(4, 3600),
};

const teams = [
  { optionId: 'team-a', label: 'Red Team' },
  { optionId: 'team-b', label: 'Blue Team' },
];
const setup = {
  admin: true,
  registrars: [
    { countyId: 'pine', ready: true },
    { countyId: 'cedar', ready: true },
    { countyId: 'harbor', ready: true },
  ],
};
const voters = [
  { countyId: 'pine', defaultTarget: 3, simulated: 3, enrolled: 3, registered: 3 },
  { countyId: 'cedar', defaultTarget: 3, simulated: 3, enrolled: 3, registered: 2 },
  { countyId: 'harbor', defaultTarget: 3, simulated: 0, enrolled: 0, registered: 0 },
];
const access = { available: true, registrarGrants: 2, adminGrants: 1, remaining: 497 };

/** Local mode (`npm run demo`), idle: no job since start, auto-approve waiting for setup. */
export const STATUS_V5_LOCAL_IDLE = {
  format: 'vs-sim-status/v5',
  mode: 'local',
  ready: false,
  setup: { admin: false, registrars: setup.registrars.map((r) => ({ ...r, ready: false })) },
  year: { calendar: 2027, current: 2027, enabled: true, checkedAt: null },
  elections: [],
  voters: voters.map((v) => ({ ...v, simulated: 0, enrolled: 0, registered: 0 })),
  job: null,
  codesWaiting: 0,
  checkInsWaiting: 0,
  autoApprove: {
    enabled: true,
    state: 'waiting_for_setup',
    lastPass: null,
    totals: { passes: 0, approved: 0, codesIssued: 0 },
  },
  access: { available: true, registrarGrants: 0, adminGrants: 0, remaining: 500 },
  limits: null,
};

/** Public mode (`npm run host`) with a running create job (its election id not known yet). */
export const STATUS_V5_PUBLIC_CREATE_RUNNING = {
  format: 'vs-sim-status/v5',
  mode: 'public',
  ready: true,
  setup,
  year: { calendar: 2027, current: 2027, enabled: true, checkedAt: T0 },
  elections: [
    {
      electionId: 'sim-20270101-120000',
      title: '2027 Presidential Election',
      year: 2027,
      createdAt: '2027-01-01T12:00:00.000Z',
      teams,
      voting: {
        counties: [
          { countyId: 'pine', target: 2, voted: 2 },
          { countyId: 'cedar', target: 2, voted: 1 },
        ],
      },
    },
  ],
  voters,
  job: {
    jobId: '0b7c6f1e-3a2d-4c5b-8e9f-1a2b3c4d5e6f',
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
  },
  codesWaiting: 1,
  checkInsWaiting: 2,
  autoApprove: {
    enabled: true,
    state: 'on',
    lastPass: {
      finishedAt: T0,
      countiesChecked: 3,
      countiesSkipped: 0,
      approved: 1,
      codesIssued: 1,
      problem: null,
    },
    totals: { passes: 40, approved: 3, codesIssued: 2 },
  },
  access,
  limits: LIMITS_V5_BD3C087,
};

/** Public mode with a finished next_year job (the demo moved to 2028; one election was closed). */
export const STATUS_V5_PUBLIC_NEXT_YEAR_DONE = {
  format: 'vs-sim-status/v5',
  mode: 'public',
  ready: true,
  setup,
  year: { calendar: 2027, current: 2028, enabled: true, checkedAt: T1 },
  elections: [
    {
      electionId: E,
      title: 'Spring vote',
      year: 2027,
      createdAt: T0,
      teams,
      voting: null,
    },
  ],
  voters,
  job: {
    jobId: '1c8d7f2e-4b3e-4d6c-9f0a-2b3c4d5e6f70',
    kind: 'next_year',
    state: 'succeeded',
    startedAt: T0,
    finishedAt: T1,
    step: 'Done',
    done: 19,
    total: 19,
    error: null,
    result: {
      kind: 'next_year',
      year: 2028,
      closedElections: 1,
      followers: { current: 18, total: 18 },
    },
    electionId: null,
  },
  codesWaiting: 0,
  checkInsWaiting: 0,
  autoApprove: {
    enabled: true,
    state: 'on',
    lastPass: null,
    totals: { passes: 41, approved: 3, codesIssued: 2 },
  },
  access,
  limits: LIMITS_V5_BD3C087,
};

/** A manifest hash, for tests that extend these documents. */
export const FIXTURE_HASH = K;
