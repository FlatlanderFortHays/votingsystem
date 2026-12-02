// The simulator's HTTP client for the tiers' public APIs (DESIGN 20; Phase 4a spec 7.1): the same
// requests a browser sends, nothing more. Every answer is parsed with the shared zod schema.
// Timeouts per request; redirects refused; network errors, 429 (honouring retry-after, capped at
// 10 s) and 503 retried with backoff (500 ms * 2^n, at most 5 tries). A request that creates
// something (`once`) is never repeated once it may have reached the tier, and the job's abort does
// not cut it off mid-flight: otherwise a lost answer leaves a record at the tier the simulator
// knows nothing of (an orphan application, a passkey it never saved). Errors carry the tier id,
// the HTTP status and the tier's error code, never a request or answer body.
import type { z } from 'zod';
import { ErrorBodySchema } from '@vs/shared';
import { InterruptedError, sleep } from './errors.js';

export const MAX_TRIES = 5;
export const BACKOFF_BASE_MS = 500;
export const MAX_RETRY_AFTER_MS = 10_000;
/** TierError.errorCode of a `once` request whose answer never came: it may have been applied. */
export const NO_ANSWER = 'no_answer';

/** A failed tier call. `tier_unreachable`: no HTTP answer after every try (network, timeout). */
export class TierError extends Error {
  readonly code: 'tier_unreachable' | 'tier_error';
  readonly tierId: string;
  readonly status: number | null;
  readonly errorCode: string | null; // the tier's `error` field
  /** A 429's retry-after (ms, capped at MAX_RETRY_AFTER_MS), else null. */
  readonly retryAfterMs: number | null;

  constructor(
    code: 'tier_unreachable' | 'tier_error',
    tierId: string,
    status: number | null,
    errorCode: string | null,
    retryAfterMs: number | null = null,
  ) {
    const what =
      code === 'tier_unreachable'
        ? errorCode === NO_ANSWER
          ? `${tierId} did not answer a request it may have applied`
          : `${tierId} could not be reached`
        : `${tierId} answered ${status ?? '?'}${errorCode !== null ? ` ${errorCode}` : ''}`;
    super(what);
    this.name = 'TierError';
    this.retryAfterMs = retryAfterMs;
    this.code = code;
    this.tierId = tierId;
    this.status = status;
    this.errorCode = errorCode;
  }
}

export interface TierCall<T> {
  method: 'GET' | 'POST';
  path: string;
  body?: unknown; // POST only; default {}
  token?: string; // Authorization: Bearer
  schema: z.ZodType<T>;
  /**
   * The request creates or changes something and must not run twice: it is retried only when the
   * connection was refused (so it never left), and the job's abort signal does not cancel it once
   * sent (the per-request timeout still does). A timeout or a lost answer throws
   * tier_unreachable with errorCode NO_ANSWER. A 429/503 answer is still retried: the tier
   * refused it before doing anything.
   */
  once?: boolean;
  /** At most this many tries (default MAX_TRIES). An interactive request (POST /sim/my-code)
   *  passes 1: it must not sit through the job retry backoff (hosting spec 4.3). */
  maxTries?: number;
  /** This request's timeout instead of the client's (hosting spec 4.3: 5 s). */
  timeoutMs?: number;
  /**
   * Public mode, on behalf of one visitor (POST /sim/my-code): that visitor's validated address,
   * sent as cf-connecting-ip, so the tier counts the request against the visitor's own budget
   * instead of the simulator's local one (review F4).
   */
  clientIp?: string;
}

export interface TierClient {
  call<T>(tierId: string, request: TierCall<T>, signal: AbortSignal): Promise<T>;
}

export interface TierClientOptions {
  baseUrl: (tierId: string) => string;
  timeoutMs: number;
  /** Origin sent with every request, as the website would (the dev web origin). */
  origin: string;
  fetch?: typeof fetch;
  /** Backoff base; tests shorten it. */
  backoffBaseMs?: number;
}

