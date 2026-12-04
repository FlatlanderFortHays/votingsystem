// POST /sim/check-in, the voting wizard's "DMV check-in (simulated)" step (Phase 5a spec 7.9),
// against stub counties: the status token is checked with the county exactly as for my-code (one
// try; wrong token or unknown id 404, unknown county 400, a county that cannot answer 503, its 429
// passed on in public mode); only a `submitted` application is checked in; check-ins are held in
// memory only, bounded and expiring; the automatic simulated registrar approves a checked-in
// application at once and an unchecked one only once it is SIM_AUTO_APPROVE.uncheckedApproveAfterMs
// old (the deployed site's fallback); nothing but the county reaches the log.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  ErrorBodySchema,
  SIM_AUTO_APPROVE,
  SIM_CHECK_IN,
  SimCheckInResponseSchema,
  SimStatusV5Schema,
} from '@vs/shared';
import { pruneCheckIns } from '../src/check-in.js';
import type { CheckIn } from '../src/context.js';
import { approveCalls, assertClean, FAST, sleep, withRig, type Rig } from './approve-world.js';
import { waitFor } from './helpers.js';

const errorOf = (res: { json(): unknown }): string => ErrorBodySchema.parse(res.json()).error;

async function checkIn(rig: Rig, body: unknown) {
  return rig.post('/sim/check-in', body);
}

/** Every file under a folder (recursively), as text. */
async function allText(dir: string): Promise<string> {
  const names = await readdir(dir, { recursive: true });
  let out = '';
  for (const name of names) {
    try {
      out += await readFile(join(dir, String(name)), 'utf8');
    } catch {
      // a folder
    }
  }
  return out;
}

