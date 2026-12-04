// Phase 5a: the state registry is per registration year (spec 5.6). A licence number is unique per
// year (a renewal next year gets a new statewide id), same-name-and-dob review is per year, the
// fingerprint federal gets carries the year, a future year is refused as retryable (503
// year_not_current) and a passed year is rejected (registration_year_passed) without the DMV.
// Years move by storing a federal-signed year record at a tier (DEMO_YEAR_ENABLED on).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type pg from 'pg';
import { buildDemoYearRecord, demoYearRecordHash, signDemoYearRecord } from '@vs/crypto/election';
import { bytesToHex } from '@vs/crypto/ledger';
import {
  layoutOfCounty,
  namesakeIdentity,
  regularIdentity,
  type FakeIdentity,
} from '@vs/identities';
import { withTransaction, type PeerClient, type TierIdentity } from '@vs/server-core';
import { DEMO_YEAR_LOCK_KEY, storeDemoYearRecord } from '@vs/server-core/lifecycle';
import {
  calendarYear,
  IDENTITY_FIELDS,
  RegistryResponseSchema,
  type IdentityInput,
  type RegistryResponse,
} from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { computeFingerprint } from '../src/extension.js';
import {
  FEDERAL_DIRS,
  identityOf,
  peerAs,
  resetAndMigrate,
  seedDmv,
  startAurora,
  startFederal,
  STATE_DIRS,
  STATES_KEY,
  superClient,
  testIdentities,
  type Rig,
} from './helpers.js';

function plain(f: FakeIdentity): IdentityInput {
  const out: Record<string, string> = {};
  for (const k of IDENTITY_FIELDS) out[k] = f[k];
  return out as unknown as IdentityInput;
}

/** Stores a federal-signed year record at `rig` (what the follow pass does after verifying it). */
async function moveYear(rig: Rig, federal: TierIdentity, year: number): Promise<void> {
  const record = buildDemoYearRecord({ year, at: new Date().toISOString() });
  const signed = signDemoYearRecord(record, federal);
  await withTransaction(rig.pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [DEMO_YEAR_LOCK_KEY]);
    await storeDemoYearRecord(client, rig.ctx.board, {
      signed,
      recordHash: demoYearRecordHash(record),
      appliedAt: new Date(),
    });
  });
}

