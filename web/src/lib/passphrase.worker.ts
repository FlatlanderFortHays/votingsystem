// The enrollment passphrase's Argon2id, off the main thread (DESIGN 15): one task in, progress
// messages (at most every 5 %), one result or { type: 'error' } out, then close(). Built by Vite as
// a separate same-origin /assets/*.js module (never a blob or inline worker: the CSP forbids them).
// No console, no storage: the passphrase lives only in this worker's memory until it closes, and
// the seed is zeroed inside @vs/crypto/passphrase before the result is posted.
import { runPassphraseTask, type PassphraseTask, type PassphraseTaskResult } from './passphrase.js';

export type PassphraseWorkerMessage =
  | { type: 'progress'; fraction: number }
  | { type: 'result'; result: PassphraseTaskResult }
  | { type: 'error' };

/** The part of DedicatedWorkerGlobalScope used here (the web tsconfig has DOM, not WebWorker). */
interface WorkerScope {
  onmessage: ((event: { data: PassphraseTask }) => void) | null;
  postMessage(message: PassphraseWorkerMessage): void;
  close(): void;
}

const scope = self as unknown as WorkerScope;
const PROGRESS_STEP = 0.05;

scope.onmessage = (event) => {
  scope.onmessage = null; // one task per worker
  let last = -1;
  const onProgress = (fraction: number) => {
    if (fraction - last < PROGRESS_STEP && fraction < 1) return;
    last = fraction;
    scope.postMessage({ type: 'progress', fraction });
  };
  runPassphraseTask(event.data, { mode: 'sync', onProgress })
    .then((result) => scope.postMessage({ type: 'result', result }))
    .catch(() => scope.postMessage({ type: 'error' }))
    .finally(() => scope.close());
};
