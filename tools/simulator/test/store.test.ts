// sim-data (Phase 4a spec 4.12): atomic writes, 0700/0600 modes (off win32), zod validation on
// load without echoing contents, and the instance check that keeps sim-data from one demo
// database from being used against another. Phase 4b: the votes files (voting keys are secrets:
// 0600 in a 0700 votes/<electionId>/ folder), their validation, deleteElection removing them, and
// the v4 status's voting summary read from them. Phase 5a (spec 7.7): voters v2 (registrations per
// year, one passkey across years) with v1 files converted; election files v2 (name, year, teams)
// with v1 files read against the template; the elections index (built from the files when
// missing, capped at 100, never pruned).
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { SimStatusSchema, SimStatusV5Schema } from '@vs/shared';
import { PERSISTED_PASSKEY_FORMAT } from '@vs/virtual-authenticator';
import {
  SIM_ELECTION_FORMAT,
  SIM_ELECTION_V1_FORMAT,
  SIM_GRANTS_FILE_FORMAT,
  SIM_VOTERS_V1_FORMAT,
  SIM_VOTES_FORMAT,
  SimDataError,
  SimStore,
  writeJsonAtomic,
  type SimElectionFile,
  type SimRegistration,
  type SimVoter,
  type SimVotesFile,
} from '../src/index.js';
import { putRegistration } from '../src/store.js';
import { fixtureConfig, simRequest, startTestSim, tempRoot, type TempRoot } from './helpers.js';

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

const TOKEN = 'T0kenT0kenT0kenT0kenT0kenT0kenT0kenT0kenT0A';

function registration(
  k: number,
  year = 2026,
  status: SimRegistration['status'] = 'submitted',
): SimRegistration {
  return {
    year,
    applicationId: `00000000-0000-4000-8000-${String(year).padStart(4, '0')}${String(k).padStart(8, '0')}`,
    statusToken: TOKEN,
    status,
    reason: null,
    updatedAt: NOW.toISOString(),
  };
}

/** A v2 voter; 'enrolled' = registered for 2026 with a passkey (the v1 word, for brevity). */
function voter(k: number, status: SimRegistration['status'] | 'enrolled' = 'submitted'): SimVoter {
  return {
    k,
    identityIndex: 70 + k,
    credential: status === 'enrolled' ? { ...credential } : null,
    registrations: [registration(k, 2026, status === 'enrolled' ? 'registered' : status)],
  };
}

/** A v1 voter record as Phase 4b wrote it. */
function voterV1(k: number, status: string): Record<string, unknown> {
  return {
    k,
    identityIndex: 70 + k,
    applicationId: `00000000-0000-4000-8000-${String(k).padStart(12, '0')}`,
    statusToken: TOKEN,
    status,
    reason: null,
    credential: status === 'enrolled' ? { ...credential } : null,
    updatedAt: NOW.toISOString(),
  };
}

