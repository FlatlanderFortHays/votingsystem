// The registrar routes (spec 9.2, 11.3). The registrar's approval stands in for the in-person ID
// check; the county then asks its state's DMV, records the decision, and submits the registration.
// No pooled client or open transaction is ever held across a call to the state.
//
// On the public demo anyone can become a registrar (hosting spec 4.4), and an enrollment code or a
// recovery adds rows that are never deleted (enrollment_codes, application_events). Those two
// routes are therefore rate-limited per client, per registrar account and, for visitors of the
// public site, for all visitors together (review F2); approve and reject act at most once per
// application, so the application limit already bounds them.
//
// Phase 5a: an application is for one registration year. Approve refuses a future year (503
// year_not_current: this county has not applied federal's year record yet) and rejects a passed
// one (registration_year_passed, attributed to the registrar). recover-account is "Lost your
// passkey?": a fresh application whose details match a registration of this county for the
// current year re-proves the voter's identity; the registration's account then gets a recovery
// code (its passkeys revoked) and the fresh application is rejected as a duplicate.
//
// The enrollment passphrase (DESIGN 6): a voter code is bound to a passphrase key when the
// registration has one, and is then a mailed letter (16 characters, 14 days) that enrolls only with
// a proof of that passphrase. Which key:
//   - approve (a new account) and /enrollment-code: the account's newest registered application's
//     key (no account yet: the application's own), so a registered renewal without a passkey needs
//     the renewal's, and a renewal held for review never decides it (passphraseKeyForAccount);
//   - /recovery (the older registrar route): the same key. The registrar never handles a voter's
//     passphrase; a voter who forgot it uses recover-account. A passphrase chosen in an earlier
//     recover-account is NOT remembered: a later code from these routes needs the registration's;
//   - recover-account ("Lost your passkey?"): the fresh (proving) application's key, the new
//     passphrase chosen for the recovery. A fresh application without one (the old site) gets a
//     12-character code that enrolls alone: it is handed over in person.
// The deployed old site cannot show a 16-character code, so the county answers one only to a
// request with `acceptLongCodes: true`. Without it: approve issues no code (and creates no
// principal; a later code request does), and the other routes answer 409 long_code_not_accepted
// before writing anything.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  clientRateLimiter,
  enforceClientRateLimit,
  enforceSubjectRateLimit,
  HttpError,
  parseOrBadRequest,
  RATE_LIMITS,
  VISITOR_TOTAL_LIMITS,
  withTransaction,
  type IssuedEnrollmentCode,
  type PoolClient,
  type Queryable,
  type SessionInfo,
} from '@vs/server-core';
import { readCurrentYear } from '@vs/server-core/lifecycle';
import {
  DmvVerifyResponseSchema,
  identitiesMatch,
  RECOVER_ACCOUNT_FORMAT,
  RecoveryRequestSchema,
  RegistrarCodeRequestSchema,
  RegistryResponseSchema,
  RejectRequestSchema,
  type EnrollmentCodeIssue,
  type RecoverAccountOutcome,
  type RecoverAccountResponse,
  type RegistrarActionResponse,
  type RegistrarApplication,
  type RegistrarQueue,
} from '@vs/shared';
import { applicationIdParam, type CountyRegistrationDeps } from './deps.js';
import {
  decideSubmitted,
  insertApplicationEvent,
  listQueue,
  loadApplication,
  passphraseKeyForAccount,
  setPrincipal,
  toRegistrarView,
  type ApplicationRow,
} from './store.js';
import { applyStateOutcome } from './transitions.js';

function toCodeIssue(code: IssuedEnrollmentCode | null): EnrollmentCodeIssue | null {
  if (code === null) return null;
  return { code: code.code, expiresAt: code.expiresAt.toISOString(), purpose: code.purpose };
}

