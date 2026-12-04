// The simulator's v6 status (GET /sim/status/v6, Phase 5b), polled while the page is visible: every
// second while a job runs, every 5 s when idle, every 10 s after a failure. A 429 keeps the last
// status on screen with a pause; any other failure clears it until the simulator answers again.
import { useMemo, useRef, useState } from 'react';
import type { SimStatusV6 } from '@vs/shared';
import { useApp } from './app-context.js';
import {
  afterStatusFailure,
  createSimClient,
  jobRunning,
  simPollDelay,
  type SimClient,
} from './lib/sim.js';
import { usePolling } from './use-polling.js';

export interface SimStatusState {
  client: SimClient;
  status: SimStatusV6 | null;
  /** True after a failed poll that left nothing on screen. */
  failed: boolean;
  /** What the last failed poll threw (statusFailureNotice turns it into words). */
  failure: unknown;
  /** Seconds of a 429 pause while the last status stays shown. */
  paused: number | null;
  /** Poll now (after starting a job). */
  pollNow: () => void;
}

export function useSimStatus(): SimStatusState {
  const { target } = useApp();
  const client = useMemo(() => createSimClient({ target }), [target]);
  const [status, setStatus] = useState<SimStatusV6 | null>(null);
  const [failed, setFailed] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const [paused, setPaused] = useState<number | null>(null);
  const shown = useRef<SimStatusV6 | null>(null);

  const pollNow = usePolling(
    async (isCurrent) => {
      if (!client.available) return { ok: false, running: false };
      try {
        const s = await client.status();
        if (isCurrent()) {
          shown.current = s;
          setStatus(s);
          setFailed(false);
          setPaused(null);
        }
        return { ok: true, running: jobRunning(s) };
      } catch (err) {
        if (isCurrent()) {
          const next = afterStatusFailure(shown.current, err);
          shown.current = next.status;
          setStatus(next.status);
          setPaused(next.pausedSeconds);
          setFailed(next.status === null);
          setFailure(err);
        }
        return { ok: false, running: false };
      }
    },
    (ok, running) => simPollDelay({ ok, running }),
    client,
  );

  return { client, status, failed, failure, paused, pollNow };
}