function election(electionId: string, createdAt = NOW.toISOString()): SimElectionFile {
  return {
    format: SIM_ELECTION_FORMAT,
    electionId,
    createdAt,
    title: '2026 Presidential Election',
    year: 2026,
    teams: [
      { optionId: 'rivers', label: 'Team A' },
      { optionId: 'summit', label: 'Team B' },
    ],
    includeOptional: [],
    contests: [],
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
      ...election('sim-20261201-120000'),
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
      await store.writeElection(election(id));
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
    // The voter record rules: identityIndex = 70 + k; one registration per year, ascending.
    await writeFile(
      path,
      JSON.stringify({
        format: 'vs-sim-voters/v2',
        countyId: 'harbor',
        voters: [{ ...voter(0), identityIndex: 3 }],
      }),
    );
    await assert.rejects(store.readVoters('harbor'), /identityIndex/);
    for (const registrations of [
      [registration(0, 2027), registration(0, 2026)],
      [registration(0, 2026), registration(0, 2026)],
      [],
    ]) {
      await writeFile(
        path,
        JSON.stringify({
          format: 'vs-sim-voters/v2',
          countyId: 'harbor',
          voters: [{ ...voter(0), registrations }],
        }),
      );
      await assert.rejects(store.readVoters('harbor'), /registrations/);
    }
    // A v1 file keeps its own rules (a credential exactly when enrolled).
    await writeFile(
      path,
      JSON.stringify({
        format: SIM_VOTERS_V1_FORMAT,
        countyId: 'harbor',
        voters: [{ ...voterV1(0, 'registered'), credential: { ...credential } }],
      }),
    );
    await assert.rejects(store.readVoters('harbor'), /credential/);
  });

  it('reads a v1 voters file as v2 (one 2026 registration; enrolled -> registered) and writes v2', async () => {
    const path = store.votersPath('aspen');
    await writeFile(
      path,
      JSON.stringify({
        format: SIM_VOTERS_V1_FORMAT,
        countyId: 'aspen',
        voters: [voterV1(0, 'enrolled'), voterV1(1, 'pending_federal'), voterV1(2, 'failed')],
      }),
    );
    const file = await store.readVoters('aspen');
    assert.ok(file);
    assert.equal(file.format, 'vs-sim-voters/v2');
    const [a, b, c] = file.voters;
    assert.deepEqual(a?.credential, credential);
    assert.deepEqual(a?.registrations, [
      {
        year: 2026,
        applicationId: '00000000-0000-4000-8000-000000000000',
        statusToken: TOKEN,
        status: 'registered',
        reason: null,
        updatedAt: NOW.toISOString(),
      },
    ]);
    assert.equal(b?.registrations[0]?.status, 'pending_federal');
    assert.equal(b?.credential, null);
    assert.equal(c?.registrations[0]?.status, 'failed');
    // Written back as v2 on the next write (a renewal adds a 2027 registration, same passkey).
    putRegistration(a!, registration(0, 2027, 'registered'));
    await store.writeVoters('aspen', file.voters);
    const raw = JSON.parse(await readFile(path, 'utf8')) as { format: string };
    assert.equal(raw.format, 'vs-sim-voters/v2');
    const again = await store.readVoters('aspen');
    assert.deepEqual(
      again?.voters[0]?.registrations.map((r) => [r.year, r.status]),
      [
        [2026, 'registered'],
        [2027, 'registered'],
      ],
    );
    assert.deepEqual(again?.voters[0]?.credential, credential);
  });

  it('round-trips a passphrase seed; a v2 file without one loads unchanged; a bad seed is refused', async () => {
    await store.ensureDirs();
    const path = store.votersPath('birch');
    // A v2 file written before the passphrase: no seed field at all.
    const old = { format: 'vs-sim-voters/v2', countyId: 'birch', voters: [voter(0), voter(1)] };
    await writeFile(path, JSON.stringify(old));
    const loaded = await store.readVoters('birch');
    assert.deepEqual(loaded?.voters, old.voters);
    assert.equal(loaded?.voters[0]?.passphraseSeed, undefined);
    // A seed added to one voter is written and read back; the other keeps none.
    const seed = Buffer.alloc(32, 7).toString('base64url');
    const withSeed = { ...voter(0), passphraseSeed: seed };
    await store.writeVoters('birch', [withSeed, voter(1)]);
    const back = await store.readVoters('birch');
    assert.equal(back?.format, 'vs-sim-voters/v2');
    assert.equal(back?.voters[0]?.passphraseSeed, seed);
    assert.equal(back?.voters[1]?.passphraseSeed, undefined);
    assert.equal('passphraseSeed' in (back?.voters[1] ?? {}), false);
    if (!isWin) assert.equal((await stat(path)).mode & 0o777, 0o600);
    // Not 32 bytes: refused without echoing it.
    const short = Buffer.alloc(31, 9).toString('base64url');
    await writeFile(
      path,
      JSON.stringify({ ...old, voters: [{ ...voter(0), passphraseSeed: short }] }),
    );
    await assert.rejects(store.readVoters('birch'), (error: unknown) => {
      assert.ok(error instanceof SimDataError);
      assert.equal(error.code, 'sim_data_invalid');
      assert.match(error.message, /passphraseSeed/);
      assert.equal(error.message.includes(short), false);
      return true;
    });
  });

  it('putRegistration keeps one registration per year, ascending, at most 20 (newest kept)', () => {
    const v = voter(0);
    for (let year = 2027; year <= 2050; year++) putRegistration(v, registration(0, year));
    putRegistration(v, registration(0, 2040, 'registered')); // replaces that year's
    assert.equal(v.registrations.length, 20);
    assert.equal(v.registrations[0]?.year, 2031);
    assert.equal(v.registrations.at(-1)?.year, 2050);
    assert.equal(v.registrations.find((r) => r.year === 2040)?.status, 'registered');
    const years = v.registrations.map((r) => r.year);
    assert.deepEqual(
      years,
      [...years].sort((x, y) => x - y),
    );
  });

  it('reads a v1 election file with the template name, year 2026 and the template labels', async () => {
    const cfg = fixtureConfig();
    const withTemplate = new SimStore(dirs.dataDir, cfg.ballotTemplate);
    const id = 'sim-20261101-100000';
    await writeFile(
      store.electionPath(id),
      JSON.stringify({
        format: SIM_ELECTION_V1_FORMAT,
        electionId: id,
        createdAt: NOW.toISOString(),
        includeOptional: [{ contestId: 'president', optionId: 'vale' }],
        contests: [{ contestId: 'president', national: { rivers: 60, summit: 40 }, counties: {} }],
      }),
    );
    const file = await withTemplate.readElection(id);
    assert.ok(file);
    assert.equal(file.format, SIM_ELECTION_FORMAT);
    assert.equal(file.title, cfg.ballotTemplate.title);
    assert.equal(file.year, 2026);
    const president = cfg.ballotTemplate.contests[0]!;
    assert.deepEqual(
      file.teams,
      president.options.map((o) => ({ optionId: o.optionId, label: o.label })),
    );
    // Without the template (some tests): a placeholder name and the popularity's option ids.
    const bare = await store.readElection(id);
    assert.equal(bare?.title, 'Simulated election');
    assert.deepEqual(
      bare?.teams.map((t) => t.optionId),
      ['rivers', 'summit'],
    );
  });
});