export async function registrarViews(
  deps: CountyRegistrationDeps,
  q: Queryable,
  rows: readonly ApplicationRow[],
): Promise<RegistrarApplication[]> {
  const ids = [...new Set(rows.flatMap((r) => (r.principalId === null ? [] : [r.principalId])))];
  const summaries = ids.length === 0 ? new Map() : await deps.auth.describePrincipals(q, ids);
  return rows.map((r) => toRegistrarView(r, summaries));
}

async function viewOf(
  deps: CountyRegistrationDeps,
  q: Queryable,
  id: string,
): Promise<RegistrarApplication> {
  const row = await loadApplication(q, id);
  if (row === null) throw new Error(`application ${id} vanished`);
  const [view] = await registrarViews(deps, q, [row]);
  if (view === undefined) throw new Error('unreachable: no view');
  return view;
}

const longCodeNotAccepted = (): HttpError =>
  new HttpError(
    409,
    'long_code_not_accepted',
    'this registration has a passphrase, so its code has 16 characters; reload the page and try again',
  );

/**
 * The passphrase key a voter code issued for `row` is bound to: its account's newest registered
 * application's key (passphraseKeyForAccount), or with no account yet the application's own.
 */
async function codeKeyFor(q: Queryable, row: ApplicationRow): Promise<string | null> {
  return row.principalId === null
    ? row.passphraseKeyId
    : passphraseKeyForAccount(q, row.principalId);
}

async function lockForAction(client: PoolClient, id: string): Promise<ApplicationRow> {
  const row = await loadApplication(client, id, { forUpdate: true });
  if (row === null) throw new HttpError(404, 'not_found');
  return row;
}

/**
 * Ensures the registered application has a voter principal and issues it a code, bound to
 * `passphraseKeyId` (null: a 12-character code that enrolls alone).
 */
async function ensurePrincipalAndCode(
  deps: CountyRegistrationDeps,
  client: PoolClient,
  row: ApplicationRow,
  passphraseKeyId: string | null,
): Promise<IssuedEnrollmentCode> {
  let principalId = row.principalId;
  if (principalId === null) {
    principalId = (await deps.auth.createPrincipal(client, { role: 'voter' })).principalId;
    await setPrincipal(client, row.id, principalId, deps.ctx.now());
  }
  return deps.auth.issueEnrollmentCode(client, {
    principalId,
    purpose: 'initial',
    passphraseKeyId,
  });
}

