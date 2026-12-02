// `npm run demo -- --reset [--yes]` (Phase 4a spec 4.13, 8.3): without --yes nothing is deleted;
// with it exactly demo-data/, sim-data/ and trustees/sim-* go (trustees/other stays); a
// postmaster.pid blocks it; a symbolic link is removed as a link and never followed.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { demoPaths, hostedPaths, type DemoPaths } from '../src/paths.js';
import { planReset, runResetCommand } from '../src/reset.js';

const exists = async (p: string): Promise<boolean> => {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
};

describe('demo --reset', () => {
  let root: string;
  let outside: string;
  let paths: DemoPaths;
  let lines: string[];
  const out = (l: string): void => {
    lines.push(l);
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'vs-demo-reset-'));
    outside = await mkdtemp(join(tmpdir(), 'vs-demo-outside-'));
    paths = demoPaths(root);
    lines = [];
    await mkdir(join(paths.pgDir), { recursive: true });
    await writeFile(join(paths.pgDir, 'PG_VERSION'), '18');
    await writeFile(paths.secretsFile, '{}');
    await mkdir(join(paths.simData, 'voters'), { recursive: true });
    await writeFile(join(paths.simData, 'state.json'), '{}');
    for (const d of ['sim-20261201-100000', 'sim-20261201-100000-2', 'other', 'demo-2026']) {
      await mkdir(join(paths.trustees, d), { recursive: true });
      await writeFile(join(paths.trustees, d, 'federal.share.json'), '{}');
    }
    await mkdir(paths.keys, { recursive: true });
    await writeFile(join(paths.keys, 'federal.key'), '{}');
    await writeFile(join(outside, 'precious.txt'), 'keep me');
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  it('--reset without --yes lists the targets, deletes nothing and exits 1', async () => {
    assert.equal(await runResetCommand(paths, false, out), 1);
    const text = lines.join('\n');
    for (const t of [
      'demo-data/',
      'sim-data/',
      'trustees/sim-20261201-100000/',
      'trustees/sim-20261201-100000-2/',
    ]) {
      assert.ok(text.includes(t), t);
    }
    assert.equal(text.includes('trustees/other'), false);
    assert.match(text, /nothing was deleted/);
    for (const p of [paths.demoData, paths.simData, join(paths.trustees, 'sim-20261201-100000')]) {
      assert.ok(await exists(p), p);
    }
  });

  it('--reset --yes deletes exactly demo-data/, sim-data/ and trustees/sim-*', async () => {
    assert.equal(await runResetCommand(paths, true, out), 0);
    assert.equal(await exists(paths.demoData), false);
    assert.equal(await exists(paths.simData), false);
    assert.deepEqual((await readdir(paths.trustees)).sort(), ['demo-2026', 'other']);
    assert.ok(await exists(join(paths.keys, 'federal.key')));
    // Nothing left to do: a second confirmed reset is fine.
    lines = [];
    assert.equal(await runResetCommand(paths, true, out), 0);
    assert.match(lines.join('\n'), /nothing to reset/);
  });

  it('refuses while demo-data/pg/postmaster.pid exists', async () => {
    await writeFile(paths.postmasterPid, '12345\n');
    const plan = await planReset(paths);
    assert.ok(plan.blocked);
    assert.equal(await runResetCommand(paths, true, out), 1);
    assert.match(lines.join('\n'), /refusing to reset: .*postmaster\.pid/);
    assert.ok(await exists(paths.demoData));
    assert.ok(await exists(paths.simData));
    assert.ok(await exists(join(paths.trustees, 'sim-20261201-100000')));
  });

  it('removes a symbolic link as a link and never what it points to', async (t) => {
    await rm(paths.simData, { recursive: true, force: true });
    try {
      await symlink(outside, paths.simData, 'junction');
    } catch {
      t.skip('this system does not allow creating links here');
      return;
    }
    const plan = await planReset(paths);
    const sim = plan.targets.find((x) => x.relative === 'sim-data');
    assert.equal(sim?.kind, 'symlink');
    assert.equal(await runResetCommand(paths, true, out), 0);
    assert.equal(await exists(paths.simData), false);
    assert.ok(await exists(join(outside, 'precious.txt')), 'the link target is untouched');
  });

  it('leaves a linked trustees/ folder alone', async (t) => {
    await rm(paths.trustees, { recursive: true, force: true });
    await mkdir(join(outside, 'sim-x'), { recursive: true });
    try {
      await symlink(outside, paths.trustees, 'junction');
    } catch {
      t.skip('this system does not allow creating links here');
      return;
    }
    const plan = await planReset(paths);
    assert.deepEqual(
      plan.targets.map((x) => x.relative),
      ['demo-data', 'sim-data'],
    );
    assert.equal(plan.notes.length, 1);
    assert.equal(await runResetCommand(paths, true, out), 0);
    assert.ok(await exists(join(outside, 'sim-x')));
  });
});

