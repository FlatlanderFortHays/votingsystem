// The county side of status propagation (spec 1.1, 11.4, 11.8): applyStateOutcome's rank rules,
// and the county sync loop pulling registry events by cursor (federal down -> pending_federal ->
// registered; THREAT_MODEL S10 cross-state match reaching the first county on its next pull).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type pg from 'pg';
import { bytesToB64u } from '@vs/crypto/ledger';
import { layoutOfCounty, moverIdentity, regularIdentity, type StateLayout } from '@vs/identities';
import { createPeerClient, withTransaction } from '@vs/server-core';
import {
  ApplicationCreatedSchema,
  calendarYear,
  FingerprintResponseSchema,
  RegistrarActionResponseSchema,
  RegistryResponseSchema,
  type ApplicationStatus,
  type IdentityInput,
  type RegistrarActionResponse,
} from '@vs/shared';
import { computeFingerprint, statesKeyCheck } from '@vs/state/extension';
import { underHarness } from '@vs/test-harness/env';
import { applyStateOutcome, outcomeApplies, type StateOutcome } from '../src/extension.js';
import {
  plainIdentity,
  runOnce,
  startTiers,
  STATES_KEY,
  superClient,
  type Tiers,
} from './helpers/tiers.js';

describe('applyStateOutcome rank rules', () => {
  it('moves only forward, and only from the statuses a state may change', () => {
    const table: [ApplicationStatus, StateOutcome['status'], boolean][] = [
      ['approved', 'pending_federal', true],
      ['approved', 'registered', true],
      ['approved', 'pending_review', true],
      ['approved', 'rejected', true],
      ['pending_federal', 'registered', true],
      ['pending_federal', 'pending_review', true],
      ['pending_federal', 'pending_federal', false],
      ['pending_federal', 'rejected', false],
      ['registered', 'pending_review', true],
      ['registered', 'pending_federal', false],
      ['registered', 'registered', false],
      ['registered', 'rejected', false],
      ['pending_review', 'registered', false],
      ['pending_review', 'pending_review', false],
      ['submitted', 'registered', false],
      ['submitted', 'rejected', false],
      ['rejected', 'registered', false],
      ['rejected', 'rejected', false],
    ];
    for (const [current, target, expected] of table) {
      assert.equal(outcomeApplies(current, target), expected, `${current} -> ${target}`);
    }
  });
});

