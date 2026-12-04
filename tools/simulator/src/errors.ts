// Job failure codes (Phase 4a spec 4.11). A job ends failed with exactly one SimError; its message
// names tiers, files, fields and error codes only, never a body, a code, a token or PII.

export type SimErrorCode =
  | 'setup_failed'
  | 'bootstrap_unavailable'
  | 'sim_data_mismatch'
  | 'sim_data_invalid'
  | 'tier_unreachable'
  | 'tier_error'
  | 'trustee_keygen_failed'
  | 'manifest_refused'
  | 'election_limit' // federal already holds ELECTION_LIMIT elections (hosting spec 4.6)
  | 'no_open_election' // Simulate voting / Close voting: no simulator election is OPEN
  | 'voting_failed' // Simulate voting: every voter it processed failed
  // Phase 5a
  | 'year_changed' // Simulate registration: the demo moved to another year during the run
  | 'demo_year_disabled' // Start next year: DEMO_YEAR_ENABLED is off at federal
  | 'demo_year_not_next' // Start next year: the requested year is not the current year + 1
  | 'demo_year_limit' // Start next year: more than DEMO_YEAR_MAX_AHEAD years past the calendar
  | 'election_open' // Start next year: federal still lists an OPEN election
  | 'interrupted'
  | 'internal';

export class SimJobError extends Error {
  readonly code: SimErrorCode;

  constructor(code: SimErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'SimJobError';
  }
}

/** The job was aborted (the simulator is closing). */
export class InterruptedError extends SimJobError {
  constructor() {
    super('interrupted', 'the simulator stopped while the job was running');
    this.name = 'InterruptedError';
  }
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new InterruptedError();
}

/** setTimeout as a promise that rejects with InterruptedError when `signal` aborts. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new InterruptedError());
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new InterruptedError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
