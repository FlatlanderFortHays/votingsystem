// POST /applications and GET /applications/:id/status (spec 9.2, 11.2): validation, the status
// token (stored only as a hash), no PII in the status view, and the per-client rate limits.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type pg from 'pg';
import { b64uToBytes, bytesToB64u, bytesToHex } from '@vs/crypto/ledger';
import { layoutOfCounty, regularIdentity } from '@vs/identities';
import {
  ApplicationCreatedSchema,
  ApplicationStatusViewSchema,
  type ApplicationCreated,
  type IdentityInput,
} from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { statusTokenHash } from '../src/extension.js';
import { plainIdentity, startTiers, superClient, type Tiers } from './helpers/tiers.js';

describe('county applications', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let tiers: Tiers;
  let db: pg.Client;
  let n = 0;
  let pineLayout: ReturnType<typeof layoutOfCounty>;

  const nextIdentity = (): IdentityInput => {
    n += 1;
    return plainIdentity(regularIdentity(pineLayout, 'pine', n));
  };
  const apply = (body: unknown, client = 'client-apply') =>
    tiers.pine.app.inject({
      method: 'POST',
      url: '/applications',
      payload: body as Record<string, unknown>,
      remoteAddress: client,
    });
  const status = (id: string, authorization?: string, client = 'client-status') =>
    tiers.pine.app.inject({
      method: 'GET',
      url: `/applications/${id}/status`,
      headers: authorization === undefined ? {} : { authorization },
      remoteAddress: client,
    });

  before(async () => {
    tiers = await startTiers({
      startState: false,
      startFederal: false,
      pineEnv: { RATE_LIMIT_MULTIPLIER: '1' },
    });
    pineLayout = layoutOfCounty(tiers.cfg, 'pine');
    db = await superClient('county');
  });
  after(async () => {
    await tiers?.close();
    await db?.end();
  });

  it('accepts an application: 201, a status token shown once, only its hash stored', async () => {
    const identity = nextIdentity();
    const res = await apply({ countyId: 'pine', identity }, 'client-a');
    assert.equal(res.statusCode, 201);
    const body = ApplicationCreatedSchema.parse(res.json());
    assert.equal(body.countyId, 'pine');
    assert.equal(body.status, 'submitted');
    assert.deepEqual(Object.keys(res.json() as object).sort(), [
      'applicationId',
      'countyId',
      'status',
      'statusToken',
      'submittedAt',
    ]);

    const { rows } = await db.query(
      `SELECT status, reason, given_name, date_of_birth::text AS dob, status_token_hash, decided_at
       FROM applications WHERE id = $1`,
      [body.applicationId],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'submitted');
    assert.equal(rows[0].reason, null);
    assert.equal(rows[0].given_name, identity.givenName);
    assert.equal(rows[0].dob, identity.dateOfBirth);
    assert.equal(rows[0].decided_at, null);
    const token = b64uToBytes(body.statusToken, 32);
    assert.equal(
      bytesToHex(Uint8Array.from(rows[0].status_token_hash as Buffer)),
      bytesToHex(statusTokenHash(token)),
    );
    // The token itself is nowhere in the row.
    const all = await db.query(
      'SELECT row_to_json(a)::text AS j FROM applications a WHERE id = $1',
      [body.applicationId],
    );
    assert.ok(!(all.rows[0].j as string).includes(body.statusToken));
    assert.ok(!(all.rows[0].j as string).includes(bytesToHex(token)));

    const events = await db.query(
      'SELECT status, reason, actor, registrar_id FROM application_events WHERE application_id = $1',
      [body.applicationId],
    );
    assert.deepEqual(events.rows, [
      { status: 'submitted', reason: null, actor: 'applicant', registrar_id: null },
    ]);
  });

  it('validates the body', async () => {
    const good = nextIdentity();
    const cases: [unknown, string][] = [
      [{ countyId: 'pine', identity: { ...good, dateOfBirth: '1990-02-30' } }, 'bad_request'],
      [{ countyId: 'pine', identity: { ...good, dateOfBirth: '1850-01-01' } }, 'bad_request'],
      [{ countyId: 'pine', identity: { ...good, licenceNumber: 'au01000001' } }, 'bad_request'],
      [{ countyId: 'pine', identity: { ...good, ssn4: '12345' } }, 'bad_request'],
      [{ countyId: 'pine', identity: { ...good, middleName: 'X' } }, 'bad_request'],
      [{ countyId: 'pine', identity: good, extra: 1 }, 'bad_request'],
      [{ countyId: 'pine' }, 'bad_request'],
      [{ countyId: 'cedar', identity: good }, 'wrong_county'],
    ];
    for (const [i, [body, code]] of cases.entries()) {
      const res = await apply(body, `client-validate-${i}`);
      assert.equal(res.statusCode, 400, JSON.stringify(body));
      assert.equal((res.json() as { error: string }).error, code);
      // Error messages never echo PII.
      assert.ok(!res.body.includes(good.familyName), res.body);
    }
    const text = await tiers.pine.app.inject({
      method: 'POST',
      url: '/applications',
      headers: { 'content-type': 'text/plain' },
      payload: 'hello',
      remoteAddress: 'client-validate-text',
    });
    assert.ok(text.statusCode >= 400 && text.statusCode < 500);
    const { rows } = await db.query(
      'SELECT count(*) AS n FROM applications WHERE licence_number = $1',
      [good.licenceNumber],
    );
    assert.equal(Number(rows[0].n), 0);
  });

  it('shows the status to the token holder only, without PII', async () => {
    const identity = nextIdentity();
    const created = (
      await apply({ countyId: 'pine', identity }, 'client-b')
    ).json() as ApplicationCreated;
    const ok = await status(created.applicationId, `Bearer ${created.statusToken}`);
    assert.equal(ok.statusCode, 200);
    const view = ApplicationStatusViewSchema.parse(ok.json());
    assert.deepEqual(view, {
      applicationId: created.applicationId,
      countyId: 'pine',
      status: 'submitted',
      reason: null,
      submittedAt: created.submittedAt,
      updatedAt: created.submittedAt,
    });
    for (const field of [identity.givenName, identity.familyName, identity.licenceNumber]) {
      assert.ok(!ok.body.includes(field));
    }

    assert.equal((await status(created.applicationId)).statusCode, 401);
    assert.equal((await status(created.applicationId, 'Bearer short')).statusCode, 401);
    assert.equal(
      (await status(created.applicationId, `Basic ${created.statusToken}`)).statusCode,
      401,
    );
    // 43 base64url characters that are not a canonical 32-byte encoding.
    const nonCanonical = `${created.statusToken.slice(0, 42)}B`;
    if (nonCanonical !== created.statusToken) {
      const r = await status(created.applicationId, `Bearer ${nonCanonical}`);
      assert.ok(r.statusCode === 401 || r.statusCode === 404);
    }
    const otherToken = bytesToB64u(new Uint8Array(32).fill(7));
    const wrong = await status(created.applicationId, `Bearer ${otherToken}`);
    assert.equal(wrong.statusCode, 404);
    assert.deepEqual(wrong.json(), { error: 'not_found' });
    const unknown = await status(randomUUID(), `Bearer ${created.statusToken}`);
    assert.equal(unknown.statusCode, 404);
    const notUuid = await status('not-a-uuid', `Bearer ${created.statusToken}`);
    assert.equal(notUuid.statusCode, 404);
  });

  it('rate-limits applying (6th in 10 min) and status checks (31st) per client', async () => {
    for (let i = 0; i < 5; i++) {
      const res = await apply({ countyId: 'pine', identity: nextIdentity() }, 'client-busy');
      assert.equal(res.statusCode, 201);
    }
    const sixth = await apply({ countyId: 'pine', identity: nextIdentity() }, 'client-busy');
    assert.equal(sixth.statusCode, 429);
    assert.deepEqual(sixth.json(), { error: 'rate_limited', message: 'too many requests' });
    const retryAfter = Number(sixth.headers['retry-after']);
    assert.ok(retryAfter > 0 && retryAfter <= 600);
    // Another client is not affected.
    assert.equal(
      (await apply({ countyId: 'pine', identity: nextIdentity() }, 'client-quiet')).statusCode,
      201,
    );

    const id = randomUUID();
    const token = bytesToB64u(new Uint8Array(32));
    for (let i = 0; i < 30; i++) {
      assert.equal((await status(id, `Bearer ${token}`, 'client-poll')).statusCode, 404);
    }
    const limited = await status(id, `Bearer ${token}`, 'client-poll');
    assert.equal(limited.statusCode, 429);
    assert.ok(Number(limited.headers['retry-after']) > 0);
  });
});