describe('county sync', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let tiers: Tiers;
  let db: pg.Client;
  let registrar = '';
  let layout: StateLayout;
  let n = 0;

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
  const action = async (id: string, verb: string): Promise<RegistrarActionResponse> => {
    const res = await tiers.pine.app.inject({
      method: 'POST',
      url: `/registrar/applications/${id}/${verb}`,
      payload: {},
      headers: { authorization: registrar },
    });
    assert.equal(res.statusCode, 200, res.body);
    return RegistrarActionResponseSchema.parse(res.json());
  };
  const row = async (id: string) => {
    const { rows } = await db.query(
      'SELECT status, reason, statewide_id, principal_id FROM applications WHERE id = $1',
      [id],
    );
    return rows[0];
  };
  const stateEvents = async (id: string) => {
    const { rows } = await db.query(
      `SELECT status, reason FROM application_events WHERE application_id = $1 AND actor = 'state'
       ORDER BY id`,
      [id],
    );
    return rows.map((r) => [r.status, r.reason]);
  };
  const cursor = async (): Promise<number | null> => {
    const { rows } = await db.query(
      "SELECT cursor FROM sync_cursors WHERE peer_tier_id = 'aurora'",
    );
    return rows[0] === undefined ? null : Number(rows[0].cursor);
  };
  const apply = (id: string, outcome: StateOutcome) =>
    withTransaction(tiers.pine.pool, (client) =>
      applyStateOutcome(client, id, outcome, { now: new Date(), auth: tiers.auth }),
    );

  before(async () => {
    tiers = await startTiers();
    layout = layoutOfCounty(tiers.cfg, 'pine');
    registrar = (await tiers.auth.createRegistrar()).authorization;
    db = await superClient('county');
  });
  after(async () => {
    await tiers?.close();
    await db?.end();
  });

  it('applies outcomes in rank order and ignores repeats, regressions and id changes', async () => {
    const id = await applyFor(nextRegular());
    const swid = 'AAAA-BBBB-CCCC-DDDD';
    // Not approved yet: a state outcome does nothing.
    assert.equal(await apply(id, { status: 'registered', statewideId: swid, reason: null }), false);
    await db.query(
      "UPDATE applications SET status = 'approved', decided_at = now() WHERE id = $1",
      [id],
    );
    assert.equal(await apply(id, { status: 'registered', statewideId: swid, reason: null }), true);
    // The earlier event arriving late, a repeat and a rejection are all no-ops.
    assert.equal(
      await apply(id, { status: 'pending_federal', statewideId: swid, reason: null }),
      false,
    );
    assert.equal(await apply(id, { status: 'registered', statewideId: swid, reason: null }), false);
    assert.equal(
      await apply(id, { status: 'rejected', statewideId: null, reason: 'already_registered' }),
      false,
    );
    // A different statewide id is never taken.
    assert.equal(
      await apply(id, {
        status: 'pending_review',
        statewideId: 'ZZZZ-ZZZZ-ZZZZ-ZZZZ',
        reason: 'cross_state_match',
      }),
      false,
    );
    assert.equal(
      await apply(id, { status: 'pending_review', statewideId: swid, reason: 'cross_state_match' }),
      true,
    );
    assert.deepEqual(await row(id), {
      status: 'pending_review',
      reason: 'cross_state_match',
      statewide_id: swid,
      principal_id: null,
    });
    assert.deepEqual(await stateEvents(id), [
      ['registered', null],
      ['pending_review', 'cross_state_match'],
    ]);
    assert.equal(
      await apply(randomUUID(), { status: 'registered', statewideId: swid, reason: null }),
      false,
    );
  });

  it('federal down: pending_federal and no code; the loops bring it to registered', async () => {
    await tiers.stopFederal();
    const id = await applyFor(nextRegular());
    let r: RegistrarActionResponse;
    try {
      r = await action(id, 'approve');
    } finally {
      await tiers.startFederal();
    }
    assert.equal(r.stateContacted, true);
    assert.equal(r.application.status, 'pending_federal');
    assert.equal(r.enrollmentCode, null);
    assert.ok(r.application.statewideId !== null);

    // Pine pulls first: the state still says pending_federal, so nothing changes.
    await runOnce(tiers.pine);
    assert.equal((await row(id)).status, 'pending_federal');
    const afterFirstPull = await cursor();
    assert.ok(afterFirstPull !== null && afterFirstPull > 0);

    await runOnce(tiers.aurora);
    await runOnce(tiers.pine);
    const now = await row(id);
    assert.equal(now.status, 'registered');
    assert.equal(now.statewide_id, r.application.statewideId);
    assert.equal(now.principal_id, null);
    assert.deepEqual(await stateEvents(id), [
      ['pending_federal', null],
      ['registered', null],
    ]);
    assert.ok(((await cursor()) ?? 0) > afterFirstPull);

    // Idempotent: another pass adds nothing.
    await runOnce(tiers.pine);
    assert.equal((await stateEvents(id)).length, 2);

    const issued = await action(id, 'enrollment-code');
    assert.ok(issued.enrollmentCode !== null);
  });

  it('S10: a cross-state match reaches the county on its next pull', async () => {
    const id = await applyFor(plainIdentity(moverIdentity(layout, 0)));
    const r = await action(id, 'approve');
    assert.equal(r.application.status, 'registered');
    assert.ok(r.enrollmentCode !== null);

    // Borealis registers the same person: federal flags aurora's registration too.
    const harborMover = moverIdentity(layoutOfCounty(tiers.cfg, 'harbor'), 0);
    const borealisKey = tiers.identities.get('borealis');
    assert.ok(borealisKey);
    const borealis = createPeerClient({
      identity: borealisKey,
      peerBaseUrl: () => `http://127.0.0.1:${tiers.ports.get('federal') ?? 1}`,
      timeoutMs: 2000,
    });
    const fed = await borealis.call('federal', {
      method: 'POST',
      path: '/fingerprints',
      body: {
        stateId: 'borealis',
        statewideId: 'B0RE-0000-0000-0003',
        fp: bytesToB64u(computeFingerprint(STATES_KEY, harborMover, calendarYear(new Date()))),
        keyCheck: bytesToB64u(statesKeyCheck(STATES_KEY)),
        registrationYear: calendarYear(new Date()),
      },
      schema: FingerprintResponseSchema,
    });
    assert.ok(fed.ok, JSON.stringify(fed));
    assert.equal(fed.body.status, 'duplicate');

    assert.equal((await row(id)).status, 'registered');
    await runOnce(tiers.aurora);
    await runOnce(tiers.pine);
    assert.deepEqual(
      { status: (await row(id)).status, reason: (await row(id)).reason },
      { status: 'pending_review', reason: 'cross_state_match' },
    );
    assert.deepEqual(await stateEvents(id), [
      ['registered', null],
      ['pending_review', 'cross_state_match'],
    ]);

    // The code issued while registered is dead now (superseded in the same transaction), and no
    // new one can be issued.
    const principalId = (await row(id)).principal_id as string;
    const codes = await db.query(
      'SELECT superseded_at IS NOT NULL AS superseded, used_at FROM enrollment_codes WHERE principal_id = $1',
      [principalId],
    );
    assert.deepEqual(codes.rows, [{ superseded: true, used_at: null }]);
    const issue = await tiers.pine.app.inject({
      method: 'POST',
      url: `/registrar/applications/${id}/enrollment-code`,
      payload: {},
      headers: { authorization: registrar },
    });
    assert.equal(issue.statusCode, 409, issue.body);
    assert.equal((issue.json() as { error: string }).error, 'not_registered');

    // A passkey enrolled before the flag can still be revoked (no new code while under review).
    await tiers.auth.addPasskey(principalId);
    const recovery = await tiers.pine.app.inject({
      method: 'POST',
      url: `/registrar/applications/${id}/recovery`,
      payload: { identityReverified: true },
      headers: { authorization: registrar },
    });
    assert.equal(recovery.statusCode, 200, recovery.body);
    const recovered = RegistrarActionResponseSchema.parse(recovery.json());
    assert.equal(recovered.enrollmentCode, null);
    assert.equal(recovered.application.status, 'pending_review');
    assert.equal(recovered.application.enrollment.activePasskeys, 0);
    assert.equal(recovered.application.enrollment.activeCodeExpiresAt, null);
  });

  it('skips events for applications it does not hold and replays safely from cursor 0', async () => {
    // A registration aurora holds for a pine application id pine never had.
    const unknownId = randomUUID();
    const ghost = await tiers.pine.ctx.peers.call('aurora', {
      method: 'POST',
      path: '/registry',
      body: {
        countyId: 'pine',
        applicationId: unknownId,
        identity: nextRegular(),
        registrationYear: calendarYear(new Date()),
      },
      schema: RegistryResponseSchema,
    });
    assert.ok(ghost.ok && ghost.body.status === 'registered');
    const before = await cursor();
    await runOnce(tiers.pine);
    const after = await cursor();
    assert.ok(after !== null && before !== null && after > before);
    const { rows } = await db.query('SELECT 1 FROM applications WHERE id = $1', [unknownId]);
    assert.equal(rows.length, 0);

    // Replaying the whole feed changes nothing.
    const count = async () =>
      Number((await db.query('SELECT count(*) AS n FROM application_events')).rows[0].n);
    const eventsBefore = await count();
    await db.query("UPDATE sync_cursors SET cursor = 0 WHERE peer_tier_id = 'aurora'");
    await runOnce(tiers.pine);
    assert.equal(await count(), eventsBefore);
    assert.equal(await cursor(), after);
  });

  it('a pull while the state is down changes nothing and keeps the cursor', async () => {
    const before = await cursor();
    await tiers.stopAurora();
    try {
      await runOnce(tiers.pine);
      assert.equal(await cursor(), before);
    } finally {
      await tiers.startAurora();
    }
  });
});
