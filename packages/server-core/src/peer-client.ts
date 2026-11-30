// Signed tier-to-tier HTTP calls (county -> state, state -> federal). Every request carries this
// tier's signature over method, path, audience, timestamp and the exact body bytes sent.
import type { z } from 'zod';
import type { TierIdentity } from './identity.js';
import { signRequest } from './request-signing.js';

export type PeerFailureKind = 'timeout' | 'network' | 'http' | 'bad_response';
export type PeerResult<T> =
  | { ok: true; status: number; body: T }
  | {
      ok: false;
      kind: PeerFailureKind;
      status: number | null;
      errorCode: string | null;
      message: string;
    };

export interface PeerCallInput<T> {
  method: 'GET' | 'POST';
  /** Absolute, including any query string; exactly what the receiver sees as request.url. */
  path: string;
  /** POST only (default {}); serialised once with JSON.stringify; the signature covers those bytes. */
  body?: unknown;
  /** Validates a 2xx body. */
  schema: z.ZodType<T>;
  /** Default [200, 201]. */
  okStatuses?: readonly number[];
}

export interface PeerClient {
  /** Never throws. */
  call<T>(peerId: string, input: PeerCallInput<T>): Promise<PeerResult<T>>;
}

export interface PeerClientOptions {
  identity: TierIdentity;
  peerBaseUrl: (tierId: string) => string;
  timeoutMs: number;
  maxBodyBytes?: number; // default 1_048_576
  fetch?: typeof fetch;
  now?: () => number; // default Date.now
}

const DEFAULT_OK_STATUSES: readonly number[] = [200, 201];

// Reads at most `max` bytes of a response body; null if it is larger.
async function readBounded(res: Response, max: number): Promise<Uint8Array | null> {
  const declared = res.headers.get('content-length');
  if (declared !== null && Number(declared) > max) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  if (res.body === null) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function parseJson(bytes: Uint8Array): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) };
  } catch {
    return { ok: false };
  }
}

export function createPeerClient(options: PeerClientOptions): PeerClient {
  const fetchFn = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const maxBodyBytes = options.maxBodyBytes ?? 1_048_576;
  const encoder = new TextEncoder();
  // Strictly increasing per client: receivers keep a replay cache, so two identical calls in the
  // same millisecond must still carry different signatures.
  let lastMs = 0;
  const nextMs = (): number => {
    lastMs = Math.max(now(), lastMs + 1);
    return lastMs;
  };

  const fail = <T>(
    kind: PeerFailureKind,
    message: string,
    status: number | null = null,
    errorCode: string | null = null,
  ): PeerResult<T> => ({ ok: false, kind, status, errorCode, message });

  return {
    async call<T>(peerId: string, input: PeerCallInput<T>): Promise<PeerResult<T>> {
      const signal = AbortSignal.timeout(options.timeoutMs);
      const failure = (fallback: string): PeerResult<T> =>
        signal.aborted
          ? fail('timeout', `${peerId}: timed out after ${options.timeoutMs} ms`)
          : fail('network', `${peerId}: ${fallback}`);
      try {
        let url: string;
        try {
          url = `${options.peerBaseUrl(peerId).replace(/\/+$/, '')}${input.path}`;
        } catch {
          return fail('network', `${peerId}: no URL for peer`);
        }
        const bodyBytes =
          input.method === 'POST'
            ? encoder.encode(JSON.stringify(input.body ?? {}))
            : new Uint8Array(0);
        const headers: Record<string, string> = {
          ...signRequest(options.identity, {
            method: input.method,
            path: input.path,
            audience: peerId,
            body: bodyBytes,
            nowMs: nextMs(),
          }),
          accept: 'application/json',
        };
        if (input.method === 'POST') headers['content-type'] = 'application/json';

        let res: Response;
        try {
          res = await fetchFn(url, {
            method: input.method,
            headers,
            ...(input.method === 'POST' ? { body: bodyBytes } : {}),
            // A peer is addressed by configuration; it does not get to send us anywhere else.
            redirect: 'error',
            signal,
          });
        } catch {
          return failure('request failed');
        }

        let bytes: Uint8Array | null;
        try {
          bytes = await readBounded(res, maxBodyBytes);
        } catch {
          return failure('reading the response failed');
        }

        const okStatuses = input.okStatuses ?? DEFAULT_OK_STATUSES;
        if (!okStatuses.includes(res.status)) {
          let errorCode: string | null = null;
          if (bytes !== null) {
            const parsed = parseJson(bytes);
            if (
              parsed.ok &&
              typeof parsed.value === 'object' &&
              parsed.value !== null &&
              !Array.isArray(parsed.value)
            ) {
              const code = (parsed.value as { error?: unknown }).error;
              if (typeof code === 'string') errorCode = code;
            }
          }
          return fail('http', `${peerId}: HTTP ${res.status}`, res.status, errorCode);
        }
        if (bytes === null) {
          return fail('bad_response', `${peerId}: response too large`, res.status);
        }
        const parsed = parseJson(bytes);
        if (!parsed.ok) return fail('bad_response', `${peerId}: response is not JSON`, res.status);
        const result = input.schema.safeParse(parsed.value);
        if (!result.success) {
          return fail('bad_response', `${peerId}: unexpected response shape`, res.status);
        }
        return { ok: true, status: res.status, body: result.data };
      } catch {
        return failure('unexpected error');
      }
    },
  };
}
