// sim-data (Phase 4a spec 4.12): atomic writes, 0700/0600 modes (off win32), zod validation on
// load without echoing contents, and the instance check that keeps sim-data from one demo
// database from being used against another.
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { SimStatusSchema } from '@vs/shared';
import { PERSISTED_PASSKEY_FORMAT } from '@vs/virtual-authenticator';
import {
  SIM_ELECTION_FORMAT,
  SIM_GRANTS_FILE_FORMAT,
  SimDataError,
  SimStore,
  writeJsonAtomic,
  type SimVoter,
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
      const t = await startTestSim({}, dirs);
      try {
        const status = SimStatusSchema.parse((await simRequest(t, { path: '/sim/status' })).json());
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
        // The status never carries anything from the voter files but counts.
        const text = JSON.stringify(status);
        assert.equal(text.includes('T0kenT0ken'), false);
        assert.equal(text.includes('S3cret'), false);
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
