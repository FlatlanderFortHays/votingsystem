// The public applicant routes (spec 9.2, 11.2): apply, and check an application's status with the
// status token handed out once at apply time. Neither route is a DMV oracle: the DMV is only asked
// when a registrar approves. The status view carries no PII. Phase 5a: every application is for one
// registration year, this county's current year (a page may name it: a later year answers 503
// year_not_current, retryable, while this county has not applied federal's year record yet; an
// earlier one 409 registration_year_passed), and GET /applications/:id/registration tells the
// applicant the year and whether the registration renewed an existing account (with its passkeys).
//
// The enrollment passphrase (DESIGN 5): an application may carry `passphraseKey`, the public half
// of a key the browser derived from the voter's passphrase, with its salt and Argon2id parameters.
// The county stores it (passphrase_keys) with the application and never sees the passphrase. The
// answer does not change; codes issued for the registration then need a proof of the passphrase.
import type { FastifyInstance } from 'fastify';
import { b64uToBytes, randomBytes } from '@vs/crypto/ledger';
import { isValidPassphrasePublicKey } from '@vs/crypto/passphrase';
import {
  clientRateLimiter,
  enforceClientRateLimit,
  HttpError,
  isPublicVisitor,
  parseOrBadRequest,
  RATE_LIMITS,
  VISITOR_TOTAL_LIMITS,
  withTransaction,
} from '@vs/server-core';
import { insertPassphraseKey } from '@vs/server-core/auth';
import { readCurrentYear } from '@vs/server-core/lifecycle';
import {
  ApplicationRequestSchema,
  type ApplicationCreated,
  type ApplicationRegistrationView,
  type ApplicationStatusView,
} from '@vs/shared';
import { applicationIdParam, newApplicationId, type CountyRegistrationDeps } from './deps.js';
import {
  insertApplication,
  insertApplicationEvent,
  loadApplicationByStatusToken,
  principalHoldsEarlierYear,
  statusTokenHash,
  statusTokenToWire,
  toRegistrationView,
  toStatusView,
} from './store.js';

const BEARER_RE = /^Bearer ([A-Za-z0-9_-]{43})$/;

function statusTokenFrom(header: unknown): Uint8Array {
  const m = typeof header === 'string' ? BEARER_RE.exec(header) : null;
  if (m === null || m[1] === undefined) throw new HttpError(401, 'unauthenticated');
  try {
    return b64uToBytes(m[1], 32);
  } catch {
    throw new HttpError(401, 'unauthenticated');
  }
}