const ERROR_CODE_RE = /^[a-z0-9_]{1,64}$/;

/** Connection errors that mean the request never reached the tier (undici puts the system error,
 *  or an AggregateError of them, in `cause`). */
const NOT_SENT_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

export function neverSent(error: unknown): boolean {
  const cause = (error as { cause?: unknown } | null)?.cause as
    { code?: unknown; errors?: unknown } | undefined;
  if (cause === undefined || cause === null) return false;
  if (typeof cause.code === 'string') return NOT_SENT_CODES.has(cause.code);
  if (Array.isArray(cause.errors) && cause.errors.length > 0) {
    return cause.errors.every(
      (e) => typeof (e as { code?: unknown })?.code === 'string' && NOT_SENT_CODES.has(e.code),
    );
  }
  return false;
}

function retryAfterMs(header: string | null): number | null {
  if (header === null) return null;
  const seconds = Number(header);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
}

async function errorCodeOf(res: Response): Promise<string | null> {
  try {
    const parsed = ErrorBodySchema.safeParse(await res.json());
    if (parsed.success && ERROR_CODE_RE.test(parsed.data.error)) return parsed.data.error;
  } catch {
    // not JSON
  }
  return null;
}

export function createTierClient(options: TierClientOptions): TierClient {
  const doFetch = options.fetch ?? fetch;
  const backoff = options.backoffBaseMs ?? BACKOFF_BASE_MS;

  async function call<T>(tierId: string, req: TierCall<T>, signal: AbortSignal): Promise<T> {
    const url = `${options.baseUrl(tierId)}${req.path}`;
    const headers: Record<string, string> = { accept: 'application/json', origin: options.origin };
    if (req.token !== undefined) headers.authorization = `Bearer ${req.token}`;
    if (req.clientIp !== undefined) headers['cf-connecting-ip'] = req.clientIp;
    let body: string | undefined;
    if (req.method === 'POST') {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(req.body ?? {});
    }

    const tries = Math.max(1, Math.min(MAX_TRIES, req.maxTries ?? MAX_TRIES));
    const timeoutMs = req.timeoutMs ?? options.timeoutMs;
    for (let attempt = 0; ; attempt++) {
      if (signal.aborted) throw new InterruptedError();
      const last = attempt >= tries - 1;
      const timeout = AbortSignal.timeout(timeoutMs);
      let res: Response;
      try {
        res = await doFetch(url, {
          method: req.method,
          headers,
          redirect: 'manual',
          signal: req.once === true ? timeout : AbortSignal.any([signal, timeout]),
          ...(body !== undefined ? { body } : {}),
        });
      } catch (error) {
        if (req.once === true && !neverSent(error)) {
          throw new TierError('tier_unreachable', tierId, null, NO_ANSWER);
        }
        if (signal.aborted) throw new InterruptedError();
        if (last) throw new TierError('tier_unreachable', tierId, null, null);
        await sleep(backoff * 2 ** attempt, signal);
        continue;
      }

      if (res.status === 429 || res.status === 503) {
        const after = res.status === 429 ? retryAfterMs(res.headers.get('retry-after')) : null;
        const code = await errorCodeOf(res);
        if (last) throw new TierError('tier_error', tierId, res.status, code, after);
        await sleep(after ?? backoff * 2 ** attempt, signal);
        continue;
      }
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel();
        throw new TierError('tier_error', tierId, res.status, 'redirect_refused');
      }
      if (!res.ok) throw new TierError('tier_error', tierId, res.status, await errorCodeOf(res));

      let json: unknown;
      try {
        json = await res.json();
      } catch {
        throw new TierError('tier_error', tierId, res.status, 'invalid_answer');
      }
      const parsed = req.schema.safeParse(json);
      if (!parsed.success) throw new TierError('tier_error', tierId, res.status, 'invalid_answer');
      return parsed.data;
    }
  }

  return { call };
}