async function approve(
  deps: CountyRegistrationDeps,
  session: SessionInfo,
  id: string,
  acceptLongCodes: boolean,
): Promise<RegistrarActionResponse> {
  const { ctx, peers, stateId } = deps;
  // 1. Load (no lock: the decision below is a conditional update).
  const row = await loadApplication(ctx.pool, id);
  if (row === null) throw new HttpError(404, 'not_found');
  if (row.status !== 'submitted') throw new HttpError(409, 'invalid_status');

  // 1b. The year (Phase 5a): a future year is retryable; a passed one is rejected for good.
  const current = await readCurrentYear(ctx.pool, ctx);
  if (row.registrationYear > current) {
    throw new HttpError(
      503,
      'year_not_current',
      `this county has not reached ${row.registrationYear} yet; try again in a few seconds`,
    );
  }
  if (row.registrationYear < current) {
    const view = await withTransaction(ctx.pool, async (client) => {
      const at = ctx.now();
      const changed = await decideSubmitted(client, {
        id,
        status: 'rejected',
        reason: 'registration_year_passed',
        registrarId: session.principalId,
        at,
      });
      if (!changed) throw new HttpError(409, 'invalid_status');
      await insertApplicationEvent(client, {
        applicationId: id,
        status: 'rejected',
        reason: 'registration_year_passed',
        actor: 'registrar',
        registrarId: session.principalId,
        at,
      });
      return viewOf(deps, client, id);
    });
    ctx.log('info', 'application rejected: registration_year_passed', {
      applicationId: id,
      registrationYear: row.registrationYear,
    });
    return { application: view, enrollmentCode: null, stateContacted: false };
  }

  // 2. The DMV, at the state. Any failure: nothing written.
  const dmv = await peers.call(stateId, {
    method: 'POST',
    path: '/dmv/verify',
    body: { countyId: ctx.tier.id, identity: row.identity },
    schema: DmvVerifyResponseSchema,
  });
  if (!dmv.ok) {
    ctx.log('warn', 'DMV check failed: state unavailable', {
      applicationId: id,
      kind: dmv.kind,
      status: dmv.status,
      error: dmv.errorCode,
    });
    throw new HttpError(503, 'state_unavailable', 'the state could not be reached; try again');
  }

  // 3./4. Record the decision.
  const matched = dmv.body.result === 'match';
  await withTransaction(ctx.pool, async (client) => {
    const at = ctx.now();
    const changed = await decideSubmitted(client, {
      id,
      status: matched ? 'approved' : 'rejected',
      reason: matched ? null : 'dmv_no_match',
      registrarId: session.principalId,
      at,
    });
    if (!changed) throw new HttpError(409, 'invalid_status');
    await insertApplicationEvent(client, {
      applicationId: id,
      status: matched ? 'approved' : 'rejected',
      reason: matched ? null : 'dmv_no_match',
      actor: matched ? 'registrar' : 'state',
      registrarId: matched ? session.principalId : null,
      at,
    });
  });
  ctx.log('info', matched ? 'application approved' : 'application rejected: dmv_no_match', {
    applicationId: id,
  });
  if (!matched) {
    return {
      application: await viewOf(deps, ctx.pool, id),
      enrollmentCode: null,
      stateContacted: true,
    };
  }

  // 5. Submit to the state registry. A failure leaves it 'approved'; the sync loop re-submits.
  const registry = await peers.call(stateId, {
    method: 'POST',
    path: '/registry',
    body: {
      countyId: ctx.tier.id,
      applicationId: id,
      identity: row.identity,
      registrationYear: row.registrationYear,
    },
    schema: RegistryResponseSchema,
  });
  if (!registry.ok || registry.body.applicationId !== id) {
    ctx.log('warn', 'registry submission failed; the sync loop will retry', {
      applicationId: id,
      kind: registry.ok ? 'bad_response' : registry.kind,
      status: registry.status,
      error: registry.ok ? null : registry.errorCode,
    });
    return {
      application: await viewOf(deps, ctx.pool, id),
      enrollmentCode: null,
      stateContacted: false,
    };
  }

  // 6. Apply the state's answer; a registered voter gets a principal and an enrollment code (a
  // renewal was linked to its account by applyStateOutcome, so it gets none). A code bound to the
  // application's passphrase key has 16 characters: without the page's opt-in, no principal and no
  // code are created here (enrollmentCode null; a later code request issues it).
  const outcome = registry.body;
  return withTransaction(ctx.pool, async (client) => {
    await applyStateOutcome(client, id, outcome, {
      now: ctx.now(),
      auth: deps.auth,
      log: ctx.log,
    });
    const current = await lockForAction(client, id);
    let code: IssuedEnrollmentCode | null = null;
    if (
      current.status === 'registered' &&
      current.principalId === null &&
      (current.passphraseKeyId === null || acceptLongCodes)
    ) {
      code = await ensurePrincipalAndCode(deps, client, current, current.passphraseKeyId);
    }
    return {
      application: await viewOf(deps, client, id),
      enrollmentCode: toCodeIssue(code),
      stateContacted: true,
    };
  });
}

/**
 * POST /registrar/applications/:id/recover-account (Phase 5a, "Lost your passkey?"). One
 * transaction, no state call. `:id` is a fresh submitted application of the current year; its
 * details must match a registered (or held) application of this county and year. See the file
 * header. Answers no PII and never the matched application's id.
 */
