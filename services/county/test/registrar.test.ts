// The registrar portal routes (spec 9.2, 11.3) through real aurora + federal apps: approve (DMV,
// registry, federal, enrollment code), reject, peer failures, enrollment-code and recovery rules,
// registrar scope (THREAT_MODEL G1), and the voter's own registration view.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type pg from 'pg';
import {
  layoutOfCounty,
  namesakeIdentity,
  regularIdentity,
  type StateLayout,
} from '@vs/identities';
import {
  ApplicationCreatedSchema,
  BoardPageSchema,
  RegistrarActionResponseSchema,
  RegistrarQueueSchema,
  VoterRegistrationViewSchema,
  type IdentityInput,
  type RegistrarActionResponse,
} from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { plainIdentity, runOnce, startTiers, superClient, type Tiers } from './helpers/tiers.js';

const CODE_RE = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

describe('county registrar', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let tiers: Tiers;
  let db: pg.Client;
  let registrar = '';
  let registrarId = '';
  let layout: StateLayout;
  let n = 100;
  let failRegistry = false;

  // Pine's outgoing calls, with a switch that fails POST /registry only.
  const pineFetch: typeof fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (failRegistry && new URL(url).pathname === '/registry') {
      return Promise.reject(new TypeError('simulated network failure'));
    }
    return fetch(input, init);
  };

  const nextRegular = (): IdentityInput => {
    n += 1;
    return plainIdentity(regularIdentity(layout, 'pine', n));
  };
  const applyFor = async (identity: IdentityInput): Promise<string> => {
    const res = await tiers.pine.app.inject({
      method: 'POST',
      url: '/applications',
      payload: { countyId: 'pine', identity },
    });
    assert.equal(res.statusCode, 201, res.body);
    return ApplicationCreatedSchema.parse(res.json()).applicationId;
  };
  const post = (path: string, body: unknown = {}, authorization = registrar) =>
    tiers.pine.app.inject({
      method: 'POST',
      url: path,
      payload: body as Record<string, unknown>,
      headers: { authorization },
    });
  const action = async (
    id: string,
    verb: string,
    body: unknown = {},
  ): Promise<RegistrarActionResponse> => {
    const res = await post(`/registrar/applications/${id}/${verb}`, body);
    assert.equal(res.statusCode, 200, res.body);
    return RegistrarActionResponseSchema.parse(res.json());
  };
  const expectError = async (
    id: string,
    verb: string,
    status: number,
    code: string,
    body: unknown = {},
  ): Promise<void> => {
    const res = await post(`/registrar/applications/${id}/${verb}`, body);
    assert.equal(res.statusCode, status, res.body);
    assert.equal((res.json() as { error: string }).error, code);
  };
  const eventsOf = async (id: string) => {
    const { rows } = await db.query(
      `SELECT status, reason, actor, registrar_id IS NOT NULL AS by_registrar
       FROM application_events WHERE application_id = $1 ORDER BY id`,
      [id],
    );
    return rows.map((r) => [r.status, r.reason, r.actor, r.by_registrar]);
  };
  const actionsOf = async (id: string) => {
    const { rows } = await db.query(
      `SELECT action, status, actor, registrar_id FROM application_events
        WHERE application_id = $1 AND action <> 'status_change' ORDER BY id`,
      [id],
    );
    return rows.map((r) => [r.action, r.status, r.actor, r.registrar_id]);
  };
  const statusOf = async (id: string) => {
    const { rows } = await db.query(
      'SELECT status, reason, statewide_id, principal_id FROM applications WHERE id = $1',
      [id],
    );
    return rows[0];
  };

  before(async () => {
    tiers = await startTiers({ pineFetch });
    layout = layoutOfCounty(tiers.cfg, 'pine');
    const r = await tiers.auth.createRegistrar();
    registrar = r.authorization;
    registrarId = r.principalId;
    db = await superClient('county');
  });
  after(async () => {
    await tiers?.close();
    await db?.end();
  });

  it('approve: DMV match, registry, federal -> registered with a one-time enrollment code', async () => {
    const identity = nextRegular();
    const id = await applyFor(identity);
    const before = Date.now();
    const r = await action(id, 'approve');
    assert.equal(r.stateContacted, true);
    assert.equal(r.application.status, 'registered');
    assert.equal(r.application.reason, null);
    assert.deepEqual(r.application.identity, identity);
    assert.ok(r.application.statewideId !== null);
    assert.ok(r.application.decidedAt !== null);
    assert.ok(r.enrollmentCode !== null);
    assert.match(r.enrollmentCode.code, CODE_RE);
    assert.equal(r.enrollmentCode.purpose, 'initial');
    const ttl = Date.parse(r.enrollmentCode.expiresAt) - before;
    assert.ok(ttl > 890_000 && ttl <= 905_000, String(ttl));
    assert.deepEqual(r.application.enrollment, {
      principalCreated: true,
      activePasskeys: 0,
      activeCodeExpiresAt: r.enrollmentCode.expiresAt,
    });

    const row = await statusOf(id);
    assert.equal(row.status, 'registered');
    assert.equal(row.statewide_id, r.application.statewideId);
    assert.ok(row.principal_id !== null);
    const p = await db.query('SELECT role, county_id FROM principals WHERE id = $1', [
      row.principal_id,
    ]);
    assert.deepEqual(p.rows[0], { role: 'voter', county_id: 'pine' });
    assert.deepEqual(await eventsOf(id), [
      ['submitted', null, 'applicant', false],
      ['approved', null, 'registrar', true],
      ['registered', null, 'state', false],
    ]);
    const decided = await db.query('SELECT decided_by FROM applications WHERE id = $1', [id]);
    assert.equal(decided.rows[0].decided_by, registrarId);

    // A second approve is refused.
    await expectError(id, 'approve', 409, 'invalid_status');
    await expectError(id, 'reject', 409, 'invalid_status', { reason: 'other' });

    // The voter sees their registration.
    const voter = await tiers.pine.app.inject({
      method: 'GET',
      url: '/voter/registration',
      headers: { authorization: tiers.auth.header('voter', row.principal_id as string) },
    });
    assert.equal(voter.statusCode, 200);
    assert.deepEqual(VoterRegistrationViewSchema.parse(voter.json()), {
      countyId: 'pine',
      applicationId: id,
      status: 'registered',
      reason: null,
      statewideId: r.application.statewideId,
    });
  });

  it('reject: only from submitted, with the registrar reason', async () => {
    const id = await applyFor(nextRegular());
    await expectError(id, 'reject', 400, 'bad_request', { reason: 'dmv_no_match' });
    const r = await action(id, 'reject', { reason: 'identity_not_verified' });
    assert.equal(r.application.status, 'rejected');
    assert.equal(r.application.reason, 'identity_not_verified');
    assert.equal(r.enrollmentCode, null);
    assert.equal(r.stateContacted, false);
    assert.deepEqual(await eventsOf(id), [
      ['submitted', null, 'applicant', false],
      ['rejected', 'identity_not_verified', 'registrar', true],
    ]);
    await expectError(id, 'approve', 409, 'invalid_status');
    await expectError(id, 'reject', 409, 'invalid_status', { reason: 'other' });
  });

  it('approve with a DMV mismatch rejects dmv_no_match', async () => {
    const identity = { ...nextRegular(), postalCode: '00001' };
    const id = await applyFor(identity);
    const r = await action(id, 'approve');
    assert.equal(r.stateContacted, true);
    assert.equal(r.application.status, 'rejected');
    assert.equal(r.application.reason, 'dmv_no_match');
    assert.equal(r.enrollmentCode, null);
    assert.deepEqual(await eventsOf(id), [
      ['submitted', null, 'applicant', false],
      ['rejected', 'dmv_no_match', 'state', false],
    ]);
  });

  it('a namesake is held for review: no code, and no code can be issued', async () => {
    const regular = plainIdentity(regularIdentity(layout, 'pine', 0));
    assert.equal(
      (await action(await applyFor(regular), 'approve')).application.status,
      'registered',
    );
    const id = await applyFor(plainIdentity(namesakeIdentity(layout, 'pine', 0)));
    const r = await action(id, 'approve');
    assert.equal(r.application.status, 'pending_review');
    assert.equal(r.application.reason, 'same_name_and_dob');
    assert.equal(r.enrollmentCode, null);
    assert.equal(r.application.enrollment.principalCreated, false);
    await expectError(id, 'enrollment-code', 409, 'not_registered');
    // Nothing was ever enrolled, so there is nothing to recover.
    await expectError(id, 'recovery', 409, 'not_enrolled', { identityReverified: true });
  });

  it('S11: the same person applying twice is rejected already_registered at the state', async () => {
    const identity = nextRegular();
    assert.equal(
      (await action(await applyFor(identity), 'approve')).application.status,
      'registered',
    );
    const second = await action(await applyFor(identity), 'approve');
    assert.equal(second.stateContacted, true);
    assert.equal(second.application.status, 'rejected');
    assert.equal(second.application.reason, 'already_registered');
    assert.equal(second.application.statewideId, null);
    assert.equal(second.enrollmentCode, null);
  });

  it('state down at the DMV step: 503 and nothing written', async () => {
    const id = await applyFor(nextRegular());
    await tiers.stopAurora();
    try {
      await expectError(id, 'approve', 503, 'state_unavailable');
      assert.equal((await statusOf(id)).status, 'submitted');
      assert.deepEqual(await eventsOf(id), [['submitted', null, 'applicant', false]]);
    } finally {
      await tiers.startAurora();
    }
    assert.equal((await action(id, 'approve')).application.status, 'registered');
  });

  it('registry unreachable after the DMV step: approved, then the sync loop registers it', async () => {
    const id = await applyFor(nextRegular());
    failRegistry = true;
    let r: RegistrarActionResponse;
    try {
      r = await action(id, 'approve');
      assert.equal(r.stateContacted, false);
      assert.equal(r.application.status, 'approved');
      assert.equal(r.enrollmentCode, null);
      // The loop cannot reach the registry either.
      await runOnce(tiers.pine);
      assert.equal((await statusOf(id)).status, 'approved');
    } finally {
      failRegistry = false;
    }
    await runOnce(tiers.pine);
    const row = await statusOf(id);
    assert.equal(row.status, 'registered');
    assert.ok(row.statewide_id !== null);
    // The loop never creates a principal or a code; the registrar issues one.
    assert.equal(row.principal_id, null);
    const issued = await action(id, 'enrollment-code');
    assert.equal(issued.stateContacted, false);
    assert.ok(issued.enrollmentCode !== null);
    assert.equal(issued.enrollmentCode.purpose, 'initial');
    assert.equal(issued.application.enrollment.principalCreated, true);
  });

  it('enrollment codes: not_registered, re-issue supersedes, already_enrolled', async () => {
    const submitted = await applyFor(nextRegular());
    await expectError(submitted, 'enrollment-code', 409, 'not_registered');

    const id = await applyFor(nextRegular());
    const first = await action(id, 'approve');
    assert.ok(first.enrollmentCode !== null);
    const second = await action(id, 'enrollment-code');
    assert.ok(second.enrollmentCode !== null);
    assert.notEqual(second.enrollmentCode.code, first.enrollmentCode.code);
    const principalId = (await statusOf(id)).principal_id as string;
    const codes = await db.query(
      'SELECT superseded_at IS NOT NULL AS superseded FROM enrollment_codes WHERE principal_id = $1 ORDER BY created_at, superseded_at NULLS LAST',
      [principalId],
    );
    assert.deepEqual(
      codes.rows.map((c) => c.superseded),
      [true, false],
    );

    // Who issued it is on the append-only audit trail (R-1); the approve's code is covered by the
    // approve event itself.
    assert.deepEqual(await actionsOf(id), [
      ['enrollment_code_issued', 'registered', 'registrar', registrarId],
    ]);

    await tiers.auth.addPasskey(principalId);
    await expectError(id, 'enrollment-code', 409, 'already_enrolled');
    assert.equal((await actionsOf(id)).length, 1);
  });

  it('recovery: not_enrolled without a passkey; with one, revokes and issues a recovery code', async () => {
    const id = await applyFor(nextRegular());
    await action(id, 'approve');
    await expectError(id, 'recovery', 400, 'bad_request', {});
    await expectError(id, 'recovery', 400, 'bad_request', { identityReverified: false });
    await expectError(id, 'recovery', 409, 'not_enrolled', { identityReverified: true });

    const principalId = (await statusOf(id)).principal_id as string;
    await tiers.auth.addPasskey(principalId);
    await tiers.auth.addPasskey(principalId);
    const r = await action(id, 'recovery', { identityReverified: true });
    assert.equal(r.stateContacted, false);
    assert.ok(r.enrollmentCode !== null);
    assert.equal(r.enrollmentCode.purpose, 'recovery');
    assert.equal(r.application.enrollment.activePasskeys, 0);
    assert.equal(r.application.enrollment.activeCodeExpiresAt, r.enrollmentCode.expiresAt);
    const board = await tiers.pine.app.inject({ method: 'GET', url: '/board?limit=500' });
    const page = BoardPageSchema.parse(board.json());
    const revokes = page.entries.filter((e) => e.entryType === 'credential_revoke');
    assert.deepEqual(revokes[revokes.length - 1]?.body, {
      countyId: 'pine',
      role: 'voter',
      reason: 'recovery',
      credentials: 2,
    });
    await expectError(id, 'recovery', 409, 'not_enrolled', { identityReverified: true });
    // The recovery names the registrar who did it (R-1).
    assert.deepEqual(await actionsOf(id), [
      ['passkey_recovery', 'registered', 'registrar', registrarId],
    ]);
  });

  it('the queue lists submitted oldest first and everything else newest first', async () => {
    const a = await applyFor(nextRegular());
    const b = await applyFor(nextRegular());
    const res = await tiers.pine.app.inject({
      method: 'GET',
      url: '/registrar/queue',
      headers: { authorization: registrar },
    });
    assert.equal(res.statusCode, 200);
    const q = RegistrarQueueSchema.parse(res.json());
    assert.equal(q.countyId, 'pine');
    assert.ok(q.submitted.every((x) => x.status === 'submitted'));
    const ids = q.submitted.map((x) => x.applicationId);
    assert.ok(ids.includes(a) && ids.includes(b), 'both are queued');
    // Oldest first; two applications in the same millisecond fall back to id order (uuids compare
    // like their lowercase hex text), so the test does not depend on the wall clock ticking.
    const at = (id: string) => q.submitted.find((x) => x.applicationId === id)!.submittedAt;
    const aFirst = at(a) < at(b) || (at(a) === at(b) && a < b);
    assert.equal(ids.indexOf(a) < ids.indexOf(b), aFirst, JSON.stringify({ a, b, ids }));
    const submittedAt = q.submitted.map((x) => x.submittedAt);
    assert.deepEqual(submittedAt, [...submittedAt].sort());
    assert.ok(q.recent.length > 0 && q.recent.every((x) => x.status !== 'submitted'));
    const updated = q.recent.map((x) => x.updatedAt);
    assert.deepEqual(updated, [...updated].sort().reverse());
  });

  it('only this county registrars: 401 without a session, 403 for others', async () => {
    const id = await applyFor(nextRegular());
    const cedarRegistrar = await tiers.auth.createRegistrar('cedar');
    const voterId = randomUUID();
    await db.query(
      `INSERT INTO principals (id, role, county_id, user_handle, label)
       VALUES ($1::uuid, 'voter', 'pine', decode(md5($1::text) || md5($1::text), 'hex'), 'pine-voter-x')`,
      [voterId],
    );
    const cases: [string | undefined, number, string][] = [
      [undefined, 401, 'unauthenticated'],
      ['Bearer nonsense', 401, 'unauthenticated'],
      [cedarRegistrar.authorization, 403, 'forbidden'],
      [tiers.auth.header('voter', voterId), 403, 'forbidden'],
    ];
    for (const [authorization, status, code] of cases) {
      for (const req of [
        { method: 'GET' as const, url: '/registrar/queue' },
        { method: 'POST' as const, url: `/registrar/applications/${id}/approve`, payload: {} },
      ]) {
        const res = await tiers.pine.app.inject({
          ...req,
          headers: authorization === undefined ? {} : { authorization },
        });
        assert.equal(res.statusCode, status, `${req.url} ${res.body}`);
        assert.equal((res.json() as { error: string }).error, code);
      }
    }
    const expired = await tiers.auth.createRegistrar();
    tiers.auth.expire(expired.principalId);
    const res = await post(`/registrar/applications/${id}/approve`, {}, expired.authorization);
    assert.equal(res.statusCode, 401);
    assert.equal((res.json() as { error: string }).error, 'session_expired');
    assert.equal((await statusOf(id)).status, 'submitted');

    // Unknown and non-UUID ids are not found; a registrar cannot reach the voter view.
    await expectError(randomUUID(), 'approve', 404, 'not_found');
    await expectError('nope', 'approve', 404, 'not_found');
    const voterView = await tiers.pine.app.inject({
      method: 'GET',
      url: '/voter/registration',
      headers: { authorization: registrar },
    });
    assert.equal(voterView.statusCode, 403);
    const noApplication = await tiers.pine.app.inject({
      method: 'GET',
      url: '/voter/registration',
      headers: { authorization: tiers.auth.header('voter', voterId) },
    });
    assert.equal(noApplication.statusCode, 404);
  });

  it('no PII on the public board', async () => {
    const res = await tiers.pine.app.inject({ method: 'GET', url: '/board?limit=500' });
    const text = res.body;
    for (let i = 0; i <= n; i++) {
      const id = regularIdentity(layout, 'pine', i);
      for (const v of [id.familyName, id.licenceNumber, id.addressLine1]) {
        assert.ok(!text.includes(v), v);
      }
    }
    const page = BoardPageSchema.parse(res.json());
    for (const e of page.entries) {
      if (e.entryType === 'credential_enroll') {
        assert.deepEqual(Object.keys(e.body as object).sort(), ['countyId', 'role', 'via']);
      }
    }
  });
});