describe(
  'state registry per year (Phase 5a)',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    const { cfg, identities } = testIdentities();
    const federalId = identityOf(identities, 'federal');
    const pineLayout = layoutOfCounty(cfg, 'pine');
    const cedarLayout = layoutOfCounty(cfg, 'cedar');
    const ports = new Map<string, number>();
    const Y = calendarYear(new Date());
    let aurora: Rig;
    let federal: Rig;
    let pine: PeerClient;
    let cedar: PeerClient;
    let stateDb: pg.Client;
    let federalDb: pg.Client;

    const call = (as: PeerClient, countyId: string, identity: IdentityInput, year: number) =>
      as.call('aurora', {
        method: 'POST',
        path: '/registry',
        body: { countyId, applicationId: randomUUID(), identity, registrationYear: year },
        schema: RegistryResponseSchema,
      });
    const submit = async (
      as: PeerClient,
      countyId: string,
      identity: IdentityInput,
      year: number,
      applicationId: string = randomUUID(),
    ): Promise<RegistryResponse> => {
      const r = await as.call('aurora', {
        method: 'POST',
        path: '/registry',
        body: { countyId, applicationId, identity, registrationYear: year },
        schema: RegistryResponseSchema,
      });
      assert.ok(r.ok, JSON.stringify(r));
      return r.body;
    };
    const stored = async (): Promise<number> => {
      const { rows } = await stateDb.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM registrations',
      );
      return rows[0]?.n ?? 0;
    };

    before(async () => {
      await resetAndMigrate('state', STATE_DIRS);
      await resetAndMigrate('federal', FEDERAL_DIRS);
      await seedDmv('state', cfg, 'aurora');
      const env = { DEMO_YEAR_ENABLED: 'true' };
      federal = await startFederal({ cfg, identity: federalId, ports, env });
      aurora = await startAurora({ cfg, identity: identityOf(identities, 'aurora'), ports, env });
      pine = peerAs(identityOf(identities, 'pine'), ports);
      cedar = peerAs(identityOf(identities, 'cedar'), ports);
      stateDb = await superClient('state');
      federalDb = await superClient('federal');
    });
    after(async () => {
      await aurora?.close();
      await federal?.close();
      await stateDb?.end();
      await federalDb?.end();
    });

    it('a registration for a year after the state current year is 503 year_not_current', async () => {
      const before = await stored();
      const r = await call(pine, 'pine', plain(regularIdentity(pineLayout, 'pine', 1)), Y + 1);
      assert.equal(r.ok, false);
      assert.equal(r.status, 503);
      assert.equal(r.errorCode, 'year_not_current');
      assert.equal(await stored(), before);
    });

    it('per year: same licence refused in one year, allowed the next with a new statewide id', async () => {
      const ada = plain(regularIdentity(pineLayout, 'pine', 2));
      const first = await submit(pine, 'pine', ada, Y);
      assert.equal(first.status, 'registered');
      const again = await submit(pine, 'pine', ada, Y);
      assert.deepEqual(
        { status: again.status, reason: again.reason },
        { status: 'rejected', reason: 'already_registered' },
      );
      // A cedar namesake of cedar #0 registered in Y: same name and dob, held this year.
      const regular0 = plain(regularIdentity(cedarLayout, 'cedar', 0));
      const namesake0 = plain(namesakeIdentity(cedarLayout, 'cedar', 0));
      assert.equal((await submit(cedar, 'cedar', regular0, Y)).status, 'registered');

      // The demo moves to Y + 1 at federal and at the state.
      await moveYear(federal, federalId, Y + 1);
      await moveYear(aurora, federalId, Y + 1);

      const renewed = await submit(pine, 'pine', ada, Y + 1);
      assert.equal(renewed.status, 'registered');
      assert.notEqual(renewed.statewideId, first.statewideId);
      const { rows } = await stateDb.query<{ registration_year: number; fp: Buffer }>(
        'SELECT registration_year, fp FROM registrations WHERE licence_number = $1 ORDER BY 1',
        [ada.licenceNumber],
      );
      assert.deepEqual(
        rows.map((r) => r.registration_year),
        [Y, Y + 1],
      );
      assert.deepEqual(Uint8Array.from(rows[0]!.fp), computeFingerprint(STATES_KEY, ada, Y));
      assert.deepEqual(Uint8Array.from(rows[1]!.fp), computeFingerprint(STATES_KEY, ada, Y + 1));
      assert.notEqual(bytesToHex(rows[0]!.fp), bytesToHex(rows[1]!.fp));

      // Federal got the year with each fingerprint, and the two years never matched.
      const fed = await federalDb.query<{ registration_year: number; status: string }>(
        'SELECT registration_year, status FROM fingerprints WHERE statewide_id = ANY($1) ORDER BY 1',
        [[first.statewideId, renewed.statewideId]],
      );
      assert.deepEqual(
        fed.rows.map((r) => [r.registration_year, r.status]),
        [
          [Y, 'clear'],
          [Y + 1, 'clear'],
        ],
      );

      // Same name and dob is per year: the namesake is clear in Y + 1 (cedar #0 did not renew),
      // and cedar #0 renewing afterwards is held for review in Y + 1.
      assert.equal((await submit(cedar, 'cedar', namesake0, Y + 1)).status, 'registered');
      const held = await submit(cedar, 'cedar', regular0, Y + 1);
      assert.deepEqual(
        { status: held.status, reason: held.reason },
        { status: 'pending_review', reason: 'same_name_and_dob' },
      );
    });

    it('a passed year is rejected registration_year_passed: no DMV call, nothing stored', async () => {
      const before = await stored();
      // A DMV mismatch would say dmv_no_match: the year is checked first.
      const nobody = { ...plain(regularIdentity(pineLayout, 'pine', 3)), ssn4: '0000' };
      const r = await submit(pine, 'pine', nobody, Y);
      assert.deepEqual(
        { status: r.status, reason: r.reason, statewideId: r.statewideId },
        { status: 'rejected', reason: 'registration_year_passed', statewideId: null },
      );
      assert.equal(await stored(), before);
    });

    it('a re-send of an application stored in a passed year answers what is stored', async () => {
      const { rows } = await stateDb.query<{
        application_id: string;
        county_id: string;
        statewide_id: string;
      }>(
        `SELECT application_id, county_id, statewide_id FROM registrations
          WHERE registration_year = $1 AND county_id = 'pine' LIMIT 1`,
        [Y],
      );
      const row = rows[0]!;
      const identity = plain(regularIdentity(pineLayout, 'pine', 2));
      const again = await submit(pine, 'pine', identity, Y, row.application_id);
      assert.equal(again.status, 'registered');
      assert.equal(again.statewideId, row.statewide_id);
    });

    it('every registry row carries its year: two registered in each year', async () => {
      const { rows } = await stateDb.query<{ registration_year: number; n: number }>(
        `SELECT registration_year, count(*)::int AS n FROM registrations
          WHERE status = 'registered' GROUP BY 1 ORDER BY 1`,
      );
      assert.deepEqual(
        rows.map((r) => [r.registration_year, r.n]),
        [
          [Y, 2],
          [Y + 1, 2],
        ],
      );
    });
  },
);
