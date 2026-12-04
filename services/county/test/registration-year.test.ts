// Phase 5a: county registration per year (spec 5.7) through real aurora + federal apps. Apply takes
// the county's current year (503 year_not_current for a later year, 409 registration_year_passed
// for an earlier one; the limits count per year); GET /applications/:id/registration tells the
// year and the account kind; a new year's registration RENEWS the account of an earlier year with
// the same licence number in this county (same principal, passkeys kept, no new code) unless that
// account already holds the year; approve rejects a passed year (registration_year_passed,
// attributed to the registrar) and refuses a future one; the sync loop re-submits with the year;
// recover-account ("Lost your passkey?") re-proves the details with a fresh application and gives
// the matching registration's account a code. Years move by storing a federal-signed year record at
// each tier (DEMO_YEAR_ENABLED on everywhere here).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type pg from 'pg';
import { layoutOfCounty, regularIdentity, type StateLayout } from '@vs/identities';
import { RATE_LIMITS, withTransaction } from '@vs/server-core';
import {
  ApplicationCreatedSchema,
  ApplicationRegistrationViewSchema,
  calendarYear,
  RecoverAccountResponseSchema,
  RegistrarActionResponseSchema,
  VoterRegistrationsViewSchema,
  VoterRegistrationViewSchema,
  type ApplicationRegistrationView,
  type IdentityInput,
  type RegistrarActionResponse,
} from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { applyStateOutcome } from '../src/extension.js';
import {
  moveYear,
  plainIdentity,
  runOnce,
  startTiers,
  superClient,
  type Tiers,
} from './helpers/tiers.js';

interface Applied {
  id: string;
  token: string;
}

