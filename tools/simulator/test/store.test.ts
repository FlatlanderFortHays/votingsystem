// sim-data (Phase 4a spec 4.12): atomic writes, 0700/0600 modes (off win32), zod validation on
// load without echoing contents, and the instance check that keeps sim-data from one demo
// database from being used against another. Phase 4b: the votes files (voting keys are secrets:
// 0600 in a 0700 votes/<electionId>/ folder), their validation, deleteElection removing them, and
// the v4 status's voting summary read from them.
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { SimStatusSchema } from '@vs/shared';
import { PERSISTED_PASSKEY_FORMAT } from '@vs/virtual-authenticator';
import {
  SIM_ELECTION_FORMAT,
  SIM_GRANTS_FILE_FORMAT,
  SIM_VOTES_FORMAT,
  SimDataError,
  SimStore,
  writeJsonAtomic,
  type SimVoter,
  type SimVotesFile,
} from '../src/index.js';
import { simRequest, startTestSim, tempRoot, type TempRoot } from './helpers.js';

const isWin = process.platform === 'win32';
const NOW = new Date('2026-12-01T12:00:00.000Z');

const credential = {
  format: PERSISTED_PASSKEY_FORMAT,
  credentialId: 'A'.repeat(43),
  rpId: 'localhost',
  userHandle: 'B'.repeat(43),
  publicKeyCose: 'C'.repeat(103),
  signCount: 0,
  secretKey: 'S3cretS3cretS3cretS3cretS3cretS3cretS3cretA',
} as const;

function voter(k: number, status: SimVoter['status'] = 'submitted'): SimVoter {
  return {
    k,
    identityIndex: 70 + k,
    applicationId: `00000000-0000-4000-8000-${String(k).padStart(12, '0')}`,
    statusToken: 'T0kenT0kenT0kenT0kenT0kenT0kenT0kenT0kenT0A',
    status,
    reason: null,
    credential: status === 'enrolled' ? { ...credential } : null,
    updatedAt: NOW.toISOString(),
  };
}