describe('POST /sim/check-in (stub counties)', () => {
  it('checks the status token with the county like my-code; only submitted is checked in', async () => {
    await withRig({}, async (rig) => {
      const { world, t } = rig;
      const fresh = world.add('pine', { regular: 5 }, undefined, 0);
      // Wrong token, unknown id, another county: all 404, nothing recorded.
      for (const body of [
        rig.handle(fresh, 'A'.repeat(43)),
        { ...rig.handle(fresh), applicationId: '00000000-0000-4000-8000-000000000009' },
        { ...rig.handle(fresh), countyId: 'cedar' },
      ]) {
        const res = await checkIn(rig, body);
        assert.equal(res.statusCode, 404, res.body);
        assert.equal(errorOf(res), 'not_found');
      }
      const unknown = await checkIn(rig, { ...rig.handle(fresh), countyId: 'nowhere' });
      assert.equal(unknown.statusCode, 400);
      assert.equal(errorOf(unknown), 'unknown_county');
      assert.equal((await checkIn(rig, { x: 1 })).statusCode, 400);
      assert.equal(t.sim.statusV5().checkInsWaiting, 0);

      // The right token: checked in (idempotent).
      for (let i = 0; i < 2; i++) {
        const res = await checkIn(rig, rig.handle(fresh));
        assert.equal(res.statusCode, 200, res.body);
        assert.deepEqual(SimCheckInResponseSchema.parse(res.json()), {
          format: 'vs-sim-check-in/v1',
          countyId: 'pine',
          applicationId: fresh.app.applicationId,
          status: 'submitted',
          checkedIn: true,
        });
      }
      assert.equal(SimStatusV5Schema.parse(t.sim.statusV5()).checkInsWaiting, 1);

      // An application already decided: answered, nothing to check in.
      const decided = world.add('pine', { regular: 6 }, undefined, 0);
      decided.app.status = 'registered';
      const res = await checkIn(rig, rig.handle(decided));
      assert.equal(res.statusCode, 200);
      assert.equal(SimCheckInResponseSchema.parse(res.json()).checkedIn, false);
      assert.equal(t.sim.statusV5().checkInsWaiting, 1);

      // A county that cannot answer: 503 (local mode: its 429 too); nothing recorded.
      const other = world.add('cedar', { regular: 5 }, undefined, 0);
      const asked = world.count(/^cedar GET \/applications\/[^/]+\/status$/);
      for (const mode of ['down', 'busy'] as const) {
        world.statusFail.set('cedar', mode);
        const r = await checkIn(rig, rig.handle(other));
        assert.equal(r.statusCode, 503, `${mode}: ${r.body}`);
        assert.equal(errorOf(r), 'tier_unavailable');
      }
      // One try only: two status asks for the two failures.
      assert.equal(world.count(/^cedar GET \/applications\/[^/]+\/status$/), asked + 2);
      assert.equal(t.sim.statusV5().checkInsWaiting, 1);

      // Logs: the county only; the status: the count only; sim-data: nothing.
      assert.ok(t.logs.some((l) => l.includes('check-in recorded') && l.includes('pine')));
      assertClean(rig);
      const status = JSON.stringify(t.sim.statusV5());
      assert.equal(status.includes(fresh.app.applicationId), false);
      const files = await allText(t.dirs.dataDir);
      assert.equal(files.includes(fresh.app.applicationId), false);
      assert.equal(files.includes(fresh.token), false);
    });
  });

  it('public mode: the county is asked on the visitor’s behalf and its 429 is passed on', async () => {
    await withRig({ mode: 'public' }, async (rig) => {
      const { world } = rig;
      const fresh = world.add('pine', { regular: 5 }, undefined, 0);
      const ok = await checkIn(rig, rig.handle(fresh));
      assert.equal(ok.statusCode, 200, ok.body);
      const ask = world.calls.find((c) => /^pine GET \/applications\/[^/]+\/status$/.test(c.line));
      assert.ok(ask?.clientIp, 'the visitor address is sent to the county');
      world.statusFail.set('pine', 'busy');
      const busy = await checkIn(rig, rig.handle(fresh));
      assert.equal(busy.statusCode, 429);
      assert.equal(errorOf(busy), 'rate_limited');
      assert.ok(busy.headers['retry-after']);
    });
  });

  it('the simulated registrar approves a checked-in application at once, an unchecked one after 20 s', async () => {
    await withRig({}, async (rig) => {
      const { world, t, clock } = rig;
      const checked = world.add('pine', { regular: 5 }, undefined, 0);
      const unchecked = world.add('pine', { regular: 6 }, undefined, 0);
      const approvedIds = (): string[] =>
        world.calls.filter((c) => approveCalls.test(c.line)).map((c) => c.line.split('/')[3] ?? '');

      // Neither checked in: nothing approved yet.
      await t.sim.runApprovalPass();
      assert.deepEqual(approvedIds(), []);

      assert.equal((await checkIn(rig, rig.handle(checked))).statusCode, 200);
      const pass = await t.sim.runApprovalPass();
      assert.equal(pass.approved, 1);
      assert.deepEqual(approvedIds(), [checked.app.applicationId]);
      // The check-in is used up by the approval.
      assert.equal(t.sim.statusV5().checkInsWaiting, 0);

      // Just under 20 s: the unchecked one still waits; at 20 s it is approved (the fallback).
      clock.advance(SIM_AUTO_APPROVE.uncheckedApproveAfterMs - 1);
      assert.equal((await t.sim.runApprovalPass()).approved, 0);
      clock.advance(1);
      assert.equal((await t.sim.runApprovalPass()).approved, 1);
      assert.deepEqual(approvedIds(), [checked.app.applicationId, unchecked.app.applicationId]);
      assertClean(rig);
    });
  });

  it('a check-in nudges the running loop: approved within a pass, not after 20 s', async () => {
    await withRig({ autoApprove: { ...FAST, idleIntervalMs: 60_000 } }, async (rig) => {
      const { world } = rig;
      // The loop's next pass is a minute away (it found no registrar at its start).
      const fresh = world.add('pine', { regular: 5 }, undefined, 0);
      assert.equal((await checkIn(rig, rig.handle(fresh))).statusCode, 200);
      await waitFor(() => fresh.app.status !== 'submitted', 5_000);
      await sleep(50);
      assert.equal(world.count(approveCalls), 1);
    });
  });

  it('check-ins are bounded (oldest dropped) and expire after the time to live', async () => {
    const map = new Map<string, CheckIn>();
    for (let i = 0; i <= SIM_CHECK_IN.max; i++) map.set(`id-${i}`, { countyId: 'pine', atMs: i });
    pruneCheckIns(map, SIM_CHECK_IN.max);
    assert.equal(map.size, SIM_CHECK_IN.max);
    assert.equal(map.has('id-0'), false);
    assert.ok(map.has(`id-${SIM_CHECK_IN.max}`));
    pruneCheckIns(map, SIM_CHECK_IN.ttlMs + 10);
    assert.ok(map.size < SIM_CHECK_IN.max);
    pruneCheckIns(map, SIM_CHECK_IN.ttlMs + SIM_CHECK_IN.max + 1);
    assert.equal(map.size, 0);

    await withRig({}, async (rig) => {
      const fresh = rig.world.add('pine', { regular: 5 }, undefined, 0);
      assert.equal((await checkIn(rig, rig.handle(fresh))).statusCode, 200);
      assert.equal(rig.t.sim.statusV5().checkInsWaiting, 1);
      rig.clock.advance(SIM_CHECK_IN.ttlMs);
      assert.equal(rig.t.sim.statusV5().checkInsWaiting, 0);
    });
  });
});
