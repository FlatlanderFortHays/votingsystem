// React wiring of lib/polling.ts (hosting spec 5.5): polls only while
// document.visibilityState === 'visible', at once when the tab becomes visible again.
import { useCallback, useEffect, useRef } from 'react';
import { createPoller, type PollOutcome, type Poller } from './lib/polling.js';

/**
 * Starts polling on mount and whenever `restartKey` changes; stops on unmount. `run` and `delay`
 * may change between renders (the newest ones are used). Returns `trigger`, which polls now.
 */
export function usePolling(
  run: (isCurrent: () => boolean) => Promise<PollOutcome>,
  delay: (lastOk: boolean, running: boolean) => number,
  restartKey: unknown = 0,
): () => void {
  const runRef = useRef(run);
  runRef.current = run;
  const delayRef = useRef(delay);
  delayRef.current = delay;
  const poller = useRef<Poller | null>(null);

  useEffect(() => {
    const p = createPoller<number>({
      run: (isCurrent) => runRef.current(isCurrent),
      delay: (ok, running) => delayRef.current(ok, running),
      isVisible: () => document.visibilityState === 'visible',
      setTimer: (fn, ms) => window.setTimeout(fn, ms),
      clearTimer: (h) => window.clearTimeout(h),
    });
    poller.current = p;
    const onVisibility = () => p.visibilityChanged();
    document.addEventListener('visibilitychange', onVisibility);
    p.start();
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      p.stop();
      if (poller.current === p) poller.current = null;
    };
  }, [restartKey]);

  return useCallback(() => poller.current?.trigger(), []);
}