async function recoverAccount(
  deps: CountyRegistrationDeps,
  session: SessionInfo,
  id: string,
  acceptLongCodes: boolean,
): Promise<RecoverAccountResponse> {
  const { ctx, auth } = deps;
  const result = await withTransaction(ctx.pool, async (client) => {
    // 1. The application that proves the details.
    const app = await lockForAction(client, id);
    if (app.status !== 'submitted') throw new HttpError(409, 'invalid_status');
    const current = await readCurrentYear(client, ctx);
    if (app.registrationYear < current) {
      throw new HttpError(
        409,
        'registration_year_passed',
        `this application is for ${app.registrationYear}; this county is in ${current}`,
      );
    }
    if (app.registrationYear > current) {
      throw new HttpError(
        503,
        'year_not_current',
        `this county has not reached ${app.registrationYear} yet; try again in a few seconds`,
      );
    }
    // The recovery code is bound to the fresh application's passphrase key (the new passphrase):
    // a page that cannot show its 16 characters gets nothing written.
    const recoveryKeyId = app.passphraseKeyId;
    if (recoveryKeyId !== null && !acceptLongCodes) throw longCodeNotAccepted();
    // 2. The registration it matches: same licence, this county and year, every detail equal.
    const { rows } = await client.query<{ id: string }>(
      `SELECT id FROM applications
        WHERE county_id = $1 AND licence_number = $2 AND registration_year = $3 AND id <> $4
          AND status IN ('registered', 'pending_review')
        ORDER BY submitted_at, id
        FOR NO KEY UPDATE`, // not FOR UPDATE: see loadApplication (a code cancellation's FK check)
      [ctx.tier.id, app.identity.licenceNumber, app.registrationYear, id],
    );
    let target: ApplicationRow | null = null;
    for (const r of rows) {
      const candidate = await loadApplication(client, r.id);
      if (candidate !== null && identitiesMatch(candidate.identity, app.identity)) {
        target = candidate;
        break;
      }
    }
    // The same answer whether the licence or another field differs.
    if (target === null) {
      throw new HttpError(
        409,
        'no_registration',
        `no registration of this county for ${app.registrationYear} matches these details`,
      );
    }
    // 3. The account. Lock order as everywhere in authn: the principal first.
    let principalId = target.principalId;
    if (principalId !== null) {
      await client.query('SELECT 1 FROM principals WHERE id = $1 FOR NO KEY UPDATE', [principalId]);
    }
    const passkeys =
      principalId === null
        ? 0
        : ((await auth.describePrincipals(client, [principalId])).get(principalId)
            ?.activePasskeys ?? 0);
    const at = ctx.now();
    let outcome: RecoverAccountOutcome;
    let code: IssuedEnrollmentCode | null = null;
    if (target.status === 'registered' && principalId !== null && passkeys > 0) {
      await auth.revokeAllPasskeys(client, { principalId, reason: 'recovery' });
      code = await auth.issueEnrollmentCode(client, {
        principalId,
        purpose: 'recovery',
        passphraseKeyId: recoveryKeyId,
      });
      outcome = 'recovered';
    } else if (target.status === 'registered') {
      if (principalId === null) {
        principalId = (await auth.createPrincipal(client, { role: 'voter' })).principalId;
        await setPrincipal(client, target.id, principalId, at);
      }
      code = await auth.issueEnrollmentCode(client, {
        principalId,
        purpose: 'initial',
        passphraseKeyId: recoveryKeyId,
      });
      outcome = 'code_issued';
    } else if (principalId !== null && passkeys > 0) {
      // Held for review: revoke (e.g. a stolen device), but no code while held.
      await auth.revokeAllPasskeys(client, { principalId, reason: 'recovery' });
      outcome = 'revoked_held';
    } else {
      throw new HttpError(
        409,
        'held_for_review',
        'this registration is held for review; a registrar must decide it first',
      );
    }
    await insertApplicationEvent(client, {
      applicationId: target.id,
      action: outcome === 'code_issued' ? 'enrollment_code_issued' : 'passkey_recovery',
      status: target.status,
      reason: null,
      actor: 'registrar',
      registrarId: session.principalId,
      at,
    });
    // 4. The proving application has done its job.
    const rejected = await decideSubmitted(client, {
      id,
      status: 'rejected',
      reason: 'duplicate_application',
      registrarId: session.principalId,
      at,
    });
    if (!rejected) throw new HttpError(409, 'invalid_status');
    await insertApplicationEvent(client, {
      applicationId: id,
      status: 'rejected',
      reason: 'duplicate_application',
      actor: 'registrar',
      registrarId: session.principalId,
      at,
    });
    return { outcome, code, year: app.registrationYear };
  });
  ctx.log('info', 'account recovered by matching application', {
    applicationId: id,
    outcome: result.outcome,
    registrarId: session.principalId,
  });
  return {
    format: RECOVER_ACCOUNT_FORMAT,
    applicationId: id,
    countyId: ctx.tier.id,
    registrationYear: result.year,
    outcome: result.outcome,
    enrollmentCode: toCodeIssue(result.code),
  };
}