describe('host --reset (hosting spec 2.3)', () => {
  let root: string;
  let paths: DemoPaths;
  let lines: string[];
  const out = (l: string): void => {
    lines.push(l);
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'vs-host-reset-'));
    paths = hostedPaths(root);
    lines = [];
    await mkdir(paths.pgDir, { recursive: true });
    await writeFile(join(paths.pgDir, 'PG_VERSION'), '18');
    await writeFile(paths.secretsFile, '{}');
    await mkdir(join(paths.simData, 'voters'), { recursive: true });
    await mkdir(join(paths.trustees, 'sim-20261201-100000'), { recursive: true });
    // The dev demo's state and the shared keys must survive a hosted reset.
    const dev = demoPaths(root);
    await mkdir(dev.demoData, { recursive: true });
    await mkdir(dev.simData, { recursive: true });
    await mkdir(join(dev.trustees, 'sim-x'), { recursive: true });
    await mkdir(paths.keys, { recursive: true });
    await writeFile(join(paths.keys, 'federal.key'), '{}');
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('plans exactly one target, host-data/ (it holds sim-data/ and trustees/)', async () => {
    const plan = await planReset(paths, { hosted: true });
    assert.deepEqual(
      plan.targets.map((t) => [t.relative, t.kind]),
      [['host-data', 'dir']],
    );
    assert.equal(plan.blocked, null);
    // paths.mode selects the same plan without the option.
    assert.deepEqual(await planReset(paths), plan);
  });

  it('--reset lists host-data/ and names npm run host; --yes deletes only host-data/', async () => {
    assert.equal(await runResetCommand(paths, false, out), 1);
    const text = lines.join('\n');
    assert.ok(text.includes('host-data/'));
    assert.ok(text.includes('npm run host -- --reset --yes'));
    assert.equal(text.includes('demo-data'), false);
    assert.equal(await runResetCommand(paths, true, out), 0);
    assert.equal(await exists(paths.demoData), false);
    const dev = demoPaths(root);
    for (const p of [dev.demoData, dev.simData, join(dev.trustees, 'sim-x')]) {
      assert.ok(await exists(p), p);
    }
    assert.ok(await exists(join(paths.keys, 'federal.key')));
    lines = [];
    assert.equal(await runResetCommand(paths, true, out), 0);
    assert.match(lines.join('\n'), /nothing to reset: no host-data\//);
  });

  it('is blocked by host-data/pg/postmaster.pid', async () => {
    await writeFile(paths.postmasterPid, '12345\n');
    const plan = await planReset(paths, { hosted: true });
    assert.match(plan.blocked ?? '', /^host-data\/pg\/postmaster\.pid exists/);
    assert.equal(await runResetCommand(paths, true, out), 1);
    assert.match(lines.join('\n'), /refusing to reset: host-data\/pg\/postmaster\.pid/);
    assert.ok(await exists(paths.demoData));
  });
});
