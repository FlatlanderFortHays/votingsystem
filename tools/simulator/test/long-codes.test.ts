// Codes for registrations with a passphrase (DESIGN 5, 6, 20; passphrase spec 6, 7), against stub
// counties: the automatic simulated registrar opts in to 16-character codes on approve and
// enrollment-code (as the new registrar page does); POST /sim/my-code releases a held 16-character
// code only to a request that says the page can show one (acceptLongCodes) and otherwise answers
// the old shape with no code and records no code request; a 12-character code is released either
// way; a held mailed code lives 14 days. POST /sim/recovery-check-in forwards the opt-in to
// recover-account only when the page sent it, and passes a long_code_not_accepted refusal on as
// 409 with a reload hint, rejecting the vehicle. POST /sim/check-in takes no opt-in. No code, token
// or identity value reaches a log line or the status.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ErrorBodySchema,
  SIM_MY_CODE_FORMAT,
  SimMyCodeResponseSchema,
  SimRecoveryResponseSchema,
  type SimManualCode,
} from '@vs/shared';
import { pruneManualCodes, SIM_MANUAL_CODES_MAX } from '../src/approve.js';
import type { SimContext } from '../src/context.js';
import {
  approveCalls,
  assertClean,
  codeCalls,
  LONG_CODE_TTL_MS,
  NOW,
  withRig,
  type Rig,
  type StubApp,
} from './approve-world.js';

const errorOf = (res: { json(): unknown }): string => ErrorBodySchema.parse(res.json()).error;

/** POST /sim/my-code, with or without the new site's opt-in. */
async function myCode(rig: Rig, entry: StubApp, acceptLongCodes: boolean) {
  const body = { ...rig.handle(entry), ...(acceptLongCodes ? { acceptLongCodes: true } : {}) };
  const res = await rig.post('/sim/my-code', body);
  assert.equal(res.statusCode, 200, res.body);
  return SimMyCodeResponseSchema.parse(res.json());
}

describe('16-character codes for passphrase registrations (stub counties)', () => {
  it('the automatic simulated registrar opts in on approve and enrollment-code', async () => {
    await withRig({}, async (rig) => {
      const { world, t } = rig;
      world.longCodes = true;
      const approved = world.add('pine', { regular: 5 });
      await t.sim.runApprovalPass();
      assert.equal(world.count(approveCalls), 1);
      // A registered applicant without a held code asks: the next pass issues one.
      world.approveResult = 'registered';
      const later = world.add('pine', { regular: 6 });
      later.app.status = 'registered';
      assert.equal((await myCode(rig, later, true)).enrollmentCode, null);
      await t.sim.runApprovalPass();
      assert.equal(world.count(codeCalls), 1);
      assert.deepEqual(
        world.actionCalls.map((c) => [c.id, c.action, c.body]),
        [
          [approved.app.applicationId, 'approve', { acceptLongCodes: true }],
          [later.app.applicationId, 'enrollment-code', { acceptLongCodes: true }],
        ],
      );
      assert.ok(world.codes.every((c) => c.length === 19));
      assertClean(rig);
    });
  });

  it('my-code releases a long code only with the opt-in; without it: no code, no code request', async () => {
    await withRig({}, async (rig) => {
      const { world, t } = rig;
      world.longCodes = true;
      const entry = world.add('pine', { regular: 5 });
      await t.sim.runApprovalPass();
      const code = world.codes[0];
      assert.equal(code?.length, 19);
      assert.equal(t.sim.status().codesWaiting, 1);

      // The deployed older site (no opt-in): the old answer shape, no code ...
      const old = await myCode(rig, entry, false);
      assert.deepEqual(Object.keys(old).sort(), [
        'applicationId',
        'countyId',
        'enrollmentCode',
        'format',
        'status',
      ]);
      assert.equal(old.format, SIM_MY_CODE_FORMAT);
      assert.equal(old.status, 'registered');
      assert.equal(old.enrollmentCode, null);
      assert.ok(t.logs.some((l) => l.includes('enrollment code withheld: page out of date')));
      // ... and no code request: the next pass issues nothing, the held code stands.
      await t.sim.runApprovalPass();
      assert.equal(world.count(codeCalls), 0);
      assert.equal(t.sim.status().codesWaiting, 1);

      // The new site (opt-in): the code, until it expires 14 days after it was issued.
      for (let i = 0; i < 2; i++) {
        const fresh = await myCode(rig, entry, true);
        assert.deepEqual(fresh.enrollmentCode, {
          code,
          expiresAt: new Date(NOW.getTime() + LONG_CODE_TTL_MS).toISOString(),
        });
      }
      rig.clock.advance(LONG_CODE_TTL_MS - 60_000);
      await t.sim.runApprovalPass();
      assert.equal((await myCode(rig, entry, true)).enrollmentCode?.code, code);
      rig.clock.advance(60_000);
      assert.equal((await myCode(rig, entry, true)).enrollmentCode, null);
      assert.equal(t.sim.status().codesWaiting, 0);
      assertClean(rig);
    });
  });

  it('a 12-character code is released with or without the opt-in', async () => {
    await withRig({}, async (rig) => {
      const entry = rig.world.add('pine', { regular: 5 });
      await rig.t.sim.runApprovalPass();
      const code = rig.world.codes[0];
      assert.equal(code?.length, 14);
      assert.equal((await myCode(rig, entry, false)).enrollmentCode?.code, code);
      assert.equal((await myCode(rig, entry, true)).enrollmentCode?.code, code);
      assert.equal(
        rig.t.logs.some((l) => l.includes('withheld')),
        false,
      );
    });
  });

  it('my-code and check-in refuse a malformed opt-in; check-in takes none at all', async () => {
    await withRig({}, async (rig) => {
      const entry = rig.world.add('pine', { regular: 5 }, undefined, 0);
      for (const value of [false, 'yes', 1]) {
        const res = await rig.post('/sim/my-code', {
          ...rig.handle(entry),
          acceptLongCodes: value,
        });
        assert.equal(res.statusCode, 400, String(value));
        assert.equal(errorOf(res), 'bad_request');
      }
      const checkIn = await rig.post('/sim/check-in', {
        ...rig.handle(entry),
        acceptLongCodes: true,
      });
      assert.equal(checkIn.statusCode, 400);
      assert.equal(errorOf(checkIn), 'bad_request');
      const plain = await rig.post('/sim/check-in', rig.handle(entry));
      assert.equal(plain.statusCode, 200, plain.body);
    });
  });
});