describe(
  'county registration per year (Phase 5a)',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    let tiers: Tiers;
    let db: pg.Client;
    let registrar = '';
    let registrarId = '';
    let layout: StateLayout;
    const Y = calendarYear(new Date());
    // Who registered in Y (filled in as the tests go).
    const people: Record<
      'a' | 'b' | 'd' | 'e' | 'g',
      { identity: IdentityInput; principalId: string | null }
    > = {} as never;

    const federalKey = () => {
      const k = tiers.identities.get('federal');
      assert.ok(k);
      return k;
    };
    const identityN = (n: number): IdentityInput =>
      plainIdentity(regularIdentity(layout, 'pine', n));
    const applyRaw = (body: Record<string, unknown>) =>
      tiers.pine.app.inject({ method: 'POST', url: '/applications', payload: body });
    const apply = async (identity: IdentityInput, year?: number): Promise<Applied> => {
      const res = await applyRaw({
        countyId: 'pine',
        identity,
        ...(year !== undefined ? { registrationYear: year } : {}),
      });
      assert.equal(res.statusCode, 201, res.body);
      const created = ApplicationCreatedSchema.parse(res.json());
      return { id: created.applicationId, token: created.statusToken };
    };
    const registration = async (a: Applied): Promise<ApplicationRegistrationView> => {
      const res = await tiers.pine.app.inject({
        method: 'GET',
        url: `/applications/${a.id}/registration`,
        headers: { authorization: `Bearer ${a.token}` },
      });
      assert.equal(res.statusCode, 200, res.body);
      return ApplicationRegistrationViewSchema.parse(res.json());
    };
    const post = (path: string, body: unknown = {}, authorization = registrar) =>
      tiers.pine.app.inject({
        method: 'POST',
        url: path,
        payload: body as Record<string, unknown>,
        headers: { authorization },
      });
    const approve = async (id: string): Promise<RegistrarActionResponse> => {
      const res = await post(`/registrar/applications/${id}/approve`);
      assert.equal(res.statusCode, 200, res.body);
      return RegistrarActionResponseSchema.parse(res.json());
    };
    const recover = (id: string) =>
      post(`/registrar/applications/${id}/recover-account`, { identityReverified: true });
    const row = async (id: string) =>
      (
        await db.query<{
          status: string;
          reason: string | null;
          principal_id: string | null;
          registration_year: number;
        }>(
          'SELECT status, reason, principal_id, registration_year FROM applications WHERE id = $1',
          [id],
        )
      ).rows[0]!;
    const activePasskeys = async (principalId: string): Promise<number> =>
      (await tiers.auth.describePrincipals(tiers.pine.pool, [principalId])).get(principalId)
        ?.activePasskeys ?? 0;
    const moveAll = async (year: number): Promise<void> => {
      for (const t of [tiers.pine, tiers.aurora, tiers.federal]) {
        assert.ok(t);
        await moveYear(t, federalKey(), year);
      }
    };

    before(async () => {
      tiers = await startTiers({ env: { DEMO_YEAR_ENABLED: 'true' } });
      const r = await tiers.auth.createRegistrar();
      registrar = r.authorization;
      registrarId = r.principalId;
      layout = layoutOfCounty(tiers.cfg, 'pine');
      db = await superClient('county');
    });
    after(async () => {
      await tiers?.close();
      await db?.end();
    });

    it('apply: the current year, with or without registrationYear; later 503, earlier 409', async () => {
      const without = await apply(identityN(150));
      assert.equal((await row(without.id)).registration_year, Y);
      const named = await apply(identityN(151), Y);
      assert.equal((await row(named.id)).registration_year, Y);
      const before = (await db.query('SELECT 1 FROM applications')).rows.length;
      const later = await applyRaw({
        countyId: 'pine',
        identity: identityN(152),
        registrationYear: Y + 1,
      });
      assert.equal(later.statusCode, 503, later.body);
      assert.equal((later.json() as { error: string }).error, 'year_not_current');
      const earlier = await applyRaw({
        countyId: 'pine',
        identity: identityN(152),
        registrationYear: Y - 1,
      });
      assert.equal(earlier.statusCode, 409, earlier.body);
      assert.equal((earlier.json() as { error: string }).error, 'registration_year_passed');
      assert.equal((await db.query('SELECT 1 FROM applications')).rows.length, before);
      // The body check still comes first.
      const bad = await applyRaw({
        countyId: 'pine',
        identity: identityN(152),
        registrationYear: 1,
      });
      assert.equal(bad.statusCode, 400);
    });

    it('GET /applications/:id/registration: the year, no account before a decision; 401 and 404', async () => {
      const a = await apply(identityN(153));
      const v = await registration(a);
      assert.equal(v.format, 'vs-application-registration/v1');
      assert.equal(v.registrationYear, Y);
      assert.equal(v.status, 'submitted');
      assert.equal(v.account, null);
      assert.equal(v.passkeyEnrolled, null);
      const url = `/applications/${a.id}/registration`;
      const none = await tiers.pine.app.inject({ method: 'GET', url });
      assert.equal(none.statusCode, 401);
      const wrong = await tiers.pine.app.inject({
        method: 'GET',
        url,
        headers: { authorization: `Bearer ${'A'.repeat(43)}` },
      });
      assert.equal(wrong.statusCode, 404);
      const unknown = await tiers.pine.app.inject({
        method: 'GET',
        url: `/applications/${randomUUID()}/registration`,
        headers: { authorization: `Bearer ${a.token}` },
      });
      assert.equal(unknown.statusCode, 404);
      assert.deepEqual((unknown.json() as { error: string }).error, 'not_found');
      // No PII in the view.
      const text = JSON.stringify(v);
      for (const value of Object.values(identityN(153))) {
        if (value.length >= 6) assert.ok(!text.includes(value)); // short ones may occur by chance
      }
    });

    it('year Y: new accounts; a second application with the same details is already_registered', async () => {
      // a: registered with a passkey; b: registered, no passkey; d: registered, later held;
      // e: rejected by the DMV; g: registered in Y only.
      for (const [key, n] of [
        ['a', 160],
        ['b', 161],
        ['d', 162],
        ['g', 164],
      ] as const) {
        const identity = identityN(n);
        const app = await apply(identity, Y);
        const r = await approve(app.id);
        assert.equal(r.application.status, 'registered');
        assert.ok(r.enrollmentCode !== null, 'a new account gets a code');
        const principalId = (await row(app.id)).principal_id;
        assert.ok(principalId !== null);
        people[key] = { identity, principalId };
        const v = await registration(app);
        assert.deepEqual([v.account, v.passkeyEnrolled], ['new', false]);
      }
      await tiers.auth.addPasskey(people.a.principalId!);
      const eIdentity = identityN(163);
      const e = await apply({ ...eIdentity, ssn4: eIdentity.ssn4 === '0000' ? '0001' : '0000' });
      assert.equal((await approve(e.id)).application.reason, 'dmv_no_match');
      people.e = { identity: eIdentity, principalId: null };

      const again = await apply(people.a.identity, Y);
      const r = await approve(again.id);
      assert.deepEqual(
        [r.application.status, r.application.reason],
        ['rejected', 'already_registered'],
      );
      const v = await registration(again);
      assert.deepEqual(
        [v.status, v.reason, v.account, v.passkeyEnrolled],
        ['rejected', 'already_registered', null, null],
      );
    });

    const rowOfPrincipal = async (principalId: string) =>
      (
        await db.query<{ id: string }>(
          'SELECT id FROM applications WHERE principal_id = $1 ORDER BY registration_year DESC',
          [principalId],
        )
      ).rows[0]!;

    it('the state behind the county: 503, the application stays approved; the sync loop finishes it', async () => {
      // pine and federal move to Y + 1 first; aurora is still in Y.
      await moveYear(tiers.pine, federalKey(), Y + 1);
      assert.ok(tiers.federal);
      await moveYear(tiers.federal, federalKey(), Y + 1);
      const b = await apply(people.b.identity, Y + 1);
      const r = await approve(b.id);
      assert.equal(r.application.status, 'approved');
      assert.equal(r.stateContacted, false);
      assert.equal(r.enrollmentCode, null);
      assert.ok(tiers.aurora);
      await moveYear(tiers.aurora, federalKey(), Y + 1);
      await runOnce(tiers.pine);
      const after = await row(b.id);
      assert.equal(after.status, 'registered');
      assert.equal(after.registration_year, Y + 1);
      // Renewed: the same account, which still has no passkey.
      assert.equal(after.principal_id, people.b.principalId);
      const v = await registration(b);
      assert.deepEqual([v.account, v.passkeyEnrolled], ['renewal', false]);
      // Its code comes through the normal code request (purpose initial).
      const code = await post(`/registrar/applications/${b.id}/enrollment-code`);
      assert.equal(code.statusCode, 200, code.body);
      assert.equal(
        RegistrarActionResponseSchema.parse(code.json()).enrollmentCode?.purpose,
        'initial',
      );
    });

    it('renewal keeps the account and its passkey: no code; the voter sees both years', async () => {
      const a = await apply(people.a.identity, Y + 1);
      const r = await approve(a.id);
      assert.equal(r.application.status, 'registered');
      assert.equal(r.enrollmentCode, null, 'a renewal gets no code');
      assert.equal((await row(a.id)).principal_id, people.a.principalId);
      assert.equal(await activePasskeys(people.a.principalId!), 1);
      const v = await registration(a);
      assert.deepEqual(
        [v.registrationYear, v.account, v.passkeyEnrolled],
        [Y + 1, 'renewal', true],
      );

      const voter = tiers.auth.header('voter', people.a.principalId!);
      const list = await tiers.pine.app.inject({
        method: 'GET',
        url: '/voter/registrations',
        headers: { authorization: voter },
      });
      assert.equal(list.statusCode, 200, list.body);
      const regs = VoterRegistrationsViewSchema.parse(list.json());
      assert.equal(regs.currentYear, Y + 1);
      assert.deepEqual(
        regs.registrations.map((x) => [x.registrationYear, x.status]),
        [
          [Y + 1, 'registered'],
          [Y, 'registered'],
        ],
      );
      // The old route answers the newest year's application (unchanged shape).
      const one = await tiers.pine.app.inject({
        method: 'GET',
        url: '/voter/registration',
        headers: { authorization: voter },
      });
      assert.equal(VoterRegistrationViewSchema.parse(one.json()).applicationId, a.id);
      // A registrar is not a voter.
      const forbidden = await tiers.pine.app.inject({
        method: 'GET',
        url: '/voter/registrations',
        headers: { authorization: registrar },
      });
      assert.equal(forbidden.statusCode, 403);
    });

    it('an older account held for review is linked; an older rejection starts a new account', async () => {
      // d's Y registration was flagged after registering (as a cross-state match would).
      await db.query(
        `UPDATE applications SET status = 'pending_review', reason = 'cross_state_match'
          WHERE principal_id = $1`,
        [people.d.principalId],
      );
      const d = await apply(people.d.identity, Y + 1);
      assert.equal((await approve(d.id)).application.status, 'registered');
      assert.equal((await row(d.id)).principal_id, people.d.principalId);

      const e = await apply(people.e.identity, Y + 1);
      const r = await approve(e.id);
      assert.equal(r.application.status, 'registered');
      assert.ok(r.enrollmentCode !== null, 'nothing to renew: a new account with a code');
      const v = await registration(e);
      assert.deepEqual([v.account, v.passkeyEnrolled], ['new', false]);
    });

    it('never links an account that already holds the year (logged as an error)', async () => {
      // A second Y + 1 application with a's licence that somehow reached the state's answer.
      const id = randomUUID();
      const i = people.a.identity;
      await db.query(
        `INSERT INTO applications (id, county_id, status, given_name, family_name, date_of_birth,
           address_line1, city, postal_code, licence_number, ssn4, status_token_hash,
           submitted_at, updated_at, decided_at, registration_year)
         VALUES ($1, 'pine', 'approved', $2, $3, $4, $5, $6, $7, $8, $9, $10, now(), now(), now(),
           $11)`,
        [
          id,
          i.givenName,
          i.familyName,
          i.dateOfBirth,
          i.addressLine1,
          i.city,
          i.postalCode,
          i.licenceNumber,
          i.ssn4,
          Buffer.alloc(32, 7),
          Y + 1,
        ],
      );
      const logs: { level: string; message: string; data?: Record<string, unknown> }[] = [];
      await withTransaction(tiers.pine.pool, (client) =>
        applyStateOutcome(
          client,
          id,
          { status: 'registered', statewideId: 'ZZZZ-ZZZZ-ZZZZ-0001', reason: null },
          {
            now: new Date(),
            auth: tiers.auth,
            log: (level, message, data) =>
              void logs.push({ level, message, ...(data ? { data } : {}) }),
          },
        ),
      );
      const after = await row(id);
      assert.equal(after.status, 'registered');
      assert.equal(after.principal_id, null);
      assert.ok(
        logs.some(
          (l) =>
            l.level === 'error' &&
            l.message === 'renewal not linked: the account already holds this year' &&
            l.data?.['applicationId'] === id,
        ),
      );
      // No PII in that line.
      const text = JSON.stringify(logs);
      assert.ok(!text.includes(i.licenceNumber) && !text.includes(i.familyName));
    });

    // ---- recover-account ("Lost your passkey?") ----

    it('recover-account: a matching fresh application gives the account a recovery code', async () => {
      const vehicle = await apply(people.a.identity, Y + 1);
      const res = await recover(vehicle.id);
      assert.equal(res.statusCode, 200, res.body);
      const body = RecoverAccountResponseSchema.parse(res.json());
      assert.equal(body.outcome, 'recovered');
      assert.equal(body.applicationId, vehicle.id);
      assert.equal(body.registrationYear, Y + 1);
      assert.equal(body.enrollmentCode?.purpose, 'recovery');
      assert.equal(await activePasskeys(people.a.principalId!), 0, 'the old passkeys are revoked');
      // No PII and no id of the recovered registration in the answer.
      const target = await rowOfPrincipal(people.a.principalId!);
      const text = res.body;
      assert.ok(!text.includes(target.id));
      for (const value of Object.values(people.a.identity)) {
        if (value.length >= 6) assert.ok(!text.includes(value)); // short ones may occur by chance
      }
      // The vehicle is rejected as a duplicate, by this registrar; the target records the recovery.
      const v = await row(vehicle.id);
      assert.deepEqual(
        [v.status, v.reason, v.principal_id],
        ['rejected', 'duplicate_application', null],
      );
      const events = await db.query<{
        application_id: string;
        action: string;
        actor: string;
        registrar_id: string | null;
      }>(
        `SELECT application_id, action, actor, registrar_id FROM application_events
          WHERE application_id = ANY($1) ORDER BY id DESC LIMIT 2`,
        [[vehicle.id, target.id]],
      );
      assert.deepEqual(
        events.rows.map((e) => [e.application_id, e.action, e.actor, e.registrar_id]).sort(),
        [
          [target.id, 'passkey_recovery', 'registrar', registrarId],
          [vehicle.id, 'status_change', 'registrar', registrarId],
        ].sort(),
      );
      // A decided vehicle cannot be used again.
      const reused = await recover(vehicle.id);
      assert.equal(reused.statusCode, 409);
      assert.equal((reused.json() as { error: string }).error, 'invalid_status');
    });

    it('recover-account: an account without a passkey gets an initial code (code_issued)', async () => {
      const vehicle = await apply(people.e.identity, Y + 1);
      const res = await recover(vehicle.id);
      assert.equal(res.statusCode, 200, res.body);
      const body = RecoverAccountResponseSchema.parse(res.json());
      assert.equal(body.outcome, 'code_issued');
      assert.equal(body.enrollmentCode?.purpose, 'initial');
    });

    it('recover-account refusals: details that differ, no registration this year, unknown id', async () => {
      const a = people.a.identity;
      for (const identity of [
        { ...a, addressLine1: '99 Elsewhere Rd' },
        { ...a, licenceNumber: identityN(170).licenceNumber },
        people.g.identity, // registered in Y only: not renewed for Y + 1
      ]) {
        const vehicle = await apply(identity, Y + 1);
        const res = await recover(vehicle.id);
        assert.equal(res.statusCode, 409, res.body);
        const err = res.json() as { error: string; message: string };
        assert.equal(err.error, 'no_registration');
        assert.equal(
          err.message,
          `no registration of this county for ${Y + 1} matches these details`,
        );
        assert.equal((await row(vehicle.id)).status, 'submitted', 'nothing written');
      }
      const unknown = await recover(randomUUID());
      assert.equal(unknown.statusCode, 404);
      const voter = await post(
        `/registrar/applications/${randomUUID()}/recover-account`,
        { identityReverified: true },
        tiers.auth.header('voter', people.a.principalId!),
      );
      assert.equal(voter.statusCode, 403);
      const bad = await post(`/registrar/applications/${randomUUID()}/recover-account`, {});
      assert.equal(bad.statusCode, 400);
    });

    it('recover-account on a registration held for review: revoke without a code, or 409', async () => {
      const dTarget = await rowOfPrincipal(people.d.principalId!);
      await db.query(
        `UPDATE applications SET status = 'pending_review', reason = 'cross_state_match'
          WHERE id = $1`,
        [dTarget.id],
      );
      // No passkey yet: nothing to revoke, no code while held.
      const first = await apply(people.d.identity, Y + 1);
      const held = await recover(first.id);
      assert.equal(held.statusCode, 409, held.body);
      assert.equal((held.json() as { error: string }).error, 'held_for_review');
      assert.equal((await row(first.id)).status, 'submitted');
      // With a passkey: revoked, held, no code.
      await tiers.auth.addPasskey(people.d.principalId!);
      const res = await recover(first.id);
      assert.equal(res.statusCode, 200, res.body);
      const body = RecoverAccountResponseSchema.parse(res.json());
      assert.equal(body.outcome, 'revoked_held');
      assert.equal(body.enrollmentCode, null);
      assert.equal(await activePasskeys(people.d.principalId!), 0);
    });

    // ---- the year passes ----

    it('approve after the year passed rejects registration_year_passed (by the registrar); a future year is 503', async () => {
      const f = await apply(identityN(180), Y + 1);
      const vehicle = await apply(people.b.identity, Y + 1);
      await moveYear(tiers.pine, federalKey(), Y + 2);
      const r = await approve(f.id);
      assert.deepEqual(
        [r.application.status, r.application.reason, r.stateContacted],
        ['rejected', 'registration_year_passed', false],
      );
      const ev = await db.query<{ actor: string; registrar_id: string | null; reason: string }>(
        `SELECT actor, registrar_id, reason FROM application_events
          WHERE application_id = $1 AND status = 'rejected'`,
        [f.id],
      );
      assert.deepEqual(ev.rows, [
        { actor: 'registrar', registrar_id: registrarId, reason: 'registration_year_passed' },
      ]);
      const passed = await recover(vehicle.id);
      assert.equal(passed.statusCode, 409, passed.body);
      assert.equal((passed.json() as { error: string }).error, 'registration_year_passed');

      const future = await apply(identityN(181));
      await db.query('UPDATE applications SET registration_year = $2 WHERE id = $1', [
        future.id,
        Y + 3,
      ]);
      const res = await post(`/registrar/applications/${future.id}/approve`);
      assert.equal(res.statusCode, 503, res.body);
      assert.equal((res.json() as { error: string }).error, 'year_not_current');
      assert.equal((await row(future.id)).status, 'submitted');
    });

    it('the sync loop: an approved application whose year passed at the state comes back rejected', async () => {
      // pine is in Y + 2, aurora in Y + 1: the approve's registry call is 503 (future at aurora).
      const h = await apply(identityN(182));
      assert.equal((await row(h.id)).registration_year, Y + 2);
      const r = await approve(h.id);
      assert.equal(r.application.status, 'approved');
      assert.equal(r.stateContacted, false);
      // The state jumps past Y + 2 before the loop re-submits.
      assert.ok(tiers.aurora);
      await moveYear(tiers.aurora, federalKey(), Y + 3);
      await runOnce(tiers.pine);
      const after = await row(h.id);
      assert.deepEqual([after.status, after.reason], ['rejected', 'registration_year_passed']);
      const v = await registration(h);
      assert.deepEqual(
        [v.status, v.reason, v.account],
        ['rejected', 'registration_year_passed', null],
      );
    });

    it('the registry body always carries the year (moveAll keeps the tiers in step)', async () => {
      await moveAll(Y + 4);
      const z = await apply(identityN(183), Y + 4);
      assert.equal((await approve(z.id)).application.status, 'registered');
      const { rows } = await db.query<{ registration_year: number }>(
        'SELECT registration_year FROM applications WHERE id = $1',
        [z.id],
      );
      assert.equal(rows[0]?.registration_year, Y + 4);
    });
  },
);

