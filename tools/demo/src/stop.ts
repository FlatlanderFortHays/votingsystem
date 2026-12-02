// How the demo stops (Phase 4a spec 8.2 step 8; hosting spec 2.8): the signals it takes over and a
// bound on each shutdown step, so that a stop always finishes and always reports its exit code.
// systemd stops the hosted demo with SIGTERM to the main process (KillMode=mixed), which runs the
// same ordered shutdown: front proxy, simulator, tiers, PostgreSQL.

/**
 * Every signal that ends the demo through its ordered shutdown. SIGHUP is what a closing terminal
 * sends (macOS and Linux; on Windows, closing the console window): without a handler Node would
 * die at once and leave the PostgreSQL postmaster running, which treats SIGHUP as "reload".
 */
export const DEMO_STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP'] as const;

/** The longest the demo waits for PostgreSQL to stop (pg_ctl itself waits up to 60 s). */
export const PG_STOP_TIMEOUT_MS = 70_000;

/** Waits for `work`, but at most `ms`: 'done', or 'timeout' while it is still pending. A rejection
 *  passes through. */
export async function withTimeout(work: Promise<unknown>, ms: number): Promise<'done' | 'timeout'> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms);
    timer.unref();
  });
  try {
    return await Promise.race([work.then(() => 'done' as const), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** The postmaster's process id: the first line of postmaster.pid, or null. */
export function postmasterPidOf(fileText: string): number | null {
  const first = fileText.split(/\r?\n/, 1)[0]?.trim() ?? '';
  return /^[1-9]\d{0,9}$/.test(first) ? Number(first) : null;
}

/** What to tell someone whose PostgreSQL port is taken while demo-data/pg (host-data/pg) holds a
 *  postmaster.pid: another demo, or a PostgreSQL that a closed terminal left behind. */
export function leftoverPostgresHint(pid: number | null, command = 'npm run demo'): string[] {
  const which = pid === null ? 'the postgres process' : `postgres process ${pid}`;
  const posix = pid === null ? 'kill -INT <pid>' : `kill -INT ${pid}`;
  return [
    '[demo] another demo may be running: stop it first (Ctrl+C in its window).',
    `[demo] if no demo is running, its PostgreSQL was left running: stop ${which} ` +
      `(macOS/Linux: ${posix}, a clean shutdown; Windows: end postgres.exe in Task Manager), ` +
      `then run ${command} again.`,
  ];
}
