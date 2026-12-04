// The state sync loop (spec 1.1, 11.5): registrations stuck in pending_federal while federal is
// down are re-sent, and federal's duplicate flags move registrations to pending_review /
// cross_state_match with an event (THREAT_MODEL S10: the first state learns on its next pull).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type pg from 'pg';
import { bytesToB64u, randomBytes } from '@vs/crypto/ledger';
import { layoutOfCounty, moverIdentity, regularIdentity, type FakeIdentity } from '@vs/identities';
import type { PeerClient } from '@vs/server-core';
import {
  calendarYear,
  FingerprintResponseSchema,
  IDENTITY_FIELDS,
  RegistryResponseSchema,
  type IdentityInput,
  type RegistryResponse,
} from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { computeFingerprint, statesKeyCheck } from '../src/extension.js';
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

describe('state sync loop', { skip: underHarness() ? false : 'run through npm test' }, () => {
  // Real clock, DEMO_YEAR_ENABLED off: every tier's current year is the calendar year.
  const Y = calendarYear(new Date());
  const { cfg, identities } = testIdentities();
  const pineLayout = layoutOfCounty(cfg, 'pine');
  const ports = new Map<string, number>();
  let aurora: Rig;
  let federal: Rig | null = null;
  let pine: PeerClient;
  let borealis: PeerClient;
  let auroraAsPeer: PeerClient;
  let stateDb: pg.Client;

  const submit = async (identity: IdentityInput): Promise<RegistryResponse> => {
    const applicationId = randomUUID();
    const r = await pine.call('aurora', {
      method: 'POST',
      path: '/registry',
      body: { countyId: 'pine', applicationId, identity, registrationYear: Y },
      schema: RegistryResponseSchema,
    });
    assert.ok(r.ok, JSON.stringify(r));
    return r.body;
  };
  const statusOf = async (statewideId: string) => {
    const { rows } = await stateDb.query<{ status: string; review_reason: string | null }>(
      'SELECT status, review_reason FROM registrations WHERE statewide_id = $1',
      [statewideId],
    );
    return rows[0];
  };
  const eventsOf = async (statewideId: string) => {
    const { rows } = await stateDb.query<{ status: string; review_reason: string | null }>(
      'SELECT status, review_reason FROM registry_events WHERE statewide_id = $1 ORDER BY id',
      [statewideId],
    );
    return rows.map((r) => [r.status, r.review_reason]);
  };
  const runOnce = (): Promise<void> => {
    const ext = aurora.extensions[0];
    assert.ok(ext?.runOnce);
    return ext.runOnce();
  };

  before(async () => {
    await resetAndMigrate('state', STATE_DIRS);
    await resetAndMigrate('federal', FEDERAL_DIRS);
    await seedDmv('state', cfg, 'aurora');
    // Federal is not running yet: no port, so every call fails as a network error.
    aurora = await startAurora({ cfg, identity: identityOf(identities, 'aurora'), ports });
    pine = peerAs(identityOf(identities, 'pine'), ports);
    borealis = peerAs(identityOf(identities, 'borealis'), ports);
    auroraAsPeer = peerAs(identityOf(identities, 'aurora'), ports);
    stateDb = await superClient('state');
  });
  after(async () => {
    await aurora?.close();
    await federal?.close();
    await stateDb?.end();
  });

  it('keeps pending_federal while federal is down, and a run does not throw', async () => {
    const r = await submit(plain(regularIdentity(pineLayout, 'pine', 20)));
    assert.equal(r.status, 'pending_federal');
    assert.equal(r.reason, null);
    await runOnce();
    assert.equal((await statusOf(r.statewideId ?? ''))?.status, 'pending_federal');
  });

  it('re-sends pending_federal registrations once federal is back', async () => {
    const second = await submit(plain(regularIdentity(pineLayout, 'pine', 21)));
    assert.equal(second.status, 'pending_federal');
    federal = await startFederal({ cfg, identity: identityOf(identities, 'federal'), ports });
    await runOnce();
    const { rows } = await stateDb.query<{ statewide_id: string; status: string }>(
      'SELECT statewide_id, status FROM registrations ORDER BY created_at',
    );
    assert.equal(rows.length, 2);
    assert.ok(rows.every((x) => x.status === 'registered'));
    assert.deepEqual(await eventsOf(second.statewideId ?? ''), [
      ['pending_federal', null],
      ['registered', null],
    ]);
    // A second run changes nothing.
    await runOnce();
    assert.deepEqual(await eventsOf(second.statewideId ?? ''), [
      ['pending_federal', null],
      ['registered', null],
    ]);
  });

  it('pulls flags: a registered voter another state also registers goes to pending_review', async () => {
    const pineMover = plain(moverIdentity(pineLayout, 0));
    const first = await submit(pineMover);
    assert.equal(first.status, 'registered');
    const statewideId = first.statewideId ?? '';

    // Borealis registers the same person later: federal flags both.
    const harborMover = moverIdentity(layoutOfCounty(cfg, 'harbor'), 0);
    const fed = await borealis.call('federal', {
      method: 'POST',
      path: '/fingerprints',
      body: {
        stateId: 'borealis',
        statewideId: 'B0RE-0000-0000-0002',
        fp: bytesToB64u(computeFingerprint(STATES_KEY, harborMover, Y)),
        keyCheck: bytesToB64u(statesKeyCheck(STATES_KEY)),
        registrationYear: Y,
      },
      schema: FingerprintResponseSchema,
    });
    assert.ok(fed.ok);
    assert.equal(fed.body.status, 'duplicate');
    assert.equal((await statusOf(statewideId))?.status, 'registered');

    await runOnce();
    assert.deepEqual(await statusOf(statewideId), {
      status: 'pending_review',
      review_reason: 'cross_state_match',
    });
    assert.deepEqual(await eventsOf(statewideId), [
      ['pending_federal', null],
      ['registered', null],
      ['pending_review', 'cross_state_match'],
    ]);
    const cursor = await stateDb.query<{ cursor: string }>(
      "SELECT cursor FROM sync_cursors WHERE peer_tier_id = 'federal'",
    );
    const flagCursor = Number(cursor.rows[0]?.cursor);
    assert.ok(flagCursor >= 1);

    // Repeated pulls are no-ops.
    await runOnce();
    assert.equal((await eventsOf(statewideId)).length, 3);
  });

  it('skips flags for statewide ids it does not hold, and still advances the cursor', async () => {
    const fp = bytesToB64u(randomBytes(32));
    const keyCheck = bytesToB64u(statesKeyCheck(STATES_KEY));
    // An aurora fingerprint the registry never stored, then a borealis one with the same fp.
    const a = await auroraAsPeer.call('federal', {
      method: 'POST',
      path: '/fingerprints',
      body: {
        stateId: 'aurora',
        statewideId: 'ZZZZ-0000-0000-0001',
        fp,
        keyCheck,
        registrationYear: Y,
      },
      schema: FingerprintResponseSchema,
    });
    assert.ok(a.ok);
    const b = await borealis.call('federal', {
      method: 'POST',
      path: '/fingerprints',
      body: {
        stateId: 'borealis',
        statewideId: 'ZZZZ-0000-0000-0002',
        fp,
        keyCheck,
        registrationYear: Y,
      },
      schema: FingerprintResponseSchema,
    });
    assert.ok(b.ok);
    const before = await stateDb.query<{ n: string }>('SELECT count(*) AS n FROM registry_events');
    const cursorBefore = await stateDb.query<{ cursor: string }>(
      "SELECT cursor FROM sync_cursors WHERE peer_tier_id = 'federal'",
    );
    await runOnce();
    const afterCount = await stateDb.query<{ n: string }>(
      'SELECT count(*) AS n FROM registry_events',
    );
    assert.equal(afterCount.rows[0]?.n, before.rows[0]?.n);
    const cursorAfter = await stateDb.query<{ cursor: string }>(
      "SELECT cursor FROM sync_cursors WHERE peer_tier_id = 'federal'",
    );
    assert.ok(Number(cursorAfter.rows[0]?.cursor) > Number(cursorBefore.rows[0]?.cursor));
  });
});
