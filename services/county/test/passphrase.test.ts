// The enrollment passphrase at the county (DESIGN 5, 6; passphrase spec 5.6, 5.7): the application
// stores the passphrase key; a voter code is bound to the right key (approve, enrollment-code,
// renewal, recover-account, the older recovery route), is 16 characters and 14 days, and is only
// ever answered to a request that opts in (acceptLongCodes); the old site's bodies still work for
// legacy registrations; five wrong passphrases cancel a code and the county records it on the
// application that owns the key. Pine runs the fake AuthService (it stores codes exactly like the
// real one); the proof checks run on a second pine app with the real AuthService and the county's
// hooks, on the same database.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { b64uToBytes, bytesToB64u, ed25519PublicKey, randomBytes } from '@vs/crypto/ledger';
import { signEnrollProof } from '@vs/crypto/passphrase';
import { layoutOfCounty, regularIdentity, type StateLayout } from '@vs/identities';
import {
  buildTierApp,
  withTransaction,
  type ExtensionLogLevel,
  type TierContext,
} from '@vs/server-core';
import { createAuthService, MAILED_CODE_TTL_MS } from '@vs/server-core/auth';
import {
  ApplicationCreatedSchema,
  calendarYear,
  PASSPHRASE_KDF,
  PASSPHRASE_MISMATCH_MESSAGE,
  PassphraseChallengeResponseSchema,
  parseEnrollmentCode,
  RecoverAccountResponseSchema,
  RegistrarActionResponseSchema,
  type IdentityInput,
  type PassphraseKey,
  type RegistrarActionResponse,
} from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { countyAuthHooks } from '../src/registration/code-events.js';
import { moveYear, plainIdentity, startTiers, superClient, type Tiers } from './helpers/tiers.js';

const LONG_CODE_RE =
  /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;
const SHORT_CODE_RE = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;
const LONG_CODE_MESSAGE =
  'this registration has a passphrase, so its code has 16 characters; reload the page and try again';

interface Applied {
  id: string;
  token: string;
  seed: Uint8Array | null;
  key: PassphraseKey | null;
}

function newKey(): { seed: Uint8Array; key: PassphraseKey } {
  // The simulator's shortcut: a random seed instead of Argon2id over a passphrase (the county
  // cannot tell the difference).
  const seed = randomBytes(32);
  return {
    seed,
    key: {
      publicKey: bytesToB64u(ed25519PublicKey(seed)),
      kdf: { ...PASSPHRASE_KDF, salt: bytesToB64u(randomBytes(16)) },
    },
  };
}

