// POST /registry and GET /registry/events (spec 1.2, 11.5) against real aurora + federal apps:
// DMV re-check, in-state dedup (THREAT_MODEL S11 and the namesake case), statewide ids, the federal
// fingerprint, idempotent re-submission, and the per-county event feed.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type pg from 'pg';
import { bytesToB64u } from '@vs/crypto/ledger';
import {
  layoutOfCounty,
  moverIdentity,
  namesakeIdentity,
  regularIdentity,
  type FakeIdentity,
} from '@vs/identities';
import type { PeerClient } from '@vs/server-core';
import {
  calendarYear,
  FingerprintResponseSchema,
  IDENTITY_FIELDS,
  RegistryEventsResponseSchema,
  RegistryResponseSchema,
  StatewideIdSchema,
  type IdentityInput,
  type RegistryResponse,
} from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { computeFingerprint, statesKeyCheck } from '../src/extension.js';
import {
  FEDERAL_DIRS,
  identityOf,
  peerAs,
  rawSigned,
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

describe('state registry', { skip: underHarness() ? false : 'run through npm test' }, () => {
  const { cfg, identities } = testIdentities();
  // Every tier here runs on the real clock with DEMO_YEAR_ENABLED off: its current year is the
  // calendar year (registry-year.test.ts moves years).
  const Y = calendarYear(new Date());
  const pineLayout = layoutOfCounty(cfg, 'pine');
  const ports = new Map<string, number>();
  let aurora: Rig;
  let federal: Rig;
  let pine: PeerClient;
  let cedar: PeerClient;
  let stateDb: pg.Client;
  let federalDb: pg.Client;

  const submit = async (
    as: PeerClient,
    countyId: string,
    identity: IdentityInput,
    applicationId: string = randomUUID(),
  ): Promise<RegistryResponse> => {
    const r = await as.call('aurora', {
      method: 'POST',
      path: '/registry',
      body: { countyId, applicationId, identity, registrationYear: Y },
      schema: RegistryResponseSchema,
    });
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.body.applicationId, applicationId);
    return r.body;
  };

  const events = async (as: PeerClient, after = 0, limit = 200) => {
    const r = await as.call('aurora', {
      method: 'GET',
      path: `/registry/events?after=${after}&limit=${limit}`,
      schema: RegistryEventsResponseSchema,
    });
    assert.ok(r.ok, JSON.stringify(r));
    return r.body;
  };

  before(async () => {
    await resetAndMigrate('state', STATE_DIRS);
    await resetAndMigrate('federal', FEDERAL_DIRS);
    await seedDmv('state', cfg, 'aurora');
    federal = await startFederal({ cfg, identity: identityOf(identities, 'federal'), ports });
    aurora = await startAurora({ cfg, identity: identityOf(identities, 'aurora'), ports });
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

  it('registers a clean applicant: statewide id, fingerprint at federal, two events', async () => {
    const identity = plain(regularIdentity(pineLayout, 'pine', 10));
    const applicationId = randomUUID();
    const r = await submit(pine, 'pine', identity, applicationId);
    assert.equal(r.status, 'registered');
    assert.equal(r.reason, null);
    assert.ok(StatewideIdSchema.safeParse(r.statewideId).success);

    const { rows } = await stateDb.query(
      'SELECT status, county_id, application_id, name_key, fp FROM registrations WHERE statewide_id = $1',
      [r.statewideId],
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'registered');
    assert.equal(rows[0].application_id, applicationId);
    const fp = computeFingerprint(STATES_KEY, identity, Y);
    assert.deepEqual(Uint8Array.from(rows[0].fp as Buffer), fp);

    // Federal holds only (state, statewide id, fp, status).
    const fed = await federalDb.query(
      'SELECT state_id, fp, status FROM fingerprints WHERE statewide_id = $1',
      [r.statewideId],
    );
    assert.equal(fed.rows.length, 1);
    assert.equal(fed.rows[0].state_id, 'aurora');
    assert.equal(fed.rows[0].status, 'clear');
    assert.equal(bytesToB64u(Uint8Array.from(fed.rows[0].fp as Buffer)), bytesToB64u(fp));

    const ev = await stateDb.query(
      'SELECT status, review_reason FROM registry_events WHERE statewide_id = $1 ORDER BY id',
      [r.statewideId],
    );
    assert.deepEqual(
      ev.rows.map((e) => [e.status, e.review_reason]),
      [
        ['pending_federal', null],
        ['registered', null],
      ],
    );
  });

  it('is idempotent for the same (county, application)', async () => {
    const identity = plain(regularIdentity(pineLayout, 'pine', 11));
    const applicationId = randomUUID();
    const first = await submit(pine, 'pine', identity, applicationId);
    const again = await submit(pine, 'pine', identity, applicationId);
    assert.deepEqual(again, first);
    const { rows } = await stateDb.query(
      'SELECT count(*) AS n FROM registry_events WHERE application_id = $1',
      [applicationId],
    );
    assert.equal(Number(rows[0].n), 2);
  });

  it('rejects a DMV mismatch and stores nothing', async () => {
    const identity = { ...plain(regularIdentity(pineLayout, 'pine', 12)), ssn4: '0000' };
    const r = await submit(pine, 'pine', identity);
    assert.deepEqual(
      { status: r.status, reason: r.reason, statewideId: r.statewideId },
      { status: 'rejected', reason: 'dmv_no_match', statewideId: null },
    );
    const { rows } = await stateDb.query('SELECT 1 FROM registrations WHERE licence_number = $1', [
      identity.licenceNumber,
    ]);
    assert.equal(rows.length, 0);
  });

  it('S11: a second application with the same licence is rejected already_registered', async () => {
    const identity = plain(regularIdentity(pineLayout, 'pine', 13));
    const first = await submit(pine, 'pine', identity);
    assert.equal(first.status, 'registered');
    const second = await submit(pine, 'pine', identity);
    assert.deepEqual(
      { status: second.status, reason: second.reason, statewideId: second.statewideId },
      { status: 'rejected', reason: 'already_registered', statewideId: null },
    );
    const { rows } = await stateDb.query(
      'SELECT count(*) AS n FROM registrations WHERE licence_number = $1',
      [identity.licenceNumber],
    );
    assert.equal(Number(rows[0].n), 1);
  });

  it('holds a same-name-and-birth-date applicant for review and never sends it to federal', async () => {
    const cedarLayout = layoutOfCounty(cfg, 'cedar');
    const regular = plain(regularIdentity(cedarLayout, 'cedar', 0));
    const namesake = plain(namesakeIdentity(cedarLayout, 'cedar', 0));
    assert.notEqual(namesake.licenceNumber, regular.licenceNumber);
    assert.equal((await submit(cedar, 'cedar', regular)).status, 'registered');
    const r = await submit(cedar, 'cedar', namesake);
    assert.equal(r.status, 'pending_review');
    assert.equal(r.reason, 'same_name_and_dob');
    assert.ok(r.statewideId !== null);
    const fed = await federalDb.query('SELECT 1 FROM fingerprints WHERE statewide_id = $1', [
      r.statewideId,
    ]);
    assert.equal(fed.rows.length, 0);
    const ev = await stateDb.query(
      'SELECT status, review_reason FROM registry_events WHERE statewide_id = $1',
      [r.statewideId],
    );
    assert.deepEqual(
      ev.rows.map((e) => [e.status, e.review_reason]),
      [['pending_review', 'same_name_and_dob']],
    );
  });

  it('S10: a fingerprint another state already holds comes back pending_review', async () => {
    const harborLayout = layoutOfCounty(cfg, 'harbor');
    const harborMover = moverIdentity(harborLayout, 0);
    // Borealis registered mover #0 first (its own statewide id, same person, same fp).
    const borealis = peerAs(identityOf(identities, 'borealis'), ports);
    const fed = await borealis.call('federal', {
      method: 'POST',
      path: '/fingerprints',
      body: {
        stateId: 'borealis',
        statewideId: 'B0RE-0000-0000-0001',
        fp: bytesToB64u(computeFingerprint(STATES_KEY, harborMover, Y)),
        keyCheck: bytesToB64u(statesKeyCheck(STATES_KEY)),
        registrationYear: Y,
      },
      schema: FingerprintResponseSchema,
    });
    assert.ok(fed.ok, JSON.stringify(fed));

    const pineMover = plain(moverIdentity(pineLayout, 0));
    const r = await submit(pine, 'pine', pineMover);
    assert.equal(r.status, 'pending_review');
    assert.equal(r.reason, 'cross_state_match');
    const { rows } = await federalDb.query(
      'SELECT state_id, statewide_id FROM fingerprint_flags ORDER BY id',
    );
    assert.deepEqual(
      rows.map((x) => [x.state_id, x.statewide_id]),
      [
        ['aurora', r.statewideId],
        ['borealis', 'B0RE-0000-0000-0001'],
      ],
    );
  });

  it('serves each county only its own events, in id order and in pages', async () => {
    const all = await events(pine);
    assert.equal(all.stateId, 'aurora');
    assert.equal(all.countyId, 'pine');
    assert.ok(all.events.length >= 6);
    assert.ok(all.events.every((e) => e.countyId === 'pine'));
    const ids = all.events.map((e) => e.id);
    assert.deepEqual(
      ids,
      [...ids].sort((a, b) => a - b),
    );
    const cedarEvents = await events(cedar);
    assert.equal(cedarEvents.countyId, 'cedar');
    assert.ok(cedarEvents.events.length >= 3);
    assert.ok(cedarEvents.events.every((e) => e.countyId === 'cedar'));

    const page1 = await events(pine, 0, 2);
    assert.deepEqual(
      page1.events.map((e) => e.id),
      ids.slice(0, 2),
    );
    const page2 = await events(pine, page1.events[1]?.id ?? 0, 2);
    assert.deepEqual(
      page2.events.map((e) => e.id),
      ids.slice(2, 4),
    );
    const tail = await events(pine, ids[ids.length - 1]);
    assert.deepEqual(tail.events, []);
  });

  it('checks the events query and the sender', async () => {
    const bad = await rawSigned({
      port: aurora.port,
      identity: identityOf(identities, 'pine'),
      audience: 'aurora',
      method: 'GET',
      path: '/registry/events?after=-1',
    });
    assert.equal(bad.status, 400);
    const tooMany = await rawSigned({
      port: aurora.port,
      identity: identityOf(identities, 'pine'),
      audience: 'aurora',
      method: 'GET',
      path: '/registry/events?limit=501',
    });
    assert.equal(tooMany.status, 400);
    const harbor = await rawSigned({
      port: aurora.port,
      identity: identityOf(identities, 'harbor'),
      audience: 'aurora',
      method: 'GET',
      path: '/registry/events',
    });
    assert.equal(harbor.status, 403);
    const unsigned = await rawSigned({
      port: aurora.port,
      identity: null,
      audience: 'aurora',
      method: 'GET',
      path: '/registry/events',
    });
    assert.equal(unsigned.status, 401);
  });

  it('refuses a registry submission for another county or from another state', async () => {
    const body = {
      countyId: 'cedar',
      applicationId: randomUUID(),
      identity: plain(regularIdentity(pineLayout, 'pine', 14)),
      registrationYear: Y,
    };
    const mismatch = await rawSigned({
      port: aurora.port,
      identity: identityOf(identities, 'pine'),
      audience: 'aurora',
      method: 'POST',
      path: '/registry',
      body,
    });
    assert.equal(mismatch.status, 400);
    assert.equal((mismatch.body as { error: string }).error, 'county_mismatch');
    const harbor = await rawSigned({
      port: aurora.port,
      identity: identityOf(identities, 'harbor'),
      audience: 'aurora',
      method: 'POST',
      path: '/registry',
      body: { ...body, countyId: 'harbor' },
    });
    assert.equal(harbor.status, 403);
    assert.equal((harbor.body as { error: string }).error, 'county_not_in_state');
  });
});