describe('SimStore', () => {
  let dirs: TempRoot;
  let store: SimStore;
  before(async () => {
    dirs = await tempRoot();
    store = new SimStore(dirs.dataDir);
  });
  after(async () => {
    await dirs?.remove();
  });

  it('creates sim-data, voters/ and elections/ private (0700 off win32)', async () => {
    await store.ensureDirs();
    for (const d of [dirs.dataDir, join(dirs.dataDir, 'voters'), join(dirs.dataDir, 'elections')]) {
      const s = await stat(d);
      assert.ok(s.isDirectory());
      if (!isWin) assert.equal(s.mode & 0o777, 0o700, d);
    }
  });

  it('openState creates state.json once and refuses another instance (sim_data_mismatch)', async () => {
    const state = await store.openState('instance-1', NOW);
    assert.equal(state.instanceId, 'instance-1');
    assert.equal(state.admin, null);
    const again = await store.openState('instance-1', new Date());
    assert.equal(again.createdAt, NOW.toISOString());
    await assert.rejects(store.openState('instance-2', NOW), (error: unknown) => {
      assert.ok(error instanceof SimDataError);
      assert.equal(error.code, 'sim_data_mismatch');
      assert.match(error.message, /--reset --yes/);
      return true;
    });
  });

  it('writes voters and elections atomically, 0600 off win32, leaving no temp files', async () => {
    await store.writeVoters('pine', [voter(1, 'enrolled'), voter(0)]);
    const back = await store.readVoters('pine');
    assert.deepEqual(
      back?.voters.map((v) => v.k),
      [0, 1],
    );
    await store.writeElection({
      format: SIM_ELECTION_FORMAT,
      electionId: 'sim-20261201-120000',
      createdAt: NOW.toISOString(),
      includeOptional: [],
      contests: [{ contestId: 'president', national: { a: 50, b: 50 }, counties: {} }],
    });
    assert.equal((await store.listElections())[0]?.electionId, 'sim-20261201-120000');
    // Many concurrent writes to one file: serialised, the last one wins, no temp file left.
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        store.writeVoters(
          'cedar',
          Array.from({ length: i + 1 }, (_x, k) => voter(k)),
        ),
      ),
    );
    assert.equal((await store.readVoters('cedar'))?.voters.length, 20);
    for (const sub of ['', 'voters', 'elections']) {
      const names = await readdir(join(dirs.dataDir, sub));
      assert.deepEqual(
        names.filter((n) => n.endsWith('.tmp')),
        [],
        sub,
      );
      if (!isWin) {
        for (const n of names) {
          const s = await stat(join(dirs.dataDir, sub, n));
          if (s.isFile()) assert.equal(s.mode & 0o777, 0o600, `${sub}/${n}`);
        }
      }
    }
  });

  it('grants.json holds counts only; deleteElection removes one popularity file', async () => {
    assert.equal(await store.readGrants(), null);
    await store.writeGrants({ format: SIM_GRANTS_FILE_FORMAT, registrar: { pine: 2 }, admin: 1 });
    assert.deepEqual(await store.readGrants(), {
      format: SIM_GRANTS_FILE_FORMAT,
      registrar: { pine: 2 },
      admin: 1,
    });
    if (!isWin) assert.equal((await stat(store.grantsPath)).mode & 0o777, 0o600);
    // Anything but counts is refused, on write and on read.
    assert.throws(() =>
      store.writeGrants({
        format: SIM_GRANTS_FILE_FORMAT,
        registrar: {},
        admin: 1,
        code: 'K7M2-QX9P-4RTV',
      } as never),
    );
    await writeFile(store.grantsPath, '{"format":"vs-sim-grants/v1","registrar":{},"admin":1.5}');
    await assert.rejects(store.readGrants(), { code: 'sim_data_invalid' });

    for (const id of ['sim-20261201-130000', 'sim-20261201-140000']) {
      await store.writeElection({
        format: SIM_ELECTION_FORMAT,
        electionId: id,
        createdAt: NOW.toISOString(),
        includeOptional: [],
        contests: [],
      });
    }
    await store.deleteElection('sim-20261201-130000');
    assert.equal(await store.readElection('sim-20261201-130000'), null);
    assert.ok(await store.readElection('sim-20261201-140000'));
    await store.deleteElection('sim-20261201-130000'); // already gone: fine
    assert.throws(() => store.electionPath('../state'));
  });

  it('writeJsonAtomic creates its temp file exclusively and replaces the target', async () => {
    const path = join(dirs.root, 'atomic.json');
    await writeJsonAtomic(path, { a: 1 });
    await writeJsonAtomic(path, { a: 2 });
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { a: 2 });
    if (!isWin) assert.equal((await stat(path)).mode & 0o777, 0o600);
  });

  it('an invalid file is sim_data_invalid naming the path and fields only', async () => {
    const path = store.votersPath('harbor');
    const secretish = 'S3cretS3cretS3cretS3cretS3cretS3cretS3cretA';
    await writeFile(
      path,
      `{"format":"vs-sim-voters/v1","countyId":"harbor","voters":[{"secretKey":"${secretish}"}]}`,
    );
    await assert.rejects(store.readVoters('harbor'), (error: unknown) => {
      assert.ok(error instanceof SimDataError);
      assert.equal(error.code, 'sim_data_invalid');
      assert.ok(error.message.includes(path));
      assert.equal(error.message.includes(secretish), false);
      return true;
    });
    await writeFile(path, `{"broken": "${secretish}`);
    await assert.rejects(store.readVoters('harbor'), (error: unknown) => {
      assert.ok(error instanceof SimDataError);
      assert.match(error.message, /not valid JSON/);
      assert.equal(error.message.includes(secretish), false);
      return true;
    });
    // A file for another county under this county's name is refused too.
    await store.writeVoters('pine', [voter(0)]);
    await writeFile(path, await readFile(store.votersPath('pine'), 'utf8'));
    await assert.rejects(store.readVoters('harbor'), { code: 'sim_data_invalid' });
    // The voter record rules: identityIndex = 70 + k; a credential exactly when enrolled.
    await writeFile(
      path,
      JSON.stringify({
        format: 'vs-sim-voters/v1',
        countyId: 'harbor',
        voters: [{ ...voter(0), identityIndex: 3 }],
      }),
    );
    await assert.rejects(store.readVoters('harbor'), /identityIndex/);
  });
});