export function registerRegistrarRoutes(app: FastifyInstance, deps: CountyRegistrationDeps): void {
  const { ctx, auth } = deps;
  const registrar = (request: FastifyRequest): Promise<SessionInfo> =>
    auth.requireSession(request, ['registrar']);
  // Enrollment codes and recoveries (shared budget): per client before the session, then per
  // registrar account.
  const codeClientLimiter = clientRateLimiter(RATE_LIMITS.registrarCode, ctx.env, {
    visitorTotal: VISITOR_TOTAL_LIMITS.registrarCode,
  });
  const codeAccountLimiter = clientRateLimiter(RATE_LIMITS.registrarCode, ctx.env);
  const codeWriter = async (request: FastifyRequest): Promise<SessionInfo> => {
    enforceClientRateLimit(codeClientLimiter, request, ctx.env.webMode);
    const session = await registrar(request);
    enforceSubjectRateLimit(
      codeAccountLimiter,
      request,
      ctx.env.webMode,
      `principal:${session.principalId}`,
    );
    return session;
  };

  app.get('/registrar/queue', async (request): Promise<RegistrarQueue> => {
    await registrar(request);
    return withTransaction(
      ctx.pool,
      async (client) => {
        const { submitted, recent } = await listQueue(client);
        const views = await registrarViews(deps, client, [...submitted, ...recent]);
        return {
          countyId: ctx.tier.id,
          submitted: views.slice(0, submitted.length),
          recent: views.slice(submitted.length),
        };
      },
      { isolation: 'repeatable read', readOnly: true },
    );
  });

  app.post('/registrar/applications/:id/approve', async (request) => {
    const session = await registrar(request);
    const id = applicationIdParam(request.params);
    const body = parseOrBadRequest(RegistrarCodeRequestSchema, request.body);
    return approve(deps, session, id, body.acceptLongCodes === true);
  });

  app.post(
    '/registrar/applications/:id/reject',
    async (request): Promise<RegistrarActionResponse> => {
      const session = await registrar(request);
      const id = applicationIdParam(request.params);
      const body = parseOrBadRequest(RejectRequestSchema, request.body);
      const result = await withTransaction(ctx.pool, async (client) => {
        const row = await lockForAction(client, id);
        if (row.status !== 'submitted') throw new HttpError(409, 'invalid_status');
        const at = ctx.now();
        await decideSubmitted(client, {
          id,
          status: 'rejected',
          reason: body.reason,
          registrarId: session.principalId,
          at,
        });
        await insertApplicationEvent(client, {
          applicationId: id,
          status: 'rejected',
          reason: body.reason,
          actor: 'registrar',
          registrarId: session.principalId,
          at,
        });
        return {
          application: await viewOf(deps, client, id),
          enrollmentCode: null,
          stateContacted: false,
        };
      });
      ctx.log('info', 'application rejected by registrar', { applicationId: id });
      return result;
    },
  );

  app.post(
    '/registrar/applications/:id/enrollment-code',
    async (request): Promise<RegistrarActionResponse> => {
      const session = await codeWriter(request);
      const id = applicationIdParam(request.params);
      const body = parseOrBadRequest(RegistrarCodeRequestSchema, request.body);
      const result = await withTransaction(ctx.pool, async (client) => {
        const row = await lockForAction(client, id);
        if (row.status !== 'registered') throw new HttpError(409, 'not_registered');
        if (row.principalId !== null) {
          const summary = (await auth.describePrincipals(client, [row.principalId])).get(
            row.principalId,
          );
          if ((summary?.activePasskeys ?? 0) > 0) throw new HttpError(409, 'already_enrolled');
        }
        // A mailed letter bound to the registration's passphrase (never the registrar's to know).
        const keyId = await codeKeyFor(client, row);
        if (keyId !== null && body.acceptLongCodes !== true) throw longCodeNotAccepted();
        const code = await ensurePrincipalAndCode(deps, client, row, keyId);
        // Who issued it (THREAT_MODEL R-1): the audit trail, not the log, is the record.
        await insertApplicationEvent(client, {
          applicationId: id,
          action: 'enrollment_code_issued',
          status: row.status,
          reason: null,
          actor: 'registrar',
          registrarId: session.principalId,
          at: ctx.now(),
        });
        return {
          application: await viewOf(deps, client, id),
          enrollmentCode: toCodeIssue(code),
          stateContacted: false,
        };
      });
      ctx.log('info', 'enrollment code issued', {
        applicationId: id,
        registrarId: session.principalId,
      });
      return result;
    },
  );

  app.post(
    '/registrar/applications/:id/recover-account',
    async (request): Promise<RecoverAccountResponse> => {
      const session = await codeWriter(request);
      const id = applicationIdParam(request.params);
      const body = parseOrBadRequest(RecoveryRequestSchema, request.body);
      return recoverAccount(deps, session, id, body.acceptLongCodes === true);
    },
  );

  app.post(
    '/registrar/applications/:id/recovery',
    async (request): Promise<RegistrarActionResponse> => {
      const session = await codeWriter(request);
      const id = applicationIdParam(request.params);
      const body = parseOrBadRequest(RecoveryRequestSchema, request.body);
      const result = await withTransaction(ctx.pool, async (client) => {
        const row = await lockForAction(client, id);
        // A voter held for review (pending_review) keeps the passkeys enrolled while registered,
        // so a registrar must still be able to revoke them (e.g. a stolen device). Only a
        // registered voter gets a new code, as with /enrollment-code.
        if (row.status !== 'registered' && row.status !== 'pending_review') {
          throw new HttpError(409, 'not_registered');
        }
        const principalId = row.principalId;
        if (principalId === null) throw new HttpError(409, 'not_enrolled');
        const summary = (await auth.describePrincipals(client, [principalId])).get(principalId);
        if ((summary?.activePasskeys ?? 0) === 0) throw new HttpError(409, 'not_enrolled');
        // A registered voter's code needs the registration's passphrase (the account's newest
        // registered application's key); checked before anything is revoked. A held voter gets
        // no code.
        const keyId =
          row.status === 'registered' ? await passphraseKeyForAccount(client, principalId) : null;
        if (keyId !== null && body.acceptLongCodes !== true) throw longCodeNotAccepted();
        await auth.revokeAllPasskeys(client, { principalId, reason: 'recovery' });
        const code =
          row.status === 'registered'
            ? await auth.issueEnrollmentCode(client, {
                principalId,
                purpose: 'recovery',
                passphraseKeyId: keyId,
              })
            : null;
        await insertApplicationEvent(client, {
          applicationId: id,
          action: 'passkey_recovery',
          status: row.status,
          reason: null,
          actor: 'registrar',
          registrarId: session.principalId,
          at: ctx.now(),
        });
        return {
          application: await viewOf(deps, client, id),
          enrollmentCode: toCodeIssue(code),
          stateContacted: false,
        };
      });
      ctx.log('info', 'passkey recovery', {
        applicationId: id,
        registrarId: session.principalId,
        codeIssued: result.enrollmentCode !== null,
      });
      return result;
    },
  );
}
