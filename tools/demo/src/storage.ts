// The hosted demo's storage guard (review F2). Every route of the open public demo is rate-limited,
// but several tables are append-only by design (application_events, enrollment_codes, sessions,
// the boards), so a patient visitor can still make host-data/ grow without end. This guard is the
// backstop that keeps storage bounded: once host-data/ holds more than maxDataBytes, or its file
// system has less than minFreeBytes free, the front proxy refuses every POST (503 storage_full)
// and /healthz says degraded, until the operator resets the demo. Reading the site keeps working,
// and the server's other services keep their disk.
import { lstat, readdir, statfs } from 'node:fs/promises';
import { join } from 'node:path';

export interface StorageLimits {
  /** Refuse writes when the file system holding the data folder has less free than this. */
  minFreeBytes: number;
  /** Refuse writes when the data folder holds more than this. */
  maxDataBytes: number;
}

const GIB = 1024 ** 3;

/** The hosted defaults: about 1.5 GB is normal (19 databases and PostgreSQL's WAL). */
export const HOSTED_STORAGE_LIMITS: StorageLimits = Object.freeze({
  minFreeBytes: 1 * GIB,
  maxDataBytes: 6 * GIB,
});

export const STORAGE_CHECK_INTERVAL_MS = 60_000;

export interface StorageMeasure {
  freeBytes: number;
  dataBytes: number;
}

/** Total size of the regular files under `dir` (symbolic links are not followed). */
export async function folderBytes(dir: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    // A file PostgreSQL removed meanwhile, or a folder this user cannot read: skip it.
    if (['ENOENT', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      return 0;
    }
    throw error;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      total += await folderBytes(path);
    } else if (entry.isFile()) {
      try {
        total += (await lstat(path)).size;
      } catch {
        // removed between readdir and lstat
      }
    }
  }
  return total;
}

/** Free bytes (for this unprivileged user) on the file system of `dir`, and the folder's size. */
export async function measureStorage(dir: string): Promise<StorageMeasure> {
  const fs = await statfs(dir);
  return { freeBytes: fs.bavail * fs.bsize, dataBytes: await folderBytes(dir) };
}

export function storageIsLow(m: StorageMeasure, limits: StorageLimits): boolean {
  return m.freeBytes < limits.minFreeBytes || m.dataBytes > limits.maxDataBytes;
}

const mib = (n: number): number => Math.floor(n / 1024 ** 2);

export interface StorageGuard {
  /** The last check's verdict (false until the first check finished). */
  low(): boolean;
  /** One check now; resolves to the new verdict. A failed measurement keeps the last verdict. */
  check(): Promise<boolean>;
  stop(): void;
}

export function startStorageGuard(o: {
  dir: string;
  /** The data folder's name in log lines (e.g. 'host-data'). */
  name: string;
  /** The reset command named in the log line. */
  resetCommand: string;
  limits?: StorageLimits;
  intervalMs?: number; // 0: no background checks (tests)
  log: (line: string) => void;
  measure?: (dir: string) => Promise<StorageMeasure>;
}): StorageGuard {
  const limits = o.limits ?? HOSTED_STORAGE_LIMITS;
  const measure = o.measure ?? measureStorage;
  let low = false;
  let failedOnce = false;
  let running: Promise<boolean> | null = null;
  const check = (): Promise<boolean> => {
    running ??= (async () => {
      try {
        const m = await measure(o.dir);
        failedOnce = false;
        const next = storageIsLow(m, limits);
        if (next !== low) {
          o.log(
            next
              ? `[demo] storage low: ${mib(m.freeBytes)} MiB free, ${o.name} holds ${mib(m.dataBytes)} MiB ` +
                  `(limits: ${mib(limits.minFreeBytes)} MiB free, ${mib(limits.maxDataBytes)} MiB); ` +
                  `every POST is refused until a reset (${o.resetCommand})`
              : `[demo] storage ok again: ${mib(m.freeBytes)} MiB free, ${o.name} holds ${mib(m.dataBytes)} MiB`,
          );
        }
        low = next;
      } catch (error) {
        if (!failedOnce) {
          const code = (error as NodeJS.ErrnoException).code ?? 'error';
          o.log(`[demo] warning: could not measure ${o.name} (${code}); keeping the last verdict`);
        }
        failedOnce = true;
      }
      return low;
    })().finally(() => {
      running = null;
    });
    return running;
  };
  const interval = o.intervalMs ?? STORAGE_CHECK_INTERVAL_MS;
  const timer = interval > 0 ? setInterval(() => void check(), interval) : null;
  timer?.unref();
  return {
    low: () => low,
    check,
    stop: () => {
      if (timer !== null) clearInterval(timer);
    },
  };
}