const ELECTION = 'sim-20261201-120000';
const TC = `${'D'.repeat(42)}A`;

function votesFile(countyId: string, patch: Partial<SimVotesFile> = {}): SimVotesFile {
  return {
    format: SIM_VOTES_FORMAT,
    electionId: ELECTION,
    countyId,
    turnoutPct: 70,
    voters: [
      {
        k: 2,
        state: 'voted',
        votingKey: { ...credential, credentialId: 'V'.repeat(43) },
        seq: 1,
        tc: TC,
        failure: null,
        updatedAt: NOW.toISOString(),
      },
      {
        k: 0,
        state: 'key_created',
        votingKey: { ...credential, credentialId: 'W'.repeat(43) },
        seq: null,
        tc: null,
        failure: null,
        updatedAt: NOW.toISOString(),
      },
      {
        k: 1,
        state: 'failed',
        votingKey: null,
        seq: null,
        tc: null,
        failure: 'roster_not_stored',
        updatedAt: NOW.toISOString(),
      },
      {
        k: 3,
        state: 'selected',
        votingKey: null,
        seq: null,
        tc: null,
        failure: null,
        updatedAt: NOW.toISOString(),
      },
    ],
    tally: { president: { 'team-a': 1 } },
    untallied: 0,
    ...patch,
  };
}

