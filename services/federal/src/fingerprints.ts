// Cross-state duplicate detection (DESIGN 5 step 5, spec 1.2, 11.7). Federal stores only
// {stateId, statewideId, fp}, where fp is a keyed hash it has no key for: it can tell that two
// states hold the same person, never who that person is. It holds no PII and no state secret.
// Phase 5a: fingerprints are per registration year. The state puts the year in the HMAC input
// (except 2026's legacy layout) and federal matches only within one year, so one person's
// registrations of different years never match here (federal cannot link them across years),
// while cross-state duplicates within a year are still caught. A fingerprint for a year after
// federal's current year is refused (503 year_not_current, retried by the state).
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { b64uToBytes, equalBytes } from '@vs/crypto/ledger';
import {
  HttpError,
  parseOrBadRequest,
  ReplayCache,
  requireTierSignature,
  TIER_HEADER,
  withTransaction,
  type PoolClient,
  type Queryable,
  type TierContext,
} from '@vs/server-core';
import { readCurrentYear } from '@vs/server-core/lifecycle';
import {
  FingerprintRequestSchema,
  SyncPageQuerySchema,
  type FingerprintFlag,
  type FingerprintFlagsResponse,
  type FingerprintRequest,
  type FingerprintResponse,
} from '@vs/shared';

export const FINGERPRINT_LOCK_KEY = 7_316_802_023;

type FingerprintStatus = 'clear' | 'duplicate';

interface FingerprintRow {
  state_id: string;
  statewide_id: string;
  fp: Buffer;
  status: FingerprintStatus;
  registration_year: number;
}

const ROW_COLUMNS = 'state_id, statewide_id, fp, status, registration_year';

async function insertFlag(
  client: PoolClient,
  flag: { stateId: string; statewideId: string; matchedStateId: string; at: Date },
): Promise<void> {
  await client.query(
    `INSERT INTO fingerprint_flags (state_id, statewide_id, matched_state_id, created_at)
     VALUES ($1, $2, $3, $4)`,
    [flag.stateId, flag.statewideId, flag.matchedStateId, flag.at],
  );
}

/**
 * All states must fingerprint under the same K_states, or their fps never match and S10 detection
 * silently stops. The first submission pins the (public) key-check value; a state sending another
 * one is refused, loudly, instead of being answered 'clear'. Runs under the fingerprint lock.
 */
async function checkStatesKey(
  ctx: TierContext,
  client: PoolClient,
  req: FingerprintRequest,
  now: Date,
): Promise<void> {
  const keyCheck = b64uToBytes(req.keyCheck, 32);
  const { rows } = await client.query<{ key_check: Buffer }>(
    'SELECT key_check FROM states_key_check',
  );
  const pinned = rows[0];
  if (pinned === undefined) {
    await client.query(
      'INSERT INTO states_key_check (key_check, pinned_by_state_id, created_at) VALUES ($1, $2, $3)',
      [Buffer.from(keyCheck), req.stateId, now],
    );
    return;
  }
  if (!equalBytes(Uint8Array.from(pinned.key_check), keyCheck)) {
    ctx.log(
      'error',
      'a state fingerprints with a different K_states; its fingerprints are refused',
      {
        stateId: req.stateId,
      },
    );
    throw new HttpError(
      409,
      'states_key_mismatch',
      'this state uses a different fingerprint key (K_states) than the other states',
    );
  }
}

