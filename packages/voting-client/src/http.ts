// One request to one tier. Every answer is validated; every failure becomes a TierCallError (or an
// AbortedError when the caller aborted). Nothing here logs or stores request or response data.
import type { VotingClientEnv } from './env.js';
import { AbortedError, TierCallError } from './errors.js';

export const DEFAULT_TIMEOUT_MS = 15_000;

/** Structural view of a zod schema: only safeParse is used. */
export interface ResponseSchema<T> {
  safeParse(v: unknown): { success: true; data: T } | { success: false };
}

/** Accepts any JSON answer (the caller validates it itself). */
export const ANY_JSON: ResponseSchema<unknown> = {
  safeParse: (v: unknown) => ({ success: true, data: v }),
};

export interface TierRequestSpec<T> {
  method: 'GET' | 'POST';
  path: string; // starts with '/', already URL-encoded
  body?: unknown; // POST: JSON.stringify(body)
  /** POST: these exact bytes instead of JSON.stringify(body) (a cast re-sends identical bytes). */
  rawBody?: string;
  token?: string;
  schema: ResponseSchema<T>;
  timeoutMs?: number; // default 15000
  signal?: AbortSignal;
}

const CODE_RE = /^[a-z0-9_]{1,64}$/;

// A function, so TypeScript does not narrow `aborted` across awaits.
function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseRetryAfterMs(header: string | null): number | null {
  if (header === null) return null;
  const t = header.trim();
  if (!/^\d{1,6}$/.test(t)) return null;
  return Number(t) * 1000;
}

export async function tierRequest<T>(
  env: VotingClientEnv,
  tierId: string,
  spec: TierRequestSpec<T>,
): Promise<T> {
  const { signal } = spec;
  if (aborted(signal)) throw new AbortedError();
  const url = `${env.tierUrl(tierId)}${spec.path}`;
  const headers: Record<string, string> = { accept: 'application/json', ...env.headers };
  // `cache` is in the DOM RequestInit but not in Node's (undici) type; the intersection keeps it
  // typed in both consumers (web: DOM lib; simulator, e2e: Node lib). Node's fetch ignores it.
  const init: RequestInit & { cache?: 'no-store' } = {
    method: spec.method,
    headers,
    cache: 'no-store',
    redirect: 'error',
  };
  if (spec.method === 'POST') {
    headers['content-type'] = 'application/json';
    init.body = spec.rawBody ?? JSON.stringify(spec.body ?? {});
  }
  if (spec.token !== undefined) headers.authorization = `Bearer ${spec.token}`;

  // Own controller + timer, linked to the caller's signal by hand (not the newer static
  // AbortSignal combinators, which older browsers lack).
  const controller = new AbortController();
  init.signal = controller.signal;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, spec.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const onAbort = (): void => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  const failure = (): Error => {
    if (aborted(signal)) return new AbortedError();
    if (timedOut) return new TierCallError(tierId, 'timeout', null, 'timeout');
    return new TierCallError(tierId, 'network', null, 'network_error');
  };

  try {
    let res: Response;
    try {
      res = await env.fetch(url, init);
    } catch {
      throw failure();
    }
    let text: string;
    try {
      text = await res.text();
    } catch {
      throw failure();
    }
    if (aborted(signal)) throw new AbortedError();
    let json: unknown = undefined;
    let jsonOk = false;
    try {
      json = text.length > 0 ? (JSON.parse(text) as unknown) : undefined;
      jsonOk = text.length > 0;
    } catch {
      jsonOk = false;
    }
    if (!res.ok) {
      const code =
        jsonOk && isRecord(json) && typeof json.error === 'string' && CODE_RE.test(json.error)
          ? json.error
          : `http_${res.status}`;
      throw new TierCallError(
        tierId,
        'http',
        res.status,
        code,
        parseRetryAfterMs(res.headers.get('retry-after')),
      );
    }
    if (!jsonOk) throw new TierCallError(tierId, 'bad_response', res.status, 'bad_response');
    const parsed = spec.schema.safeParse(json);
    if (!parsed.success) {
      throw new TierCallError(tierId, 'bad_response', res.status, 'bad_response');
    }
    return parsed.data;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