describe('SimStore elections index', () => {
  it('is built from the election files when missing, newest first, and written then', async () => {
    const dirs = await tempRoot();
    try {
      const store = new SimStore(dirs.dataDir, fixtureConfig().ballotTemplate);
      await store.ensureDirs();
      assert.deepEqual(await store.loadIndex(), []);
      assert.equal(await store.readIndex(), null); // nothing to index: nothing written
      await store.writeElection(election('sim-20261101-100000', '2026-11-01T10:00:00.000Z'));
      await store.writeElection(election('sim-20261102-100000', '2026-11-02T10:00:00.000Z'));
      const built = await store.loadIndex();
      assert.deepEqual(
        built.map((e) => e.electionId),
        ['sim-20261102-100000', 'sim-20261101-100000'],
      );
      assert.deepEqual(built[0], {
        electionId: 'sim-20261102-100000',
        createdAt: '2026-11-02T10:00:00.000Z',
        title: '2026 Presidential Election',
        year: 2026,
        teams: election('x').teams,
        includeOptional: [],
      });
      assert.ok(await store.readIndex());
      // Never pruned: deleting an election's files keeps its index entry.
      await store.deleteElection('sim-20261101-100000');
      assert.equal((await store.loadIndex()).length, 2);
      // Never holds popularity, tokens or keys.
      const text = await readFile(store.indexPath, 'utf8');
      assert.equal(text.includes('national'), false);
    } finally {
      await dirs.remove();
    }
  });

  it('is capped at 100 entries (newest kept) and holds one entry per election', async () => {
    const dirs = await tempRoot();
    try {
      const store = new SimStore(dirs.dataDir);
      await store.ensureDirs();
      const entries = Array.from({ length: 120 }, (_, i) => {
        const at = new Date(NOW.getTime() + i * 60_000);
        const id = `sim-20261201-${String(i).padStart(6, '0')}`;
        const { format: _f, contests: _c, ...entry } = election(id, at.toISOString());
        return entry;
      });
      await store.writeIndex([...entries, entries[119]!]);
      const index = await store.loadIndex();
      assert.equal(index.length, 100);
      assert.equal(index[0]?.electionId, 'sim-20261201-000119');
      assert.equal(index.at(-1)?.electionId, 'sim-20261201-000020');
      // An invalid index is sim_data_invalid (never echoed).
      await writeFile(store.indexPath, '{"format":"vs-sim-elections-index/v1","elections":[{}]}');
      await assert.rejects(store.loadIndex(), { code: 'sim_data_invalid' });
    } finally {
      await dirs.remove();
    }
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
    for (const id of [ELECTION, other]) await store.writeElection(election(id));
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
          ...election(id, at),
          includeOptional: [{ contestId: 'president', optionId: 'vale' }],
        });
      }
      // Simulate voting's files of the newest election: the v4 status shows counts only.
      await store.writeVotes(votesFile('pine', { electionId: 'sim-20261201-090000' }));
      await store.writeVotes(
        votesFile('harbor', { electionId: 'sim-20261201-090000', voters: [], tally: {} }),
      );
      await store.writeVotes(votesFile('cedar', { electionId: 'sim-20261130-100000' }));
      const t = await startTestSim({ now: () => NOW }, dirs);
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
        // v5: every election with its name, year and teams; the voting counts; registered for the
        // current year (the clock is in 2026: the 2026 registrations count).
        const v5 = SimStatusV5Schema.parse(
          (await simRequest(t, { path: '/sim/status/v5' })).json(),
        );
        assert.deepEqual(
          v5.elections.map((e) => [e.electionId, e.year, e.voting === null]),
          [
            ['sim-20261201-090000', 2026, false],
            ['sim-20261130-100000', 2026, false],
          ],
        );
        assert.deepEqual(v5.elections[0]?.voting, {
          counties: [
            { countyId: 'pine', target: 4, voted: 1 },
            { countyId: 'harbor', target: 0, voted: 0 },
          ],
        });
        assert.deepEqual(v5.voters[0], {
          countyId: 'pine',
          defaultTarget: 3,
          simulated: 3,
          enrolled: 2,
          registered: 2,
        });
        // The status never carries anything from the voter or votes files but counts.
        for (const path of ['/sim/status', '/sim/status/v4', '/sim/status/v5']) {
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

// Phase 5b (spec 8.7): sim-data/cheats/<id>.json and counts/<id>.json (0600 in 0700 folders off
// win32), the 10-per-election cap, deleteElection removing them, and the caches loaded at startup
// (the status shows the cheats without their client tag, and the count summary).
describe('SimStore cheats and count files', () => {
  const E = 'sim-20261203-100000';
  const cheat = (i: number) => ({
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    method: 'stuff' as const,
    tierId: 'pine',
    countyId: 'pine',
    optionId: 'rivers',
    requested: 5,
    affected: 5,
    at: NOW.toISOString(),
    clientTag: i % 2 === 0 ? 'local' : '0a1b2c3d',
  });
  const summary = {
    finishedAt: NOW.toISOString(),
    basisHash: `${'B'.repeat(42)}A`,
    certified: true,
    refusals: [],
    simulated: [{ countyId: 'pine', simulated: 3, untallied: 1 }],
  };

  it('appends cheats up to 10 per election, 0600 off win32; the 11th is sim_data_invalid', async () => {
    const dirs = await tempRoot();
    try {
      const store = new SimStore(dirs.dataDir);
      assert.deepEqual(await store.readCheats(E), []);
      for (let i = 1; i <= 10; i++) {
        const list = await store.appendCheat(E, cheat(i));
        assert.equal(list.length, i);
      }
      await assert.rejects(store.appendCheat(E, cheat(11)), (e: Error) => {
        assert.ok(e instanceof SimDataError);
        assert.equal(e.code, 'sim_data_invalid');
        return true;
      });
      const read = await store.readCheats(E);
      assert.equal(read.length, 10);
      assert.deepEqual(read[0], cheat(1));
      if (!isWin) {
        assert.equal((await stat(store.cheatsPath(E))).mode & 0o777, 0o600);
        assert.equal((await stat(join(dirs.dataDir, 'cheats'))).mode & 0o777, 0o700);
      }
      // Concurrent appends are queued: none is lost.
      const other = 'sim-20261203-110000';
      await Promise.all([1, 2, 3].map((i) => store.appendCheat(other, cheat(i))));
      assert.equal((await store.readCheats(other)).length, 3);
    } finally {
      await dirs.remove();
    }
  });

  it('round-trips a count summary; deleteElection keeps the cheats and count files (F5)', async () => {
    const dirs = await tempRoot();
    try {
      const store = new SimStore(dirs.dataDir);
      assert.equal(await store.readCount(E), null);
      await store.writeCount(E, summary);
      assert.deepEqual(await store.readCount(E), summary);
      if (!isWin) assert.equal((await stat(store.countPath(E))).mode & 0o777, 0o600);
      await store.appendCheat(E, cheat(1));
      await store.deleteElection(E);
      // Kept: the databases still hold what the cheats did, and the cap must not start over.
      assert.deepEqual(await store.readCount(E), summary);
      assert.equal((await store.readCheats(E)).length, 1);
      await store.deleteElection(E); // already gone: fine
      await rm(store.cheatsPath(E));
      // An invalid file names the path and fields only.
      await mkdir(join(dirs.dataDir, 'cheats'), { recursive: true });
      await writeFile(
        store.cheatsPath(E),
        JSON.stringify({ format: 'vs-sim-cheats/v1', electionId: E, cheats: [{ secret: 'x' }] }),
      );
      await assert.rejects(store.readCheats(E), (e: Error) => {
        assert.ok(e instanceof SimDataError);
        assert.equal(e.message.includes('"x"'), false);
        assert.match(e.message, /cheats/);
        return true;
      });
    } finally {
      await dirs.remove();
    }
  });

  it('the caches are loaded at startup: v6 shows the cheats (no client tag) and the count', async () => {
    const dirs = await tempRoot();
    try {
      const store = new SimStore(dirs.dataDir);
      await store.openState('test-instance', NOW);
      await store.writeIndex([
        {
          electionId: E,
          createdAt: NOW.toISOString(),
          title: 'Mock Election',
          year: 2026,
          teams: [
            { optionId: 'rivers', label: 'Owls' },
            { optionId: 'summit', label: 'Foxes' },
          ],
          includeOptional: [],
        },
      ]);
      await store.appendCheat(E, cheat(1));
      await store.writeCount(E, summary);
      await store.flush();
      const t = await startTestSim({ now: () => NOW }, dirs);
      try {
        const v6 = t.sim.statusV6();
        const e = v6.elections[0];
        assert.ok(e);
        const { id: _id, clientTag: _tag, ...view } = cheat(1);
        assert.deepEqual(e.cheats, [view]);
        assert.deepEqual(e.count, summary);
        assert.equal(JSON.stringify(v6).includes('clientTag'), false);
        // v5 has neither.
        const v5 = SimStatusV5Schema.parse(t.sim.statusV5());
        assert.equal('cheats' in (v5.elections[0] ?? {}), false);
        assert.equal('count' in (v5.elections[0] ?? {}), false);
      } finally {
        await t.close();
      }
    } finally {
      await dirs.remove();
    }
  });
});