/** POST /sim/my-code as the new site sends it after a code failed (review PP-1). */
async function myCodeAfterFailure(rig: Rig, entry: StubApp, failedCode: string) {
  const res = await rig.post('/sim/my-code', {
    ...rig.handle(entry),
    acceptLongCodes: true,
    failedCode,
  });
  assert.equal(res.statusCode, 200, res.body);
  return SimMyCodeResponseSchema.parse(res.json());
}

describe('dead held codes and the per-application code limit (stub counties)', () => {
  it('a held code the page saw fail is dropped and replaced, even out of the queue window (review PP-1)', async () => {
    await withRig({}, async (rig) => {
      const { world, t } = rig;
      world.longCodes = true;
      // 50 registered applications fill the queue's `recent` (the stub lists in insertion order).
      for (let i = 0; i < 50; i++)
        world.add('pine', { regular: 100 + i }).app.status = 'registered';
      const entry = world.add('pine', { regular: 5 });
      await t.sim.runApprovalPass();
      const first = world.codes.at(-1);
      assert.equal(first?.length, 19);
      assert.equal((await myCode(rig, entry, true)).enrollmentCode?.code, first);
      // Cancelled at the county after 5 wrong passphrases; the queue no longer shows it, so the
      // pass cannot see that the held code is dead ...
      entry.app.enrollment.activeCodeExpiresAt = null;
      await t.sim.runApprovalPass();
      assert.equal((await myCode(rig, entry, true)).enrollmentCode?.code, first);
      // ... but the page that saw it fail says so: dropped, a code request, a new code.
      const asked = await myCodeAfterFailure(rig, entry, first ?? '');
      assert.equal(asked.enrollmentCode, null);
      assert.ok(t.logs.some((l) => l.includes('held enrollment code dropped: it failed')));
      await t.sim.runApprovalPass();
      assert.equal(world.count(codeCalls), 1);
      const second = world.codes.at(-1);
      assert.notEqual(second, first);
      // The same failed code named again never drops the new one.
      assert.equal(
        (await myCodeAfterFailure(rig, entry, first ?? '')).enrollmentCode?.code,
        second,
      );
      // A failed code that is not the held one changes nothing either.
      const other = 'K7M2-QX9P-H3N8-ZZZZ';
      assert.equal((await myCodeAfterFailure(rig, entry, other)).enrollmentCode?.code, second);
      assertClean(rig);
    });
  });

  it('at most 3 long codes per application a day from the simulated registrar (review PP-3)', async () => {
    await withRig({}, async (rig) => {
      const { world, t, clock } = rig;
      world.longCodes = true;
      const entry = world.add('pine', { regular: 5 });
      await t.sim.runApprovalPass(); // the first code, with the approval
      for (let i = 0; i < 2; i++) {
        entry.app.enrollment.activeCodeExpiresAt = null; // cancelled: 5 wrong passphrases
        await myCodeAfterFailure(rig, entry, world.codes.at(-1) ?? '');
        await t.sim.runApprovalPass();
      }
      assert.equal(world.count(codeCalls), 2);
      const third = world.codes.at(-1) ?? '';
      // The fourth in a day: no code is issued; the page keeps getting none.
      entry.app.enrollment.activeCodeExpiresAt = null;
      assert.equal((await myCodeAfterFailure(rig, entry, third)).enrollmentCode, null);
      await t.sim.runApprovalPass();
      assert.equal(world.count(codeCalls), 2);
      assert.ok(t.logs.some((l) => l.includes('daily limit for the application')));
      assert.equal((await myCode(rig, entry, true)).enrollmentCode, null);
      await t.sim.runApprovalPass();
      assert.equal(world.count(codeCalls), 2);
      // A day later the application may have one again.
      clock.advance(86_400_000);
      await myCode(rig, entry, true);
      await t.sim.runApprovalPass();
      assert.equal(world.count(codeCalls), 3);
      assert.notEqual(world.codes.at(-1), third);
      assertClean(rig);
    });
  });

  it('legacy 12-character codes never count against the daily limit', async () => {
    await withRig({}, async (rig) => {
      const { world, t } = rig;
      const entry = world.add('pine', { regular: 5 });
      await t.sim.runApprovalPass();
      for (let i = 0; i < 4; i++) {
        entry.app.enrollment.activeCodeExpiresAt = null;
        await myCodeAfterFailure(rig, entry, world.codes.at(-1) ?? '');
        await t.sim.runApprovalPass();
      }
      assert.equal(world.count(codeCalls), 4);
      assert.ok(world.codes.every((c) => c.length === 14));
    });
  });
});