describe('SimStore votes files', () => {
  let dirs: TempRoot;
  let store: SimStore;
  before(async () => {
    dirs = await tempRoot();
    store = new SimStore(dirs.dataDir);
    await store.ensureDirs();
  });
  after(async () => {
    await dirs?.remove();
  });

  it('reads a votes file written before `untallied` existed as untallied 0', async () => {
    const election = 'sim-20261130-080000'; // its own folder: the other tests list ELECTION's
    await store.writeVotes(votesFile('cedar', { electionId: election, untallied: 2 }));
    assert.equal((await store.readVotes(election, 'cedar'))?.untallied, 2);
    const path = store.votesPath(election, 'cedar');
    const old = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    delete old.untallied;
    await writeFile(path, JSON.stringify(old));
    assert.equal((await store.readVotes(election, 'cedar'))?.untallied, 0);
  });

  it('round-trips a votes file (voters sorted by k), 0600 in a 0700 folder off win32', async () => {
    assert.equal(await store.readVotes(ELECTION, 'pine'), null);
    await store.writeVotes(votesFile('pine'));
    const back = await store.readVotes(ELECTION, 'pine');
    assert.ok(back);
    assert.deepEqual(
      back.voters.map((v) => [v.k, v.state]),
      [
        [0, 'key_created'],
        [1, 'failed'],
        [2, 'voted'],
        [3, 'selected'],
      ],
    );
    assert.deepEqual(back.tally, { president: { 'team-a': 1 } });
    assert.equal(back.turnoutPct, 70);
    const path = store.votesPath(ELECTION, 'pine');
    assert.equal(path, join(dirs.dataDir, 'votes', ELECTION, 'pine.json'));
    if (!isWin) {
      assert.equal((await stat(path)).mode & 0o777, 0o600);
      assert.equal((await stat(join(dirs.dataDir, 'votes'))).mode & 0o777, 0o700);
      assert.equal((await stat(store.votesDir(ELECTION))).mode & 0o777, 0o700);
    }
    // Concurrent writes are serialised in call order: the last snapshot wins, no temp file.
    await Promise.all(
      [55, 60, 65, 70, 75, 80].map((turnoutPct) =>
        store.writeVotes(votesFile('pine', { turnoutPct })),
      ),
    );
    assert.equal((await store.readVotes(ELECTION, 'pine'))?.turnoutPct, 80);
    const names = await readdir(store.votesDir(ELECTION));
    assert.deepEqual(names, ['pine.json']);
    // Ids are validated before any path is built.
    assert.throws(() => store.votesPath('../x', 'pine'));
    assert.throws(() => store.votesPath(ELECTION, '../pine'));
  });

  it('refuses invalid votes files on write and on read without echoing a secret', async () => {
    const bad: [string, Partial<SimVotesFile>][] = [
      ['turnout below 55', { turnoutPct: 54.9 }],
      ['turnout above 85', { turnoutPct: 85.1 }],
      [
        'voted without a tc',
        {
          voters: [{ ...votesFile('pine').voters[0]!, seq: null, tc: null }],
        },
      ],
      [
        'key_created without a key',
        {
          voters: [{ ...votesFile('pine').voters[1]!, votingKey: null }],
        },
      ],
      [
        'failed without a code',
        {
          voters: [{ ...votesFile('pine').voters[2]!, failure: null }],
        },
      ],
      [
        'a bad failure code',
        {
          voters: [{ ...votesFile('pine').voters[2]!, failure: 'Not A Code' }],
        },
      ],
      [
        'a duplicate voter',
        {
          voters: [votesFile('pine').voters[3]!, votesFile('pine').voters[3]!],
        },
      ],
      [
        'a choice field',
        {
          voters: [{ ...votesFile('pine').voters[0]!, choice: 'team-a' } as never],
        },
      ],
    ];
    for (const [label, patch] of bad) {
      await assert.rejects(store.writeVotes(votesFile('cedar', patch)), label);
    }
    const path = store.votesPath(ELECTION, 'harbor');
    const secret = credential.secretKey;
    await store.writeVotes(votesFile('harbor'));
    const text = await readFile(path, 'utf8');
    await writeFile(path, text.replace('"turnoutPct": 70', '"turnoutPct": 99'));
    await assert.rejects(store.readVotes(ELECTION, 'harbor'), (error: unknown) => {
      assert.ok(error instanceof SimDataError);
      assert.equal(error.code, 'sim_data_invalid');
      assert.ok(error.message.includes(path));
      assert.match(error.message, /turnoutPct/);
      assert.equal(error.message.includes(secret), false);
      return true;
    });
    await writeFile(path, `{"secretKey": "${secret}`);
    await assert.rejects(store.readVotes(ELECTION, 'harbor'), (error: unknown) => {
      assert.ok(error instanceof SimDataError);
      assert.match(error.message, /not valid JSON/);
      assert.equal(error.message.includes(secret), false);
      return true;
    });
    // Another county's file under this county's name.
    await writeFile(path, await readFile(store.votesPath(ELECTION, 'pine'), 'utf8'));
    await assert.rejects(store.readVotes(ELECTION, 'harbor'), { code: 'sim_data_invalid' });
  });

  it('deleteElection removes the popularity file and the votes folder', async () => {
    const other = 'sim-20261201-130000';
    for (const id of [ELECTION, other]) {
      await store.writeElection({
        format: SIM_ELECTION_FORMAT,
        electionId: id,
        createdAt: NOW.toISOString(),
        includeOptional: [],
        contests: [],
      });
    }
    await store.writeVotes(votesFile('pine', { electionId: other }));
    await store.writeVotes(votesFile('pine'));
    await store.deleteElection(other);
    assert.equal(await store.readElection(other), null);
    await assert.rejects(stat(store.votesDir(other)), { code: 'ENOENT' });
    // The other election's votes are untouched.
    assert.ok(await store.readVotes(ELECTION, 'pine'));
    await store.deleteElection(other); // already gone: fine
  });
});