describe(
  'county enrollment passphrase',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    let tiers: Tiers;
    let db: pg.Client;
    let registrar = '';
    let layout: StateLayout;
    let real: FastifyInstance; // pine with the real AuthService and the county's hooks
    const realLogs: { level: ExtensionLogLevel; message: string; data: unknown }[] = [];
    const Y = calendarYear(new Date());
    let n = 20; // regularIdentity indexes 0..199 (the seeded DMV records)

    const nextIdentity = (): IdentityInput => plainIdentity(regularIdentity(layout, 'pine', n++));
    const applyRaw = (body: Record<string, unknown>) =>
      tiers.pine.app.inject({ method: 'POST', url: '/applications', payload: body });
    const apply = async (
      identity: IdentityInput,
      o: { withKey?: boolean; year?: number } = {},
    ): Promise<Applied> => {
      const k = o.withKey === false ? null : newKey();
      const res = await applyRaw({
        countyId: 'pine',
        identity,
        ...(o.year !== undefined ? { registrationYear: o.year } : {}),
        ...(k !== null ? { passphraseKey: k.key } : {}),
      });
      assert.equal(res.statusCode, 201, res.body);
      // The answer's shape is the one the old site parses (strict schema).
      const created = ApplicationCreatedSchema.parse(res.json());
      return {
        id: created.applicationId,
        token: created.statusToken,
        seed: k?.seed ?? null,
        key: k?.key ?? null,
      };
    };
    const post = (path: string, body: unknown = {}, authorization = registrar) =>
      tiers.pine.app.inject({
        method: 'POST',
        url: path,
        payload: body as Record<string, unknown>,
        headers: { authorization },
      });
    const approve = async (id: string, body: unknown = {}): Promise<RegistrarActionResponse> => {
      const res = await post(`/registrar/applications/${id}/approve`, body);
      assert.equal(res.statusCode, 200, res.body);
      return RegistrarActionResponseSchema.parse(res.json());
    };
    const appRow = async (id: string) =>
      (
        await db.query<{
          status: string;
          principal_id: string | null;
          passphrase_key_id: string | null;
        }>('SELECT status, principal_id, passphrase_key_id FROM applications WHERE id = $1', [id])
      ).rows[0]!;
    /** The newest open code of a principal, as stored. */
    const openCode = async (principalId: string) =>
      (
        await db.query<{
          passphrase_key_id: string | null;
          purpose: string;
          code_hash_version: number;
          ttl: string;
        }>(
          `SELECT passphrase_key_id, purpose, code_hash_version,
                  (extract(epoch FROM expires_at - created_at) * 1000)::bigint::text AS ttl
             FROM enrollment_codes
            WHERE principal_id = $1 AND used_at IS NULL AND superseded_at IS NULL`,
          [principalId],
        )
      ).rows;
    const counts = async () =>
      (
        await db.query<{ codes: number; principals: number; events: number; keys: number }>(
          `SELECT (SELECT count(*) FROM enrollment_codes)::int AS codes,
                  (SELECT count(*) FROM principals)::int AS principals,
                  (SELECT count(*) FROM application_events)::int AS events,
                  (SELECT count(*) FROM passphrase_keys)::int AS keys`,
        )
      ).rows[0]!;
    const expect409 = (res: { statusCode: number; body: string; json(): unknown }) => {
      assert.equal(res.statusCode, 409, res.body);
      assert.deepEqual(res.json(), { error: 'long_code_not_accepted', message: LONG_CODE_MESSAGE });
    };
    /** An application registered with an account and a code bound to its key (opt-in). */
    const registeredWithKey = async () => {
      const a = await apply(nextIdentity());
      const r = await approve(a.id, { acceptLongCodes: true });
      assert.equal(r.application.status, 'registered');
      const principalId = (await appRow(a.id)).principal_id;
      assert.ok(principalId !== null && r.enrollmentCode !== null);
      return { ...a, principalId, code: r.enrollmentCode.code };
    };

    const identityOf = async (id: string): Promise<IdentityInput> =>
      plainIdentity(
        (
          await db.query<IdentityInput & Record<string, string>>(
            `SELECT given_name AS "givenName", family_name AS "familyName",
                    date_of_birth::text AS "dateOfBirth", address_line1 AS "addressLine1", city,
                    postal_code AS "postalCode", licence_number AS "licenceNumber", ssn4
               FROM applications WHERE id = $1`,
            [id],
          )
        ).rows[0]!,
      );

    before(async () => {
      tiers = await startTiers({ env: { DEMO_YEAR_ENABLED: 'true' } });
      registrar = (await tiers.auth.createRegistrar()).authorization;
      layout = layoutOfCounty(tiers.cfg, 'pine');
      db = await superClient('county');
      // A second pine app on the same database: the real AuthService with the county's hooks.
      const ctx: TierContext = {
        ...tiers.pine.ctx,
        log: (level, message, data) => realLogs.push({ level, message, data }),
      };
      const auth = createAuthService(ctx, countyAuthHooks(ctx));
      const identity = tiers.identities.get('pine');
      assert.ok(identity);
      real = buildTierApp({
        tier: ctx.tier,
        jurisdictions: tiers.cfg,
        identity,
        pool: tiers.pine.pool,
        board: ctx.board,
        reconciler: null,
        logger: false,
        extensions: [auth.extension],
        env: ctx.env,
      });
      await real.ready();
    });
    after(async () => {
      await real?.close();
      await tiers?.close();
      await db?.end();
    });

    // ---- apply ----

    it('apply with a key stores the key and points the application at it', async () => {
      const before = await counts();
      const a = await apply(nextIdentity());
      const row = await appRow(a.id);
      assert.ok(row.passphrase_key_id !== null);
      const { rows } = await db.query<{
        public_key: Buffer;
        salt: Buffer;
        kdf: string;
        kdf_version: number;
        memory_kib: number;
        iterations: number;
        parallelism: number;
      }>('SELECT * FROM passphrase_keys WHERE id = $1', [row.passphrase_key_id]);
      const k = rows[0]!;
      assert.equal(bytesToB64u(Uint8Array.from(k.public_key)), a.key?.publicKey);
      assert.equal(bytesToB64u(Uint8Array.from(k.salt)), a.key?.kdf.salt);
      assert.deepEqual(
        [k.kdf, k.kdf_version, k.memory_kib, k.iterations, k.parallelism],
        ['argon2id', 19, 32768, 3, 1],
      );
      assert.equal((await counts()).keys, before.keys + 1);
    });

    it('apply with an invalid key: 400 invalid_passphrase_key or bad_request, nothing written', async () => {
      const before = await counts();
      const identity = nextIdentity();
      const salt = bytesToB64u(randomBytes(16));
      const identityPoint = new Uint8Array(32);
      identityPoint[0] = 1; // small order
      for (const publicKey of [identityPoint, new Uint8Array(32).fill(0xff)]) {
        const res = await applyRaw({
          countyId: 'pine',
          identity,
          passphraseKey: { publicKey: bytesToB64u(publicKey), kdf: { ...PASSPHRASE_KDF, salt } },
        });
        assert.equal(res.statusCode, 400, res.body);
        assert.deepEqual(res.json(), {
          error: 'invalid_passphrase_key',
          message: 'the passphrase key is not a valid Ed25519 public key',
        });
      }
      // Parameters outside the bounds never reach the county's code (schema: bad_request).
      const good = newKey().key;
      for (const kdf of [
        { ...good.kdf, memoryKiB: 1024 },
        { ...good.kdf, iterations: 1 },
        { ...good.kdf, salt: bytesToB64u(randomBytes(15)) },
      ]) {
        const res = await applyRaw({
          countyId: 'pine',
          identity,
          passphraseKey: { ...good, kdf },
        });
        assert.equal(res.statusCode, 400, res.body);
        assert.equal((res.json() as { error: string }).error, 'bad_request');
      }
      const after = await counts();
      assert.equal(after.keys, before.keys);
      assert.equal(
        (
          await db.query<{ n: number }>(
            'SELECT count(*)::int AS n FROM applications WHERE licence_number = $1',
            [identity.licenceNumber],
          )
        ).rows[0]?.n,
        0,
      );
    });

    it('without a key (the old site): a legacy registration with a 12-character, 15-minute code', async () => {
      const a = await apply(nextIdentity(), { withKey: false });
      assert.equal((await appRow(a.id)).passphrase_key_id, null);
      const r = await approve(a.id); // the old site's body: {}
      assert.match(r.enrollmentCode?.code ?? '', SHORT_CODE_RE);
      const principalId = (await appRow(a.id)).principal_id!;
      assert.deepEqual(await openCode(principalId), [
        { passphrase_key_id: null, purpose: 'initial', code_hash_version: 2, ttl: '900000' },
      ]);
      // The other old-site bodies still work for it.
      const again = await post(`/registrar/applications/${a.id}/enrollment-code`, {});
      assert.equal(again.statusCode, 200, again.body);
      assert.match(
        RegistrarActionResponseSchema.parse(again.json()).enrollmentCode?.code ?? '',
        SHORT_CODE_RE,
      );
      await tiers.auth.addPasskey(principalId);
      const rec = await post(`/registrar/applications/${a.id}/recovery`, {
        identityReverified: true,
      });
      assert.equal(rec.statusCode, 200, rec.body);
      assert.match(
        RegistrarActionResponseSchema.parse(rec.json()).enrollmentCode?.code ?? '',
        SHORT_CODE_RE,
      );
    });

    // ---- approve and enrollment-code ----

    it('approve with the opt-in: a 16-character, 14-day code bound to the application key', async () => {
      const a = await registeredWithKey();
      assert.match(a.code, LONG_CODE_RE);
      const row = await appRow(a.id);
      assert.deepEqual(await openCode(a.principalId), [
        {
          passphrase_key_id: row.passphrase_key_id,
          purpose: 'initial',
          code_hash_version: 2,
          ttl: String(MAILED_CODE_TTL_MS),
        },
      ]);
    });

    it('approve without the opt-in: registered, but no account and no code (enrollmentCode null)', async () => {
      const a = await apply(nextIdentity());
      const before = await counts();
      const r = await approve(a.id, {});
      assert.equal(r.application.status, 'registered');
      assert.equal(r.enrollmentCode, null);
      assert.equal(r.application.enrollment.principalCreated, false);
      assert.equal((await appRow(a.id)).principal_id, null);
      const after = await counts();
      assert.equal(after.codes, before.codes);
      assert.equal(after.principals, before.principals);
      // A later code request issues it: refused without the opt-in, nothing written ...
      expect409(await post(`/registrar/applications/${a.id}/enrollment-code`, {}));
      const still = await counts();
      assert.deepEqual(
        [still.codes, still.principals, still.events],
        [after.codes, after.principals, after.events],
      );
      assert.equal((await appRow(a.id)).principal_id, null);
      // ... and with it: the account, the bound code and the audit event.
      const res = await post(`/registrar/applications/${a.id}/enrollment-code`, {
        acceptLongCodes: true,
      });
      assert.equal(res.statusCode, 200, res.body);
      const body = RegistrarActionResponseSchema.parse(res.json());
      assert.match(body.enrollmentCode?.code ?? '', LONG_CODE_RE);
      const row = await appRow(a.id);
      assert.ok(row.principal_id !== null);
      assert.equal((await openCode(row.principal_id))[0]?.passphrase_key_id, row.passphrase_key_id);
      // acceptLongCodes must be true or absent.
      const bad = await post(`/registrar/applications/${a.id}/enrollment-code`, {
        acceptLongCodes: false,
      });
      assert.equal(bad.statusCode, 400);
    });

    // ---- renewal ----

    it('renewal without a passkey: the code needs the renewal application key', async () => {
      const first = await registeredWithKey(); // year Y, never enrolled
      const federal = tiers.identities.get('federal');
      assert.ok(federal && tiers.aurora && tiers.federal);
      for (const t of [tiers.pine, tiers.aurora, tiers.federal]) await moveYear(t, federal, Y + 1);
      const renewal = await apply(await identityOf(first.id), { year: Y + 1 });
      const r = await approve(renewal.id, { acceptLongCodes: true });
      assert.equal(r.application.status, 'registered');
      assert.equal(r.enrollmentCode, null, 'a renewal is linked to the account: no code here');
      const row = await appRow(renewal.id);
      assert.equal(row.principal_id, first.principalId);
      assert.notEqual(row.passphrase_key_id, (await appRow(first.id)).passphrase_key_id);
      // The account has no passkey, so a code request on either year is bound to the renewal's key.
      expect409(await post(`/registrar/applications/${renewal.id}/enrollment-code`, {}));
      for (const id of [renewal.id, first.id]) {
        const res = await post(`/registrar/applications/${id}/enrollment-code`, {
          acceptLongCodes: true,
        });
        assert.equal(res.statusCode, 200, res.body);
        assert.deepEqual(
          (await openCode(first.principalId)).map((c) => c.passphrase_key_id),
          [row.passphrase_key_id],
        );
      }
    });

    it('a renewal held for review never decides the key; once registered it does (review PP-2)', async () => {
      const voter = await registeredWithKey(); // never enrolled
      const voterKey = (await appRow(voter.id)).passphrase_key_id;
      // A later-year application on the same account, filed with someone else's passphrase key and
      // held for review by federal (e.g. same name and date of birth): made directly in the
      // database, as applyStateOutcome links a held renewal to the account.
      const other = await registeredWithKey();
      const otherKey = (await appRow(other.id)).passphrase_key_id;
      const { rows } = await db.query<{ y: number }>(
        'SELECT registration_year AS y FROM applications WHERE id = $1',
        [voter.id],
      );
      await db.query(
        `UPDATE applications SET principal_id = $2, registration_year = $3,
                status = 'pending_review', reason = 'same_name_and_dob'
          WHERE id = $1`,
        [other.id, voter.principalId, rows[0]!.y + 1],
      );
      const issue = async () => {
        const res = await post(`/registrar/applications/${voter.id}/enrollment-code`, {
          acceptLongCodes: true,
        });
        assert.equal(res.statusCode, 200, res.body);
        return (await openCode(voter.principalId)).map((c) => c.passphrase_key_id);
      };
      assert.deepEqual(await issue(), [voterKey], "the registration's own passphrase");
      // Registered after review: it is the account's newest registration, so its key decides.
      await db.query(`UPDATE applications SET status = 'registered', reason = NULL WHERE id = $1`, [
        other.id,
      ]);
      assert.deepEqual(await issue(), [otherKey]);
    });

    // ---- recovery ----

    it('recover-account binds the recovery code to the fresh key; 409 first without the opt-in', async () => {
      const target = await registeredWithKey();
      await tiers.auth.addPasskey(target.principalId);
      const fresh = await apply(await identityOf(target.id));
      const freshKey = (await appRow(fresh.id)).passphrase_key_id;
      const before = await counts();
      expect409(
        await post(`/registrar/applications/${fresh.id}/recover-account`, {
          identityReverified: true,
        }),
      );
      const after = await counts();
      assert.deepEqual(
        [after.codes, after.events, after.principals],
        [before.codes, before.events, before.principals],
      );
      assert.equal(
        (await tiers.auth.describePrincipals(tiers.pine.pool, [target.principalId])).get(
          target.principalId,
        )?.activePasskeys,
        1,
        'nothing revoked',
      );
      assert.equal((await appRow(fresh.id)).status, 'submitted');
      const res = await post(`/registrar/applications/${fresh.id}/recover-account`, {
        identityReverified: true,
        acceptLongCodes: true,
      });
      assert.equal(res.statusCode, 200, res.body);
      const body = RecoverAccountResponseSchema.parse(res.json());
      assert.equal(body.outcome, 'recovered');
      assert.match(body.enrollmentCode?.code ?? '', LONG_CODE_RE);
      const code = (await openCode(target.principalId))[0];
      assert.equal(code?.purpose, 'recovery');
      assert.equal(code?.passphrase_key_id, freshKey, 'the new passphrase, not the old one');
      assert.notEqual(freshKey, (await appRow(target.id)).passphrase_key_id);

      // After the recovery, the older routes bind codes to the registration's key again.
      const later = await post(`/registrar/applications/${target.id}/enrollment-code`, {
        acceptLongCodes: true,
      });
      assert.equal(later.statusCode, 200, later.body);
      assert.equal(
        (await openCode(target.principalId))[0]?.passphrase_key_id,
        (await appRow(target.id)).passphrase_key_id,
      );
    });

    it('recover-account with a fresh application without a key: a 12-character code alone', async () => {
      const target = await registeredWithKey();
      await tiers.auth.addPasskey(target.principalId);
      const fresh = await apply(await identityOf(target.id), { withKey: false });
      const res = await post(`/registrar/applications/${fresh.id}/recover-account`, {
        identityReverified: true, // the old site's body
      });
      assert.equal(res.statusCode, 200, res.body);
      const body = RecoverAccountResponseSchema.parse(res.json());
      assert.equal(body.outcome, 'recovered');
      assert.match(body.enrollmentCode?.code ?? '', SHORT_CODE_RE);
      assert.deepEqual(await openCode(target.principalId), [
        { passphrase_key_id: null, purpose: 'recovery', code_hash_version: 2, ttl: '900000' },
      ]);
    });

    it('recover-account code_issued (no passkey yet) is bound to the fresh key too', async () => {
      const target = await registeredWithKey();
      const fresh = await apply(await identityOf(target.id));
      const res = await post(`/registrar/applications/${fresh.id}/recover-account`, {
        identityReverified: true,
        acceptLongCodes: true,
      });
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(RecoverAccountResponseSchema.parse(res.json()).outcome, 'code_issued');
      assert.equal(
        (await openCode(target.principalId))[0]?.passphrase_key_id,
        (await appRow(fresh.id)).passphrase_key_id,
      );
    });

    it("the older recovery route: the registration's key, and 409 before anything is revoked", async () => {
      const target = await registeredWithKey();
      await tiers.auth.addPasskey(target.principalId);
      const before = await counts();
      expect409(
        await post(`/registrar/applications/${target.id}/recovery`, { identityReverified: true }),
      );
      const after = await counts();
      assert.deepEqual([after.codes, after.events], [before.codes, before.events]);
      assert.equal(
        (await tiers.auth.describePrincipals(tiers.pine.pool, [target.principalId])).get(
          target.principalId,
        )?.activePasskeys,
        1,
      );
      const res = await post(`/registrar/applications/${target.id}/recovery`, {
        identityReverified: true,
        acceptLongCodes: true,
      });
      assert.equal(res.statusCode, 200, res.body);
      assert.match(
        RegistrarActionResponseSchema.parse(res.json()).enrollmentCode?.code ?? '',
        LONG_CODE_RE,
      );
      const code = (await openCode(target.principalId))[0];
      assert.equal(code?.purpose, 'recovery');
      assert.equal(code?.passphrase_key_id, (await appRow(target.id)).passphrase_key_id);
    });

    // ---- wrong passphrases: the cancellation event ----

    it('five wrong passphrases cancel the code; the county records it on the key application', async () => {
      const target = await registeredWithKey();
      const wrong = randomBytes(32);
      const canonical = parseEnrollmentCode(target.code)!;
      const send = async (seed: Uint8Array) => {
        const c = await real.inject({
          method: 'POST',
          url: '/passkeys/register/passphrase-challenge',
          payload: { enrollmentCode: target.code },
        });
        if (c.statusCode !== 200) return c;
        const challenge = PassphraseChallengeResponseSchema.parse(c.json());
        assert.equal(challenge.passphraseRequired, true);
        if (!challenge.passphraseRequired) throw new Error('unreachable');
        assert.deepEqual(challenge.kdf, target.key?.kdf);
        const signature = signEnrollProof(seed, {
          countyId: challenge.countyId,
          challengeId: challenge.challengeId,
          challenge: b64uToBytes(challenge.challenge, 32),
          expiresAtMs: Date.parse(challenge.expiresAt),
          canonicalCode: canonical,
        });
        return real.inject({
          method: 'POST',
          url: '/passkeys/register/options',
          payload: {
            enrollmentCode: target.code,
            passphraseProof: {
              challengeId: challenge.challengeId,
              challenge: challenge.challenge,
              signature: bytesToB64u(signature),
            },
          },
        });
      };
      realLogs.length = 0;
      for (let i = 0; i < 5; i++) {
        const res = await send(wrong);
        assert.equal(res.statusCode, 400, res.body);
        assert.deepEqual(res.json(), {
          error: 'passphrase_mismatch',
          message: PASSPHRASE_MISMATCH_MESSAGE,
        });
      }
      const sixth = await send(target.seed!);
      assert.equal((sixth.json() as { error: string }).error, 'invalid_code');
      const events = await db.query<{
        action: string;
        status: string;
        reason: string | null;
        actor: string;
        registrar_id: string | null;
      }>(
        `SELECT action, status, reason, actor, registrar_id FROM application_events
          WHERE application_id = $1 AND action = 'enrollment_code_cancelled'`,
        [target.id],
      );
      assert.deepEqual(events.rows, [
        {
          action: 'enrollment_code_cancelled',
          status: 'registered',
          reason: 'passphrase_failures',
          actor: 'county',
          registrar_id: null,
        },
      ]);
      assert.ok(
        realLogs.some(
          (l) =>
            l.level === 'warn' &&
            l.message === 'enrollment code cancelled: 5 wrong passphrases' &&
            JSON.stringify(l.data) === JSON.stringify({ applicationId: target.id }),
        ),
      );
      const text = JSON.stringify(realLogs);
      for (const secret of [target.code, canonical, target.key!.kdf.salt, target.key!.publicKey]) {
        assert.ok(!text.includes(secret));
      }
      // A new code from the registrar works with the right passphrase.
      const again = await post(`/registrar/applications/${target.id}/enrollment-code`, {
        acceptLongCodes: true,
      });
      assert.equal(again.statusCode, 200, again.body);
      target.code = RegistrarActionResponseSchema.parse(again.json()).enrollmentCode!.code;
      const ok = await (async () => {
        const c = await real.inject({
          method: 'POST',
          url: '/passkeys/register/passphrase-challenge',
          payload: { enrollmentCode: target.code },
        });
        const challenge = PassphraseChallengeResponseSchema.parse(c.json());
        if (!challenge.passphraseRequired) throw new Error('a key is needed');
        return real.inject({
          method: 'POST',
          url: '/passkeys/register/options',
          payload: {
            enrollmentCode: target.code,
            passphraseProof: {
              challengeId: challenge.challengeId,
              challenge: challenge.challenge,
              signature: bytesToB64u(
                signEnrollProof(target.seed!, {
                  countyId: challenge.countyId,
                  challengeId: challenge.challengeId,
                  challenge: b64uToBytes(challenge.challenge, 32),
                  expiresAtMs: Date.parse(challenge.expiresAt),
                  canonicalCode: parseEnrollmentCode(target.code)!,
                }),
              ),
            },
          },
        });
      })();
      assert.equal(ok.statusCode, 200, ok.body);
    });

    it('the hook with no application for the key: an error log, nothing inserted', async () => {
      const logs: { level: string; message: string }[] = [];
      const ctx: TierContext = {
        ...tiers.pine.ctx,
        log: (level, message) => logs.push({ level, message }),
      };
      const before = await counts();
      await withTransaction(tiers.pine.pool, (client) =>
        countyAuthHooks(ctx).onEnrollmentCodeCancelled!(client, {
          codeId: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b',
          principalId: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4c',
          passphraseKeyId: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4d',
          reason: 'passphrase_failures',
          at: new Date(),
        }),
      );
      assert.equal((await counts()).events, before.events);
      assert.deepEqual(logs, [
        {
          level: 'error',
          message: 'enrollment code cancelled, but no application holds its passphrase key',
        },
      ]);
    });
  },
);
