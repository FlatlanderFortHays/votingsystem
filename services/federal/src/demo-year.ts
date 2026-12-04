// "Start next year" at federal (Phase 5a; DESIGN 5, 7; spec 5.3): POST /demo-year moves the whole
// demo forward one year with a federal-signed record ({ format, year, at } under
// 'vs/sig/demo-year/v1'), stored with its board entry and one attributable demo_year_actions row.
// Every state and county pulls it (GET /demo-year) in its follow pass and verifies it against the
// pinned federal key. A demo feature only: refused unless DEMO_YEAR_ENABLED is on; forward only
// (exactly the current year + 1), at most DEMO_YEAR_MAX_AHEAD years past the calendar year, and
// never while an election is OPEN (the simulator closes them first). Rate-limited per client and,
// for visitors of the public site, for all of them together: it disrupts every visitor.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { buildDemoYearRecord, demoYearRecordHash, signDemoYearRecord } from '@vs/crypto/election';
import {
  clientRateLimiter,
  enforceClientRateLimit,
  HttpError,
  parseOrBadRequest,
  RATE_LIMITS,
  VISITOR_TOTAL_LIMITS,
  withTransaction,
  type SessionInfo,
  type TierContext,
} from '@vs/server-core';
import {
  DEMO_YEAR_LOCK_KEY,
  ELECTION_LOCK_KEY,
  readCurrentYear,
  readDemoYearStatus,
  storeDemoYearRecord,
} from '@vs/server-core/lifecycle';
import {
  calendarYear,
  DEMO_YEAR_MAX_AHEAD,
  StartNextYearRequestSchema,
  type DemoYearStatus,
} from '@vs/shared';
import type { ElectionAdminAuth } from './extension.js';

/**
 * The checks and the write, in one transaction holding ELECTION_LOCK_KEY then DEMO_YEAR_LOCK_KEY
 * (create and open take the election lock, so no election opens meanwhile). Returns the year.
 */
export async function startNextYear(
  ctx: TierContext,
  actor: { principalId: string },
  year: number,
): Promise<number> {
  if (!ctx.env.demoYearEnabled) {
    throw new HttpError(
      409,
      'demo_year_disabled',
      'Start next year is a demo feature; DEMO_YEAR_ENABLED is off on this server',
    );
  }
  return withTransaction(ctx.pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [ELECTION_LOCK_KEY]);
    await client.query('SELECT pg_advisory_xact_lock($1)', [DEMO_YEAR_LOCK_KEY]);
    const open = await client.query("SELECT 1 FROM election_state WHERE state = 'OPEN' LIMIT 1");
    if ((open.rowCount ?? 0) > 0) {
      throw new HttpError(409, 'election_open', 'close the open elections first');
    }
    const now = ctx.now();
    const current = await readCurrentYear(client, ctx);
    if (year !== current + 1) {
      throw new HttpError(
        409,
        'demo_year_not_next',
        `the demo is in ${current}; the next year is ${current + 1}`,
      );
    }
    const limit = calendarYear(now) + DEMO_YEAR_MAX_AHEAD;
    if (year > limit) {
      throw new HttpError(
        409,
        'demo_year_limit',
        `the demo may move at most ${DEMO_YEAR_MAX_AHEAD} years past the calendar year (${limit})`,
      );
    }
    const record = buildDemoYearRecord({ year, at: now.toISOString() });
    const signed = signDemoYearRecord(record, ctx.identity);
    await storeDemoYearRecord(client, ctx.board, {
      signed,
      recordHash: demoYearRecordHash(record),
      appliedAt: now,
    });
    await client.query(
      'INSERT INTO demo_year_actions (year, principal_id, created_at) VALUES ($1, $2, $3)',
      [year, actor.principalId, now],
    );
    return year;
  });
}

export function registerDemoYearRoutes(
  app: FastifyInstance,
  ctx: TierContext,
  auth: ElectionAdminAuth,
): void {
  // Visitors and local callers (the simulator) have separate budgets; visitors of the public site
  // also share one bucket.
  const limiter = clientRateLimiter(RATE_LIMITS.demoYear, ctx.env, {
    visitorTotal: VISITOR_TOTAL_LIMITS.demoYear,
  });
  const admin = (request: FastifyRequest): Promise<SessionInfo> =>
    auth.requireSession(request, ['admin']);

  app.post('/demo-year', async (request, reply) => {
    enforceClientRateLimit(limiter, request, ctx.env.webMode);
    const session = await admin(request);
    const body = parseOrBadRequest(StartNextYearRequestSchema, request.body);
    const year = await startNextYear(ctx, session, body.year);
    ctx.log('info', 'demo year started', { year, principalId: session.principalId });
    const status: DemoYearStatus = await withTransaction(
      ctx.pool,
      (client) => readDemoYearStatus(client, ctx),
      { isolation: 'repeatable read', readOnly: true },
    );
    return reply.code(201).send(status);
  });
}