describe('the simulator and its sim-data', () => {
  it('status shows the voters and newest election already in sim-data', async () => {
    const dirs = await tempRoot();
    try {
      const store = new SimStore(dirs.dataDir);
      await store.openState('test-instance', NOW);
      await store.writeVoters('pine', [voter(0, 'enrolled'), voter(1), voter(2, 'enrolled')]);
      for (const [id, at] of [
        ['sim-20261130-100000', '2026-11-30T10:00:00.000Z'],
        ['sim-20261201-090000', '2026-12-01T09:00:00.000Z'],
      ] as const) {
        await store.writeElection({
          format: SIM_ELECTION_FORMAT,
          electionId: id,
          createdAt: at,
          includeOptional: [{ contestId: 'president', optionId: 'vale' }],
          contests: [],
        });
      }
      // Simulate voting's files of the newest election: the v4 status shows counts only.
      await store.writeVotes(votesFile('pine', { electionId: 'sim-20261201-090000' }));
      await store.writeVotes(
        votesFile('harbor', { electionId: 'sim-20261201-090000', voters: [], tally: {} }),
      );
      await store.writeVotes(votesFile('cedar', { electionId: 'sim-20261130-100000' }));
      const t = await startTestSim({}, dirs);
      try {
        const status = SimStatusSchema.parse(
          (await simRequest(t, { path: '/sim/status/v4' })).json(),
        );
        assert.deepEqual(status.voting, {
          electionId: 'sim-20261201-090000',
          counties: [
            { countyId: 'pine', target: 4, voted: 1 },
            { countyId: 'harbor', target: 0, voted: 0 },
          ],
        });
        assert.deepEqual(status.voters[0], {
          countyId: 'pine',
          defaultTarget: 3,
          simulated: 3,
          enrolled: 2,
        });
        assert.deepEqual(status.election, {
          electionId: 'sim-20261201-090000',
          includeOptional: [{ contestId: 'president', optionId: 'vale' }],
          createdAt: '2026-12-01T09:00:00.000Z',
        });
        // The status never carries anything from the voter or votes files but counts.
        for (const path of ['/sim/status', '/sim/status/v4']) {
          const text = (await simRequest(t, { path })).body;
          assert.equal(text.includes('T0kenT0ken'), false, path);
          assert.equal(text.includes('S3cret'), false, path);
          assert.equal(text.includes(TC), false, path);
          assert.equal(text.includes('VVVVVVVV'), false, path);
          assert.equal(text.includes('team-a'), false, path);
        }
      } finally {
        await t.close();
      }
    } finally {
      await dirs.remove();
    }
  });

  it('sim-data of another demo database: status stays empty and setup fails sim_data_mismatch', async () => {
    const dirs = await tempRoot();
    try {
      const store = new SimStore(dirs.dataDir);
      await store.openState('another-instance', NOW);
      await store.writeVoters('pine', [voter(0, 'enrolled')]);
      const t = await startTestSim(
        { bootstrap: { admin: async () => 'X', registrar: async () => 'X' } },
        dirs,
      );
      try {
        assert.equal(t.sim.status().voters[0]?.simulated, 0);
        const view = await t.sim.setup();
        assert.equal(view.error?.code, 'sim_data_mismatch');
        assert.match(view.error?.message ?? '', /npm run demo -- --reset --yes/);
        assert.ok(t.logs.some((l) => l.includes('sim_data_mismatch')));
      } finally {
        await t.close();
      }
    } finally {
      await dirs.remove();
    }
  });

  it('an invalid state.json fails setup with sim_data_invalid', async () => {
    const dirs = await tempRoot();
    try {
      await mkdir(dirs.dataDir, { recursive: true });
      await writeFile(join(dirs.dataDir, 'state.json'), '{"format":"vs-sim-state/v1"}');
      const t = await startTestSim(
        { bootstrap: { admin: async () => 'X', registrar: async () => 'X' } },
        dirs,
      );
      try {
        const view = await t.sim.setup();
        assert.equal(view.error?.code, 'sim_data_invalid');
        assert.match(view.error?.message ?? '', /state\.json/);
      } finally {
        await t.close();
      }
    } finally {
      await dirs.remove();
    }
  });
});
