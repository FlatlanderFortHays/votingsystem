// The roster routes (DESIGN 10.1, 14; spec 4.7, 4.9). GET /roster at every tier (public: aliases
// and keys, never names). POST /roster at a state and federal: the county pushes its signed
// roster_entry, tier-signed by that county only; the receiver verifies the entry as the county's
// own statement (its hash and its board signature under the county's PINNED key) and stores its
// own copy, so it can check that voter's ballot signatures on its own.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { decodeCredentialPublicKey, cose } from '@simplewebauthn/server/helpers';
import { b64uToBytes, computeEntryHash, equalBytes, verifyEntrySignature } from '@vs/crypto/ledger';
import {
  findTier,
  RosterPushRequestSchema,
  RosterQuerySchema,
  type ElectionState,
  type RosterEntryWire,
  type RosterPage,
  type RosterPushResponse,
} from '@vs/shared';
import { SUPPORTED_ALGORITHM_IDS } from '../auth/webauthn.js';
import { isUniqueViolation, withTransaction } from '../db.js';
import type { TierContext } from '../extension.js';
import { HttpError, parseOrBadRequest } from '../http.js';
import { readElectionHead } from '../lifecycle/store.js';
import { clientRateLimiter, enforceClientRateLimit, RATE_LIMITS } from '../rate-limit.js';
import { ReplayCache, requireTierSignature, TIER_HEADER } from '../request-signing.js';
import { notOpenYet, scrubbedError, stateRefusal } from './gate.js';
import { lockAlias } from './locks.js';
import { applyRosterChange, readRosterPage, rosterConflict } from './roster-store.js';

const READ_ONLY = { isolation: 'repeatable read', readOnly: true } as const;
/** A receiver stores roster entries while it holds the manifest: KEY_CEREMONY (lagging) or OPEN. */
const RECEIVER_STATES: readonly ElectionState[] = ['KEY_CEREMONY', 'OPEN'];

const entryInvalid = (message: string): HttpError => new HttpError(400, 'entry_invalid', message);

function toBytes(b64u: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(b64uToBytes(b64u));
}

/** Step 3: the entry is the sender county's own board statement, with exactly one usable key. */
export function verifyCountyRosterEntry(
  ctx: TierContext,
  entry: RosterEntryWire,
  sender: string,
): void {
  const pinned = findTier(ctx.jurisdictions, sender)?.publicKey ?? null;
  if (pinned === null) throw entryInvalid('no pinned key for the county');
  let ok = false;
  try {
    const hash = computeEntryHash({
      prevHash: b64uToBytes(entry.prevHash, 32),
      seq: entry.seq,
      entryType: 'roster_entry',
      body: entry.body,
    });
    ok =
      equalBytes(hash, b64uToBytes(entry.entryHash, 32)) &&
      verifyEntrySignature(hash, b64uToBytes(entry.sig, 64), b64uToBytes(pinned, 32));
  } catch {
    ok = false;
  }
  if (!ok) throw entryInvalid("the entry is not the county's signed board entry");
  const [credential, ...rest] = entry.body.credentials;
  if (credential === undefined || rest.length > 0) {
    throw entryInvalid('a roster entry carries exactly one voting key');
  }
  if (!SUPPORTED_ALGORITHM_IDS.includes(credential.algorithm)) {
    throw entryInvalid('unsupported voting key algorithm');
  }
  let alg: unknown;
  try {
    alg = decodeCredentialPublicKey(toBytes(credential.publicKey)).get(cose.COSEKEYS.alg);
  } catch {
    alg = undefined;
  }
  if (alg !== credential.algorithm) throw entryInvalid('the voting key is not a valid COSE key');
}

export function registerRosterRoutes(
  app: FastifyInstance,
  ctx: TierContext,
  o: { receiver: boolean },
): void {
  const clock = { now: (): number => ctx.now().getTime() };
  const rosterLimiter = clientRateLimiter(RATE_LIMITS.roster, ctx.env, clock);

  app.get('/roster', async (request): Promise<RosterPage> => {
    enforceClientRateLimit(rosterLimiter, request, ctx.env.webMode);
    const q = parseOrBadRequest(RosterQuerySchema, request.query);
    if (!ctx.tier.scope.includes(q.county)) {
      throw new HttpError(404, 'county_not_in_scope', `${ctx.tier.id} does not hold this county`);
    }
    return withTransaction(
      ctx.pool,
      (client) =>
        readRosterPage(client, {
          tierId: ctx.tier.id,
          electionId: q.election,
          countyId: q.county,
          after: q.after ?? null,
          limit: q.limit,
        }),
      READ_ONLY,
    );
  });

  if (!o.receiver) return;

  const signed = requireTierSignature({
    audience: ctx.tier.id,
    jurisdictions: ctx.jurisdictions,
    allowedKinds: ['county'],
    maxSkewMs: ctx.env.requestMaxSkewMs,
    replayCache: new ReplayCache(ctx.env.requestMaxSkewMs * 2),
  });

  app.post('/roster', { preHandler: signed }, async (request: FastifyRequest) => {
    const sender = request.headers[TIER_HEADER];
    if (typeof sender !== 'string') throw new HttpError(401, 'bad_tier_signature');
    // 1. Only a county this tier holds.
    if (!ctx.tier.scope.includes(sender)) {
      throw new HttpError(403, 'county_not_in_scope', `${ctx.tier.id} does not hold this county`);
    }
    // 2. The body, about the sender's own county.
    const { entry } = parseOrBadRequest(RosterPushRequestSchema, request.body);
    const body = entry.body;
    if (body.countyId !== sender) {
      throw new HttpError(400, 'county_mismatch', 'countyId must be the signing county');
    }
    // 3. The county's own signed statement, one valid key.
    verifyCountyRosterEntry(ctx, entry, sender);
    // 4. The election here: the manifest is stored, and voting has not closed.
    const head = await readElectionHead(ctx.pool, body.electionId);
    if (head === null || !RECEIVER_STATES.includes(head.state)) {
      throw stateRefusal(head?.state ?? null);
    }
    if (head.manifest === null) throw notOpenYet();
    // 5. One transaction under the alias lock.
    const answer = (applied: boolean, boardSeq: number | null): RosterPushResponse => ({
      tier: ctx.tier.id,
      electionId: body.electionId,
      countyId: body.countyId,
      alias: body.alias,
      countyBoardSeq: entry.seq,
      applied,
      boardSeq,
    });
    try {
      return await withTransaction(ctx.pool, async (client): Promise<RosterPushResponse> => {
        await lockAlias(client, body.electionId, body.alias);
        const conflict = await rosterConflict(client, body, entry.seq);
        if (conflict === 'alias_conflict') {
          throw new HttpError(409, 'alias_conflict', 'this alias belongs to another county');
        }
        if (conflict === 'credential_conflict') {
          throw new HttpError(409, 'credential_conflict', 'this voting key is already stored');
        }
        if (conflict === 'stale') return answer(false, null);
        const applied = await applyRosterChange(
          client,
          ctx.board,
          { body, countyBoardSeq: entry.seq, accepted: RECEIVER_STATES },
          ctx.now(),
        );
        return answer(true, applied.boardSeq);
      });
    } catch (error) {
      if (isUniqueViolation(error, 'roster_keys_pkey')) {
        throw new HttpError(409, 'credential_conflict', 'this voting key is already stored');
      }
      throw scrubbedError(error);
    }
  });
}
