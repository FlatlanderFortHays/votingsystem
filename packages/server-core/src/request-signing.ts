// Tier-to-tier request signatures. Phase 2 endpoints (registry, DMV, fingerprints, roster) use
// these; Phase 1 only tests them.
import {
  b64uToBytes,
  bytesToB64u,
  concatBytes,
  lpUtf8,
  sha256,
  SIG_TAGS,
  u64be,
  verifyTagged,
} from '@vs/crypto/ledger';
import {
  B64U64_RE,
  findTier,
  TIER_ID_RE,
  type JurisdictionsConfig,
  type TierKind,
} from '@vs/shared';
import type { FastifyInstance, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import type { TierIdentity } from './identity.js';

// Fastify does not export its parser callback type.
type ContentTypeParserDoneFunction = (err: Error | null, body?: unknown) => void;

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export const TIER_HEADER = 'x-vs-tier';
export const TIMESTAMP_HEADER = 'x-vs-timestamp';
export const SIGNATURE_HEADER = 'x-vs-signature';

const TIMESTAMP_RE = /^\d{1,15}$/;

export function requestSigningPayload(input: {
  method: string;
  path: string;
  sender: string;
  audience: string;
  timestampMs: number;
  body: Uint8Array;
}): Uint8Array {
  return concatBytes(
    lpUtf8(input.method.toUpperCase()),
    lpUtf8(input.path),
    lpUtf8(input.sender),
    lpUtf8(input.audience),
    u64be(input.timestampMs),
    sha256(input.body),
  );
}

export function signRequest(
  identity: TierIdentity,
  input: { method: string; path: string; audience: string; body: Uint8Array; nowMs: number },
): Record<string, string> {
  const payload = requestSigningPayload({
    method: input.method,
    path: input.path,
    sender: identity.tierId,
    audience: input.audience,
    timestampMs: input.nowMs,
    body: input.body,
  });
  return {
    [TIER_HEADER]: identity.tierId,
    [TIMESTAMP_HEADER]: String(input.nowMs),
    [SIGNATURE_HEADER]: bytesToB64u(identity.sign(SIG_TAGS.request, payload)),
  };
}

export class ReplayCache {
  private readonly seen = new Map<string, number>();

  constructor(private readonly windowMs: number) {}

  /** true the first time a key is seen inside the window */
  check(key: string, nowMs: number): boolean {
    // Entries are inserted in time order, so expired ones are always at the front.
    for (const [k, t] of this.seen) {
      if (nowMs - t <= this.windowMs) break;
      this.seen.delete(k);
    }
    const prev = this.seen.get(key);
    if (prev !== undefined && nowMs - prev <= this.windowMs) return false;
    this.seen.delete(key);
    this.seen.set(key, nowMs);
    return true;
  }
}

export type RequestVerification =
  | { ok: true; sender: string }
  | {
      ok: false;
      reason:
        | 'missing_headers'
        | 'malformed_headers'
        | 'unknown_sender'
        | 'forbidden_sender'
        | 'stale_timestamp'
        | 'bad_signature'
        | 'replayed';
    };

function header(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | string[] | undefined {
  return headers[name];
}

export function verifySignedRequest(input: {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: Uint8Array;
  audience: string;
  nowMs: number;
  maxSkewMs: number;
  resolvePublicKey: (tierId: string) => Uint8Array | null;
  isAllowedSender?: (tierId: string) => boolean;
  replayCache?: ReplayCache;
}): RequestVerification {
  const sender = header(input.headers, TIER_HEADER);
  const ts = header(input.headers, TIMESTAMP_HEADER);
  const sigText = header(input.headers, SIGNATURE_HEADER);
  if (sender === undefined || ts === undefined || sigText === undefined) {
    return { ok: false, reason: 'missing_headers' };
  }
  if (
    typeof sender !== 'string' ||
    typeof ts !== 'string' ||
    typeof sigText !== 'string' ||
    !TIER_ID_RE.test(sender) ||
    !TIMESTAMP_RE.test(ts) ||
    !B64U64_RE.test(sigText)
  ) {
    return { ok: false, reason: 'malformed_headers' };
  }
  let signature: Uint8Array;
  try {
    signature = b64uToBytes(sigText, 64);
  } catch {
    return { ok: false, reason: 'malformed_headers' };
  }
  const publicKey = input.resolvePublicKey(sender);
  if (publicKey === null) return { ok: false, reason: 'unknown_sender' };
  if (input.isAllowedSender && !input.isAllowedSender(sender)) {
    return { ok: false, reason: 'forbidden_sender' };
  }
  const timestampMs = Number(ts);
  if (Math.abs(input.nowMs - timestampMs) > input.maxSkewMs) {
    return { ok: false, reason: 'stale_timestamp' };
  }
  const payload = requestSigningPayload({
    method: input.method,
    path: input.path,
    sender,
    audience: input.audience,
    timestampMs,
    body: input.body,
  });
  if (!verifyTagged(SIG_TAGS.request, payload, signature, publicKey)) {
    return { ok: false, reason: 'bad_signature' };
  }
  // Only a verified request reaches the cache, so unauthenticated garbage cannot fill it.
  if (input.replayCache && !input.replayCache.check(sigText, input.nowMs)) {
    return { ok: false, reason: 'replayed' };
  }
  return { ok: true, sender };
}

// Replaces the JSON parser with one that keeps the exact bytes, because the signature covers the
// raw body, not its parsed form. Parsing itself stays Fastify's (prototype-poisoning safe).
// Every other parser (Fastify's default text/plain one included) is removed: a body it parsed would
// reach the handler with no rawBody, so the signature would have been checked against an empty
// body. Tiers speak JSON only; any other content type is refused with 415.
export function registerRawBody(app: FastifyInstance): void {
  const parseJson = app.getDefaultJsonParser('error', 'error') as (
    request: FastifyRequest,
    body: string,
    done: ContentTypeParserDoneFunction,
  ) => void;
  app.removeAllContentTypeParsers();
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (request: FastifyRequest, body: Buffer, done: ContentTypeParserDoneFunction) => {
      request.rawBody = body;
      parseJson(request, body.toString('utf8'), done);
    },
  );
}

export function requireTierSignature(options: {
  audience: string;
  jurisdictions: JurisdictionsConfig;
  allowedKinds: readonly TierKind[];
  maxSkewMs: number;
  now?: () => number;
  replayCache?: ReplayCache;
}): preHandlerAsyncHookHandler {
  const now = options.now ?? Date.now;
  const replayCache = options.replayCache ?? new ReplayCache(options.maxSkewMs * 2);
  const keys = new Map<string, { publicKey: Uint8Array; kind: TierKind }>();
  const lookup = (tierId: string) => {
    const cached = keys.get(tierId);
    if (cached) return cached;
    const tier = findTier(options.jurisdictions, tierId);
    if (!tier || tier.publicKey === null) return null;
    const entry = { publicKey: b64uToBytes(tier.publicKey, 32), kind: tier.kind };
    keys.set(tierId, entry);
    return entry;
  };
  return async (request, reply) => {
    // Defence in depth for a route on an app without registerRawBody (or a parser added later):
    // a request that carries a body we hold no raw bytes for is never verified as if empty.
    const hasBody =
      request.headers['transfer-encoding'] !== undefined ||
      (request.headers['content-length'] !== undefined &&
        request.headers['content-length'] !== '0');
    if (request.rawBody === undefined && hasBody) {
      return reply.code(401).send({ error: 'bad_tier_signature', message: 'unsigned_body' });
    }
    const result = verifySignedRequest({
      method: request.method,
      path: request.url,
      headers: request.headers,
      body: request.rawBody ? Uint8Array.from(request.rawBody) : new Uint8Array(0),
      audience: options.audience,
      nowMs: now(),
      maxSkewMs: options.maxSkewMs,
      resolvePublicKey: (id) => lookup(id)?.publicKey ?? null,
      isAllowedSender: (id) => {
        const entry = lookup(id);
        return entry !== null && options.allowedKinds.includes(entry.kind);
      },
      replayCache,
    });
    if (!result.ok) {
      return reply.code(401).send({ error: 'bad_tier_signature', message: result.reason });
    }
    return undefined;
  };
}