describe(
  'county GET /applications/:id/registration shares the status budget (Phase 5a)',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    let tiers: Tiers;
    before(async () => {
      tiers = await startTiers({
        startState: false,
        startFederal: false,
        pineEnv: { RATE_LIMIT_MULTIPLIER: '1' },
      });
    });
    after(async () => {
      await tiers?.close();
    });

    it('/status and /registration spend one budget of 30 per 10 minutes per client', async () => {
      const layout = layoutOfCounty(tiers.cfg, 'pine');
      const res = await tiers.pine.app.inject({
        method: 'POST',
        url: '/applications',
        payload: { countyId: 'pine', identity: plainIdentity(regularIdentity(layout, 'pine', 5)) },
      });
      assert.equal(res.statusCode, 201, res.body);
      const created = ApplicationCreatedSchema.parse(res.json());
      const hit = (what: 'status' | 'registration') =>
        tiers.pine.app.inject({
          method: 'GET',
          url: `/applications/${created.applicationId}/${what}`,
          headers: { authorization: `Bearer ${created.statusToken}` },
        });
      const max = RATE_LIMITS.applicationStatus.max;
      for (let i = 0; i < max; i++) {
        const r = await hit(i % 2 === 0 ? 'status' : 'registration');
        assert.equal(r.statusCode, 200, `request ${i}: ${r.body}`);
      }
      for (const what of ['status', 'registration'] as const) {
        const limited = await hit(what);
        assert.equal(limited.statusCode, 429, limited.body);
        assert.equal((limited.json() as { error: string }).error, 'rate_limited');
      }
    });
  },
);
