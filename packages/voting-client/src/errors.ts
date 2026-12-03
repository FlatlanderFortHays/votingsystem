// Errors of the voting client. Messages carry tier ids, statuses and codes only: never a body, an
// alias, a token, a credential id or a tracking code.

export type TierCallErrorKind = 'network' | 'timeout' | 'http' | 'bad_response';

export class TierCallError extends Error {
  readonly tierId: string;
  readonly kind: TierCallErrorKind;
  /** HTTP status; null for network and timeout. */
  readonly status: number | null;
  /** The tier's `error` field, else 'network_error' | 'timeout' | 'bad_response' | `http_${status}`. */
  readonly code: string;
  /** A 429's retry-after, in milliseconds. */
  readonly retryAfterMs: number | null;

  constructor(
    tierId: string,
    kind: TierCallErrorKind,
    status: number | null,
    code: string,
    retryAfterMs: number | null = null,
  ) {
    super(
      status === null
        ? `tier ${tierId}: ${code}`
        : `tier ${tierId} answered HTTP ${status} (${code})`,
    );
    this.name = 'TierCallError';
    this.tierId = tierId;
    this.kind = kind;
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }

  /** No answer, a timeout, a 5xx or a 429: sending the same request again may succeed. */
  get retryable(): boolean {
    if (this.kind === 'network' || this.kind === 'timeout') return true;
    return this.status !== null && (this.status >= 500 || this.status === 429);
  }
}

export type ManifestRefusedReason =
  'county_manifest_refused' | 'federal_manifest_refused' | 'manifest_differs' | 'not_open';

/** The ballot cannot be trusted: the page must not encrypt anything. */
export class ManifestRefusedError extends Error {
  readonly reason: ManifestRefusedReason;
  readonly detail: string;

  constructor(reason: ManifestRefusedReason, detail: string) {
    super(`${reason}: ${detail}`);
    this.name = 'ManifestRefusedError';
    this.reason = reason;
    this.detail = detail;
  }
}

/** The caller aborted (its AbortSignal fired). */
export class AbortedError extends Error {
  constructor(message = 'aborted') {
    super(message);
    this.name = 'AbortError';
  }
}
