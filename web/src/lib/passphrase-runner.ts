// Browser glue for the passphrase tasks (DESIGN 15): runs lib/passphrase.ts in a Web Worker so the
// page stays responsive during Argon2id, and terminates the worker after every task. If this
// browser has no Worker, the worker cannot be created, or it fails before answering, the task runs
// on the main thread instead with argon2idAsync, which yields every 10 ms (after one yield first,
// so the "Checking your passphrase…" status renders). Nothing here stores or logs anything.
import { randomBytes } from '@vs/crypto';
import { PASSPHRASE_SALT_BYTES, type PassphraseKey, type PassphraseProof } from '@vs/shared';
import { runPassphraseTask, type PassphraseTask, type PassphraseTaskResult } from './passphrase.js';
import type { PassphraseWorkerMessage } from './passphrase.worker.js';

export const PASSPHRASE_WORKER_TIMEOUT_MS = 60_000;

/** The worker ran out of time (it was terminated). */
export class PassphraseTimeoutError extends Error {
  constructor() {
    super('Checking the passphrase took too long in this browser. Try again.');
    this.name = 'PassphraseTimeoutError';
  }
}

async function onMainThread(
  task: PassphraseTask,
  onProgress: (fraction: number) => void,
): Promise<PassphraseTaskResult> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  return runPassphraseTask(task, { mode: 'async', onProgress });
}

export function runPassphraseTaskOffThread(
  task: PassphraseTask,
  onProgress: (fraction: number) => void,
): Promise<PassphraseTaskResult> {
  let worker: Worker;
  try {
    if (typeof Worker === 'undefined') return onMainThread(task, onProgress);
    worker = new Worker(new URL('./passphrase.worker.ts', import.meta.url), { type: 'module' });
  } catch {
    return onMainThread(task, onProgress);
  }
  return new Promise<PassphraseTaskResult>((resolve, reject) => {
    let settled = false;
    const finish = () => {
      settled = true;
      window.clearTimeout(timer);
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    };
    const fallBack = () => {
      if (settled) return;
      finish();
      onMainThread(task, onProgress).then(resolve, reject);
    };
    const timer = window.setTimeout(() => {
      if (settled) return;
      finish();
      reject(new PassphraseTimeoutError());
    }, PASSPHRASE_WORKER_TIMEOUT_MS);
    worker.onmessage = (event: MessageEvent<PassphraseWorkerMessage>) => {
      const m = event.data;
      if (m.type === 'progress') {
        if (!settled) onProgress(m.fraction);
        return;
      }
      if (m.type === 'result') {
        if (settled) return;
        finish();
        resolve(m.result);
        return;
      }
      fallBack();
    };
    worker.onerror = (event) => {
      event.preventDefault();
      fallBack();
    };
    worker.postMessage(task);
  });
}

/** The enrollment prover the pages pass to enrollWithCode: the 'prove' task off the main thread. */
export async function provePassphraseOffThread(
  task: Extract<PassphraseTask, { kind: 'prove' }>,
  onProgress: (fraction: number) => void,
): Promise<PassphraseProof> {
  const result = await runPassphraseTaskOffThread(task, onProgress);
  if (result.kind !== 'prove') throw new Error('unexpected passphrase task result');
  return result.proof;
}

/** The registration key: a fresh 16-byte salt, the 'register' task off the main thread. */
export async function makePassphraseKeyOffThread(
  passphrase: string,
  onProgress: (fraction: number) => void,
): Promise<PassphraseKey> {
  const result = await runPassphraseTaskOffThread(
    { kind: 'register', passphrase, salt: randomBytes(PASSPHRASE_SALT_BYTES) },
    onProgress,
  );
  if (result.kind !== 'register') throw new Error('unexpected passphrase task result');
  return result.passphraseKey;
}
