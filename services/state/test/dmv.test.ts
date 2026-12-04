// The DMV seed and POST /dmv/verify (spec 1.3, 9.3, 11.5): idempotent seed, match / no_match, and
// the tier-signature checks every signed state route shares (THREAT_MODEL A1, S07-style replay).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { identityFromSecretKey } from '@vs/server-core';
import { ed25519Keygen } from '@vs/crypto/ledger';
import {
  DMV_MOVERS,
  DMV_NAMESAKES_PER_COUNTY,
  DMV_REGULAR_PER_COUNTY,
  layoutOfCounty,
  moverIdentity,
  regularIdentity,
  type FakeIdentity,
} from '@vs/identities';
import { calendarYear, IDENTITY_FIELDS, type IdentityInput } from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { DMV_NO_MATCH_LIMIT } from '../src/extension.js';
import {
  identityOf,
  rawSigned,
  resetAndMigrate,
  seedDmv,
  startAurora,
  STATE_DIRS,
  superClient,
  testIdentities,
  type Rig,
} from './helpers.js';

function plain(f: FakeIdentity): IdentityInput {
  const out: Record<string, string> = {};
  for (const k of IDENTITY_FIELDS) out[k] = f[k];
  return out as unknown as IdentityInput;
}

describe('state DMV', { skip: underHarness() ? false : 'run through npm test' }, () => {
  const { cfg, identities } = testIdentities();
  const pineLayout = layoutOfCounty(cfg, 'pine');
  const ports = new Map<string, number>();
  let aurora: Rig;

  const verify = (signer: string, body: unknown) =>
    rawSigned({
      port: aurora.port,
      identity: identityOf(identities, signer),
      audience: 'aurora',
      method: 'POST',
      path: '/dmv/verify',
      body,
    });

  before(async () => {
    await resetAndMigrate('state', STATE_DIRS);
    aurora = await startAurora({ cfg, identity: identityOf(identities, 'aurora'), ports });
  });
  after(async () => {
    await aurora?.close();
  });

  it('seeds every record once and inserts nothing the second time', async () => {
    const expected = 2 * (DMV_REGULAR_PER_COUNTY + DMV_NAMESAKES_PER_COUNTY) + DMV_MOVERS;
    assert.deepEqual(await seedDmv('state', cfg, 'aurora'), {
      inserted: expected,
      total: expected,
    });
    assert.deepEqual(await seedDmv('state', cfg, 'aurora'), { inserted: 0, total: expected });
    const db = await superClient('state');
    try {
      const { rows } = await db.query<{ county_id: string; n: string }>(
        'SELECT county_id, count(*) AS n FROM dmv_records GROUP BY county_id ORDER BY county_id',
      );
      assert.deepEqual(
        rows.map((r) => [r.county_id, Number(r.n)]),
        [
          ['cedar', 203 + 2],
          ['pine', 203 + 3],
        ],
      );
      // pg must not shift dates: the stored date is the generated one.
      const id = regularIdentity(pineLayout, 'pine', 0);
      const dob = await db.query<{ d: string }>(
        'SELECT date_of_birth::text AS d FROM dmv_records WHERE licence_number = $1',
        [id.licenceNumber],
      );
      assert.equal(dob.rows[0]?.d, id.dateOfBirth);
    } finally {
      await db.end();
    }
  });

  it('matches an exact identity and one that only differs in case and spacing', async () => {
    const id = plain(regularIdentity(pineLayout, 'pine', 1));
    const r1 = await verify('pine', { countyId: 'pine', identity: id });
    assert.equal(r1.status, 200);
    assert.deepEqual(r1.body, { result: 'match' });
    const loose = {
      ...id,
      givenName: id.givenName.toUpperCase(),
      familyName: ` ${id.familyName.toLowerCase()}  `.trim(),
      city: id.city.toUpperCase(),
      addressLine1: id.addressLine1.replace(' ', '  '),
    };
    assert.deepEqual((await verify('pine', { countyId: 'pine', identity: loose })).body, {
      result: 'match',
    });
    // A mover registered in pine's state matches in pine.
    const mover = plain(moverIdentity(pineLayout, 0));
    assert.deepEqual((await verify('pine', { countyId: 'pine', identity: mover })).body, {
      result: 'match',
    });
  });

  it('answers no_match for one field off, an unknown licence or the wrong county', async () => {
    const id = plain(regularIdentity(pineLayout, 'pine', 2));
    const offByOne: IdentityInput[] = [
      { ...id, ssn4: id.ssn4 === '0001' ? '0002' : '0001' },
      { ...id, dateOfBirth: '1900-01-01' },
      { ...id, postalCode: '99999' },
      { ...id, givenName: `${id.givenName}x` },
      { ...id, addressLine1: `9${id.addressLine1}` },
      { ...id, licenceNumber: 'AU01999999' },
    ];
    for (const identity of offByOne) {
      const r = await verify('pine', { countyId: 'pine', identity });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { result: 'no_match' });
    }
    // A pine record asked about by cedar (its own county id) is not cedar's.
    const r = await verify('cedar', { countyId: 'cedar', identity: id });
    assert.deepEqual(r.body, { result: 'no_match' });
  });

  it('refuses unsigned, wrongly signed, tampered and replayed requests', async () => {
    const body = { countyId: 'pine', identity: plain(regularIdentity(pineLayout, 'pine', 3)) };
    const unsigned = await rawSigned({
      port: aurora.port,
      identity: null,
      audience: 'aurora',
      method: 'POST',
      path: '/dmv/verify',
      body,
    });
    assert.equal(unsigned.status, 401);
    assert.deepEqual(unsigned.body, { error: 'bad_tier_signature', message: 'missing_headers' });

    const impostor = identityFromSecretKey('pine', 'county', ed25519Keygen().secretKey);
    const wrongKey = await rawSigned({
      port: aurora.port,
      identity: impostor,
      audience: 'aurora',
      method: 'POST',
      path: '/dmv/verify',
      body,
    });
    assert.equal(wrongKey.status, 401);
    assert.deepEqual(wrongKey.body, { error: 'bad_tier_signature', message: 'bad_signature' });

    const tampered = await rawSigned({
      port: aurora.port,
      identity: identityOf(identities, 'pine'),
      audience: 'aurora',
      method: 'POST',
      path: '/dmv/verify',
      body,
      tamper: (t) => t.replace('"pine"', '"cedar"'),
    });
    assert.equal(tampered.status, 401);
    assert.deepEqual(tampered.body, { error: 'bad_tier_signature', message: 'bad_signature' });

    const wrongAudience = await rawSigned({
      port: aurora.port,
      identity: identityOf(identities, 'pine'),
      audience: 'borealis',
      method: 'POST',
      path: '/dmv/verify',
      body,
    });
    assert.equal(wrongAudience.status, 401);

    const first = await verify('pine', body);
    assert.equal(first.status, 200);
    const replay = await rawSigned({
      port: aurora.port,
      identity: null,
      audience: 'aurora',
      method: 'POST',
      path: '/dmv/verify',
      body,
      headers: first.sent,
    });
    assert.equal(replay.status, 401);
    assert.deepEqual(replay.body, { error: 'bad_tier_signature', message: 'replayed' });
  });

  it('accepts only counties, only its own, and only for themselves', async () => {
    const body = { countyId: 'pine', identity: plain(regularIdentity(pineLayout, 'pine', 4)) };
    const fromFederal = await verify('federal', body);
    assert.equal(fromFederal.status, 401);
    assert.deepEqual(fromFederal.body, {
      error: 'bad_tier_signature',
      message: 'forbidden_sender',
    });
    const fromBorealis = await verify('borealis', body);
    assert.equal(fromBorealis.status, 401);

    const fromHarbor = await verify('harbor', { ...body, countyId: 'harbor' });
    assert.equal(fromHarbor.status, 403);
    assert.equal((fromHarbor.body as { error: string }).error, 'county_not_in_state');

    const mismatch = await verify('pine', { ...body, countyId: 'cedar' });
    assert.equal(mismatch.status, 400);
    assert.equal((mismatch.body as { error: string }).error, 'county_mismatch');

    const badBody = await verify('pine', { ...body, extra: true });
    assert.equal(badBody.status, 400);
    assert.equal((badBody.body as { error: string }).error, 'bad_request');
  });

  it('limits each county to DMV_NO_MATCH_LIMIT no_match answers per window (no match oracle)', async () => {
    // A rig with the real limits (the shared one lifts them 100x).
    const strict = await startAurora({
      cfg,
      identity: identityOf(identities, 'aurora'),
      ports: new Map(),
      env: { RATE_LIMIT_MULTIPLIER: '1' },
    });
    try {
      const call = (signer: string, path: '/dmv/verify' | '/registry', b: unknown) =>
        rawSigned({
          port: strict.port,
          identity: identityOf(identities, signer),
          audience: 'aurora',
          method: 'POST',
          path,
          body: b,
        });
      const victim = plain(regularIdentity(pineLayout, 'pine', 5));
      const guess = (n: number): IdentityInput => ({ ...victim, ssn4: String(n).padStart(4, '0') });
      const wrong = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].filter(
        (n) => guess(n).ssn4 !== victim.ssn4,
      );
      // no_match answers from /dmv/verify and /registry share one budget.
      for (const n of wrong.slice(0, DMV_NO_MATCH_LIMIT.max - 2)) {
        const r = await call('pine', '/dmv/verify', { countyId: 'pine', identity: guess(n) });
        assert.deepEqual(r.body, { result: 'no_match' });
      }
      for (const n of wrong.slice(DMV_NO_MATCH_LIMIT.max - 2, DMV_NO_MATCH_LIMIT.max)) {
        const r = await call('pine', '/registry', {
          countyId: 'pine',
          applicationId: randomUUID(),
          identity: guess(n),
          registrationYear: calendarYear(new Date()),
        });
        assert.equal((r.body as { reason: string }).reason, 'dmv_no_match');
      }
      // Spent: every DMV check from pine is refused, even the right answer.
      for (const identity of [guess(wrong[DMV_NO_MATCH_LIMIT.max] ?? 12), victim]) {
        const r = await call('pine', '/dmv/verify', { countyId: 'pine', identity });
        assert.equal(r.status, 429, JSON.stringify(r.body));
        assert.equal((r.body as { error: string }).error, 'rate_limited');
      }
      const reg = await call('pine', '/registry', {
        countyId: 'pine',
        applicationId: randomUUID(),
        identity: victim,
        registrationYear: calendarYear(new Date()),
      });
      assert.equal(reg.status, 429);
      // Another county is unaffected.
      const cedar = plain(regularIdentity(layoutOfCounty(cfg, 'cedar'), 'cedar', 5));
      const ok = await call('cedar', '/dmv/verify', { countyId: 'cedar', identity: cedar });
      assert.deepEqual(ok.body, { result: 'match' });
    } finally {
      await strict.close();
    }
  });

  it('an empty DMV for a county is 503 dmv_unavailable, never a no_match', async () => {
    const db = await superClient('state');
    try {
      await db.query("DELETE FROM dmv_records WHERE county_id = 'cedar'");
    } finally {
      await db.end();
    }
    const cedar = plain(regularIdentity(layoutOfCounty(cfg, 'cedar'), 'cedar', 6));
    const r = await verify('cedar', { countyId: 'cedar', identity: cedar });
    assert.equal(r.status, 503, JSON.stringify(r.body));
    assert.equal((r.body as { error: string }).error, 'dmv_unavailable');
    const reg = await rawSigned({
      port: aurora.port,
      identity: identityOf(identities, 'cedar'),
      audience: 'aurora',
      method: 'POST',
      path: '/registry',
      body: {
        countyId: 'cedar',
        applicationId: randomUUID(),
        identity: cedar,
        registrationYear: calendarYear(new Date()),
      },
    });
    assert.equal(reg.status, 503, JSON.stringify(reg.body));
    assert.equal((reg.body as { error: string }).error, 'dmv_unavailable');
    // Pine's records are still there: its answers are unchanged.
    const pine = plain(regularIdentity(pineLayout, 'pine', 6));
    assert.deepEqual((await verify('pine', { countyId: 'pine', identity: pine })).body, {
      result: 'match',
    });
    // Re-seeding brings cedar back.
    await seedDmv('state', cfg, 'aurora');
    assert.deepEqual((await verify('cedar', { countyId: 'cedar', identity: cedar })).body, {
      result: 'match',
    });
  });
});