export function registerApplicationRoutes(
  app: FastifyInstance,
  deps: CountyRegistrationDeps,
): void {
  const { ctx } = deps;
  // Visitors and local callers (the simulator; hosting spec 3.1) have separate budgets; visitors
  // of the public site also share one bucket (an application row is never deleted).
  const applyLimiter = clientRateLimiter(RATE_LIMITS.apply, ctx.env, {
    visitorTotal: VISITOR_TOTAL_LIMITS.apply,
  });
  const statusLimiter = clientRateLimiter(RATE_LIMITS.applicationStatus, ctx.env);

  app.post('/applications', async (request, reply): Promise<ApplicationCreated> => {
    enforceClientRateLimit(applyLimiter, request, ctx.env.webMode);
    // A visitor of the public site stops at VISITOR_APPLICATION_LIMIT, so the rest of
    // APPLICATION_LIMIT stays free for the simulator's voters (local class).
    const visitorLimit = isPublicVisitor(request, ctx.env.webMode)
      ? ctx.env.visitorApplicationLimit
      : null;
    const total = ctx.env.applicationLimit;
    const byVisitorLimit = visitorLimit !== null && (total === null || visitorLimit < total);
    const applicationLimit = byVisitorLimit ? visitorLimit : total;
    const limitText = byVisitorLimit
      ? (year: number): string =>
          `this demo county takes at most ${applicationLimit} applications from the website for ${year}; the operator can reset the demo`
      : (year: number): string =>
          `this demo county holds at most ${applicationLimit} applications for ${year}; the operator can reset the demo`;
    const body = parseOrBadRequest(ApplicationRequestSchema, request.body);
    if (body.countyId !== ctx.tier.id) {
      throw new HttpError(400, 'wrong_county', `this is ${ctx.tier.id}, not ${body.countyId}`);
    }
    // The registration year: this county's current year (absent: the old site's request).
    const year = await readCurrentYear(ctx.pool, ctx);
    if (body.registrationYear !== undefined && body.registrationYear > year) {
      throw new HttpError(
        503,
        'year_not_current',
        `this county has not reached ${body.registrationYear} yet; try again in a few seconds`,
      );
    }
    if (body.registrationYear !== undefined && body.registrationYear < year) {
      throw new HttpError(
        409,
        'registration_year_passed',
        `registration for ${body.registrationYear} has closed; this county is in ${year}`,
      );
    }
    // The passphrase key: a canonical Ed25519 point of large order (the schema already bounded the
    // KDF parameters and the salt length).
    let passphrasePublicKey: Uint8Array | null = null;
    if (body.passphraseKey !== undefined) {
      const pk = b64uToBytes(body.passphraseKey.publicKey, 32);
      if (!isValidPassphrasePublicKey(pk)) {
        throw new HttpError(
          400,
          'invalid_passphrase_key',
          'the passphrase key is not a valid Ed25519 public key',
        );
      }
      passphrasePublicKey = pk;
    }
    const id = newApplicationId();
    const token = randomBytes(32);
    const at = ctx.now();
    await withTransaction(ctx.pool, async (client) => {
      // Bounded storage for the open public demo (hosting spec 3.6). Concurrent applies may
      // overshoot by at most the pool size; accepted.
      if (applicationLimit !== null) {
        const { rows } = await client.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM applications WHERE registration_year = $1',
          [year],
        );
        if ((rows[0]?.n ?? 0) >= applicationLimit) {
          throw new HttpError(409, 'application_limit', limitText(year));
        }
      }
      const passphraseKeyId =
        passphrasePublicKey !== null && body.passphraseKey !== undefined
          ? await insertPassphraseKey(client, {
              publicKey: passphrasePublicKey,
              kdf: body.passphraseKey.kdf,
              now: at,
            })
          : null;
      await insertApplication(client, {
        id,
        countyId: ctx.tier.id,
        identity: body.identity,
        statusTokenHash: statusTokenHash(token),
        at,
        registrationYear: year,
        passphraseKeyId,
      });
      await insertApplicationEvent(client, {
        applicationId: id,
        status: 'submitted',
        reason: null,
        actor: 'applicant',
        registrarId: null,
        at,
      });
    });
    ctx.log('info', 'application submitted', {
      applicationId: id,
      registrationYear: year,
      passphrase: passphrasePublicKey !== null, // a boolean only: never the key or its salt
    });
    void reply.code(201);
    return {
      applicationId: id,
      countyId: ctx.tier.id,
      status: 'submitted',
      statusToken: statusTokenToWire(token),
      submittedAt: at.toISOString(),
    };
  });

  app.get('/applications/:id/status', async (request): Promise<ApplicationStatusView> => {
    enforceClientRateLimit(statusLimiter, request, ctx.env.webMode);
    const token = statusTokenFrom(request.headers.authorization);
    const id = applicationIdParam(request.params);
    const row = await loadApplicationByStatusToken(ctx.pool, id, statusTokenHash(token));
    // Unknown id and wrong token look the same.
    if (row === null) throw new HttpError(404, 'not_found');
    return toStatusView(row);
  });

  // Phase 5a: the same, plus the year and the account kind. One budget with /status (the same
  // limiter instance): the pages poll one or the other.
  app.get(
    '/applications/:id/registration',
    async (request): Promise<ApplicationRegistrationView> => {
      enforceClientRateLimit(statusLimiter, request, ctx.env.webMode);
      const token = statusTokenFrom(request.headers.authorization);
      const id = applicationIdParam(request.params);
      return withTransaction(
        ctx.pool,
        async (client) => {
          const row = await loadApplicationByStatusToken(client, id, statusTokenHash(token));
          if (row === null) throw new HttpError(404, 'not_found');
          if (row.principalId === null) {
            return toRegistrationView(row, { renewal: false, summary: null });
          }
          const summary =
            (await deps.auth.describePrincipals(client, [row.principalId])).get(row.principalId) ??
            null;
          const renewal = await principalHoldsEarlierYear(
            client,
            row.principalId,
            row.registrationYear,
          );
          return toRegistrationView(row, { renewal, summary });
        },
        { isolation: 'repeatable read', readOnly: true },
      );
    },
  );
}