/** POST /fingerprints, after the signature and stateId checks. */
export async function recordFingerprint(
  ctx: TierContext,
  req: FingerprintRequest,
): Promise<FingerprintResponse> {
  const fp = b64uToBytes(req.fp, 32);
  // A future year: this tier has not applied federal's own year yet (never true at federal, which
  // signs the records; kept for a clock skew around January 1st). Retryable; nothing written. A
  // past year is accepted: matching is per year, so it is harmless.
  const current = await readCurrentYear(ctx.pool, ctx);
  if (req.registrationYear > current) {
    throw new HttpError(
      503,
      'year_not_current',
      `federal has not reached ${req.registrationYear} yet (it is in ${current}); try again`,
    );
  }
  return withTransaction(ctx.pool, async (client) => {
    // Every write to fingerprints / fingerprint_flags holds this lock, so flag ids become visible in
    // id order (a state's cursor never skips one) and two states cannot race past each other.
    await client.query('SELECT pg_advisory_xact_lock($1)', [FINGERPRINT_LOCK_KEY]);
    const now = ctx.now();
    await checkStatesKey(ctx, client, req, now);

    // 1. Idempotent re-send.
    const existing = await client.query<FingerprintRow>(
      `SELECT ${ROW_COLUMNS} FROM fingerprints WHERE state_id = $1 AND statewide_id = $2`,
      [req.stateId, req.statewideId],
    );
    const own = existing.rows[0];
    if (own !== undefined) {
      if (
        !equalBytes(Uint8Array.from(own.fp), fp) ||
        own.registration_year !== req.registrationYear
      ) {
        throw new HttpError(
          409,
          'fingerprint_conflict',
          'this statewide id is already held with a different fingerprint or year',
        );
      }
      return { statewideId: req.statewideId, status: own.status };
    }

    // 2. Anyone else (any state, any status) with the same fingerprint in the same year?
    const { rows: matches } = await client.query<FingerprintRow>(
      `SELECT ${ROW_COLUMNS} FROM fingerprints WHERE registration_year = $1 AND fp = $2
       ORDER BY created_at, state_id, statewide_id`,
      [req.registrationYear, Buffer.from(fp)],
    );
    const status: FingerprintStatus = matches.length === 0 ? 'clear' : 'duplicate';
    await client.query(
      `INSERT INTO fingerprints (state_id, statewide_id, fp, status, registration_year, created_at,
         updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $6)`,
      [req.stateId, req.statewideId, Buffer.from(fp), status, req.registrationYear, now],
    );
    if (status === 'clear') return { statewideId: req.statewideId, status };

    // 3. Flag the new registration and every match that was still clear.
    const other = matches.find((m) => m.state_id !== req.stateId) ?? matches[0];
    if (other === undefined) throw new Error('unreachable: no match');
    await insertFlag(client, {
      stateId: req.stateId,
      statewideId: req.statewideId,
      matchedStateId: other.state_id,
      at: now,
    });
    for (const m of matches) {
      if (m.status !== 'clear') continue;
      await client.query(
        `UPDATE fingerprints SET status = 'duplicate', updated_at = $3
         WHERE state_id = $1 AND statewide_id = $2`,
        [m.state_id, m.statewide_id, now],
      );
      await insertFlag(client, {
        stateId: m.state_id,
        statewideId: m.statewide_id,
        matchedStateId: req.stateId,
        at: now,
      });
    }
    ctx.log('info', 'cross-state duplicate flagged', {
      stateId: req.stateId,
      statewideId: req.statewideId,
      registrationYear: req.registrationYear,
      matches: matches.length,
    });
    return { statewideId: req.statewideId, status };
  });
}

export async function listFlags(
  q: Queryable,
  stateId: string,
  after: number,
  limit: number,
): Promise<FingerprintFlag[]> {
  const { rows } = await q.query<{
    id: string;
    statewide_id: string;
    matched_state_id: string;
    created_at: Date;
  }>(
    `SELECT id, statewide_id, matched_state_id, created_at FROM fingerprint_flags
     WHERE state_id = $1 AND id > $2 ORDER BY id LIMIT $3`,
    [stateId, after, limit],
  );
  return rows.map((r) => ({
    id: Number(r.id),
    statewideId: r.statewide_id,
    matchedStateId: r.matched_state_id,
    at: r.created_at.toISOString(),
  }));
}

function sender(request: FastifyRequest): string {
  const s = request.headers[TIER_HEADER];
  if (typeof s !== 'string') throw new HttpError(401, 'bad_tier_signature');
  return s;
}

export function registerFingerprintRoutes(app: FastifyInstance, ctx: TierContext): void {
  // One replay cache shared by both signed routes.
  const signed = requireTierSignature({
    audience: ctx.tier.id,
    jurisdictions: ctx.jurisdictions,
    allowedKinds: ['state'],
    maxSkewMs: ctx.env.requestMaxSkewMs,
    replayCache: new ReplayCache(ctx.env.requestMaxSkewMs * 2),
  });

  app.post('/fingerprints', { preHandler: signed }, async (request) => {
    const stateId = sender(request);
    const body = parseOrBadRequest(FingerprintRequestSchema, request.body);
    if (body.stateId !== stateId) {
      throw new HttpError(400, 'state_mismatch', 'stateId must be the signing state');
    }
    return recordFingerprint(ctx, body);
  });

  app.get(
    '/fingerprints/flags',
    { preHandler: signed },
    async (request): Promise<FingerprintFlagsResponse> => {
      const stateId = sender(request);
      const q = parseOrBadRequest(SyncPageQuerySchema, request.query);
      return { stateId, flags: await listFlags(ctx.pool, stateId, q.after, q.limit) };
    },
  );
}
