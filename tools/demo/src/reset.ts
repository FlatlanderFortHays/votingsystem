// `npm run demo -- --reset [--yes]` (DESIGN 17; Phase 4a spec 4.13): the demo's local state is
// demo-data/ (database and passwords), sim-data/ (the simulator's accounts and voters) and the
// trustee folders of simulated elections, trustees/sim-*. Without --yes it only lists them. It
// never starts anything, refuses while demo-data/pg/postmaster.pid exists (a PostgreSQL may still
// be running on that data), resolves every target under the root, and never follows a symbolic
// link out of it: a link is removed as a link, a linked trustees/ folder is left alone.
// Hosted mode (`npm run host -- --reset [--yes]`, hosting spec 2.3) has exactly one target,
// host-data/ (it holds the database, sim-data/ and trustees/), blocked by host-data/pg/postmaster.pid.
import { lstat, readdir, rm, unlink } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import type { DemoPaths } from './paths.js';

export interface ResetTarget {
  path: string;
  relative: string; // for messages, with '/' separators
  kind: 'dir' | 'file' | 'symlink';
}

export interface ResetPlan {
  targets: ResetTarget[];
  /** Why the reset must not run (a postmaster.pid), or null. */
  blocked: string | null;
  notes: string[];
}

async function kindOf(path: string): Promise<ResetTarget['kind'] | null> {
  try {
    const s = await lstat(path);
    if (s.isSymbolicLink()) return 'symlink';
    return s.isDirectory() ? 'dir' : 'file';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function inside(root: string, path: string): boolean {
  const r = resolve(root);
  const p = resolve(path);
  return p.startsWith(r + sep);
}

/**
 * What --reset --yes would delete (existing targets only), and whether it may. `hosted` (default:
 * paths.mode === 'hosted') plans host-data/ alone.
 */
export async function planReset(
  paths: DemoPaths,
  options: { hosted?: boolean } = {},
): Promise<ResetPlan> {
  const hosted = options.hosted ?? paths.mode === 'hosted';
  const targets: ResetTarget[] = [];
  const notes: string[] = [];
  const add = async (path: string): Promise<void> => {
    if (!inside(paths.root, path)) {
      throw new Error(`refusing a reset target outside the repo: ${path}`);
    }
    const kind = await kindOf(path);
    if (kind === null) return;
    targets.push({ path, relative: relative(paths.root, path).split(sep).join('/'), kind });
  };
  await add(paths.demoData);
  if (hosted) return { targets, blocked: await blockedBy(paths), notes };
  await add(paths.simData);
  const trusteesKind = await kindOf(paths.trustees);
  if (trusteesKind === 'dir') {
    for (const name of (await readdir(paths.trustees)).sort()) {
      if (name.startsWith('sim-')) await add(join(paths.trustees, name));
    }
  } else if (trusteesKind === 'symlink') {
    notes.push('trustees/ is a symbolic link: its sim-* folders are left alone');
  }
  return { targets, blocked: await blockedBy(paths), notes };
}

async function blockedBy(paths: DemoPaths): Promise<string | null> {
  if ((await kindOf(paths.postmasterPid)) === null) return null;
  const pid = `${paths.dataName}/pg/postmaster.pid`;
  const stop =
    paths.mode === 'hosted'
      ? 'stop the running hosted demo first (Ctrl+C, or stop its service)'
      : 'stop the running demo first (Ctrl+C)';
  return `${pid} exists: ${stop}. If none is running, a previous run did not stop cleanly: make sure no postgres process is left, delete ${pid}, then reset again.`;
}

/** Deletes the plan's targets (a symbolic link as a link only). */
export async function applyReset(plan: ResetPlan): Promise<void> {
  if (plan.blocked !== null) throw new Error(plan.blocked);
  for (const t of plan.targets) {
    if (t.kind === 'symlink') await unlink(t.path);
    else await rm(t.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * The --reset command: lists the targets; deletes them only when confirmed (--yes). Exit code 0
 * after a confirmed reset (or nothing to delete), 1 when unconfirmed or blocked.
 */
export async function runResetCommand(
  paths: DemoPaths,
  confirmed: boolean,
  out: (line: string) => void,
): Promise<number> {
  const plan = await planReset(paths);
  for (const note of plan.notes) out(`[demo] note: ${note}`);
  if (plan.targets.length === 0) {
    out(
      paths.mode === 'hosted'
        ? '[demo] nothing to reset: no host-data/ here'
        : '[demo] nothing to reset: no demo-data/, sim-data/ or trustees/sim-* here',
    );
    return confirmed ? 0 : 1;
  }
  if (!confirmed) {
    out('[demo] --reset would delete:');
    for (const t of plan.targets) out(`[demo]   ${t.relative}${t.kind === 'dir' ? '/' : ''}`);
    if (plan.blocked !== null) out(`[demo] but it would refuse now: ${plan.blocked}`);
    out(`[demo] nothing was deleted; run ${paths.command} -- --reset --yes to delete them`);
    return 1;
  }
  if (plan.blocked !== null) {
    out(`[demo] refusing to reset: ${plan.blocked}`);
    return 1;
  }
  await applyReset(plan);
  for (const t of plan.targets) out(`[demo] deleted ${t.relative}${t.kind === 'dir' ? '/' : ''}`);
  return 0;
}