describe('POST /sim/recovery-check-in and the passphrase opt-in (stub counties)', () => {
  it('forwards acceptLongCodes to recover-account only when the page sent it', async () => {
    await withRig({}, async (rig) => {
      const { world } = rig;
      world.longCodes = true;
      const vehicle = world.add('pine', { regular: 5 }, undefined, 0);
      const res = await rig.post('/sim/recovery-check-in', {
        ...rig.handle(vehicle),
        acceptLongCodes: true,
      });
      assert.equal(res.statusCode, 200, res.body);
      const answer = SimRecoveryResponseSchema.parse(res.json());
      assert.equal(answer.enrollmentCode?.code.length, 19);
      assert.deepEqual(world.recoverCalls, [
        {
          id: vehicle.app.applicationId,
          body: { identityReverified: true, acceptLongCodes: true },
        },
      ]);
      assertClean(rig);
    });
    // The older site: the body it always sent, and a 12-character code for its key-less vehicle.
    await withRig({}, async (rig) => {
      const vehicle = rig.world.add('pine', { regular: 5 }, undefined, 0);
      const res = await rig.post('/sim/recovery-check-in', rig.handle(vehicle));
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(SimRecoveryResponseSchema.parse(res.json()).enrollmentCode?.code.length, 14);
      assert.deepEqual(rig.world.recoverCalls, [
        { id: vehicle.app.applicationId, body: { identityReverified: true } },
      ]);
    });
  });

  it('long_code_not_accepted: 409 with a reload hint; the vehicle is rejected (other)', async () => {
    await withRig({}, async (rig) => {
      const { world, t, clock } = rig;
      world.longCodes = true;
      const vehicle = world.add('pine', { regular: 5 }, undefined, 0);
      const res = await rig.post('/sim/recovery-check-in', rig.handle(vehicle));
      assert.equal(res.statusCode, 409, res.body);
      const body = ErrorBodySchema.parse(res.json());
      assert.equal(body.error, 'long_code_not_accepted');
      assert.equal(
        body.message,
        'This page is out of date: reload it and start the recovery again.',
      );
      assert.equal(world.recoverCalls.length, 1);
      assert.deepEqual(
        world.rejectCalls.map((c) => [c.id, c.body]),
        [[vehicle.app.applicationId, { reason: 'other' }]],
      );
      assert.ok(t.logs.some((l) => l.includes('recovery refused') && l.includes('long_code')));
      // Never approved later.
      clock.advance(60_000);
      await t.sim.runApprovalPass();
      assert.equal(world.count(approveCalls), 0);
      assertClean(rig);
    });
  });
});

describe('held codes (memory only)', () => {
  it('pruneManualCodes drops expired codes and the oldest beyond SIM_MANUAL_CODES_MAX', () => {
    const now = NOW.getTime();
    const manualCodes = new Map<string, SimManualCode>();
    const add = (i: number, expiresMs: number): void => {
      manualCodes.set(`app-${i}`, {
        countyId: 'pine',
        applicationId: `app-${i}`,
        code: 'K7M2-QX9P-H3N8-0000',
        expiresAt: new Date(expiresMs).toISOString(),
      });
    };
    add(0, now - 1); // expired
    for (let i = 1; i <= SIM_MANUAL_CODES_MAX + 5; i++) add(i, now + LONG_CODE_TTL_MS);
    const sim = { now: () => NOW, manualCodes } as unknown as SimContext;
    pruneManualCodes(sim);
    assert.equal(manualCodes.size, SIM_MANUAL_CODES_MAX);
    assert.equal(manualCodes.has('app-0'), false);
    assert.equal(manualCodes.has('app-5'), false);
    assert.equal(manualCodes.has('app-6'), true);
    assert.equal(manualCodes.has(`app-${SIM_MANUAL_CODES_MAX + 5}`), true);
  });
});
