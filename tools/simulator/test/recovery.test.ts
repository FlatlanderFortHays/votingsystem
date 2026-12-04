// POST /sim/recovery-check-in, "Lost your passkey?" (Phase 5a spec 7.9), against stub counties:
// the status token is checked with the county like my-code; the application must still be
// `submitted` (409 not_submitted); the county's simulated registrar must be signed in (503
// not_ready); then, as that registrar, the county's recover-account action runs once on it. Each
// county answer is mapped: an outcome to 200 with the code (or none when the passkeys were revoked
// and the registration is held), no_registration / held_for_review / registration_year_passed /
// invalid_status to 409 with the same code, 429 to 429, anything else to 503 tier_unavailable. A
// refused no_registration or held_for_review leaves the application submitted, so the simulator
// rejects it; the automatic simulated registrar never approves a recovery application. The code is
// only in the answer: never in the status, a log line or sim-data.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ErrorBodySchema, SimRecoveryResponseSchema } from '@vs/shared';
import { approveCalls, assertClean, withRig, type Rig } from './approve-world.js';

const errorOf = (res: { json(): unknown }): string => ErrorBodySchema.parse(res.json()).error;
const recover = (rig: Rig, body: unknown) => rig.post('/sim/recovery-check-in', body);
/** The `client` field of a test log line ("<level> <message> <json>"). */
const clientOf = (line: string): unknown =>
  (JSON.parse(line.slice(line.indexOf('{'))) as { client?: unknown }).client;

async function allText(dir: string): Promise<string> {
  let out = '';
  for (const name of await readdir(dir, { recursive: true })) {
    try {
      out += await readFile(join(dir, String(name)), 'utf8');
    } catch {
      // a folder
    }
  }
  return out;
}

describe('POST /sim/recovery-check-in (stub counties)', () => {
  it('runs recover-account as the registrar and releases the code only in the answer', async () => {
    await withRig({}, async (rig) => {
      const { world, t } = rig;
      const vehicle = world.add('pine', { regular: 5 }, undefined, 0);
      const res = await recover(rig, rig.handle(vehicle));
      assert.equal(res.statusCode, 200, res.body);
      const answer = SimRecoveryResponseSchema.parse(res.json());
      assert.equal(answer.outcome, 'recovered');
      assert.equal(answer.applicationId, vehicle.app.applicationId);
      const code = answer.enrollmentCode?.code;
      assert.ok(code);
      assert.ok(world.codes.includes(code));
      // Once, as pine's registrar, with the re-verified identity flag.
      assert.deepEqual(world.recoverCalls, [
        { id: vehicle.app.applicationId, body: { identityReverified: true } },
      ]);
      assert.equal(world.count(/^pine POST \/registrar\/applications\/[^/]+\/recover-account$/), 1);
      // The code is nowhere else: status (every version), logs, sim-data.
      for (const path of ['/sim/status', '/sim/status/v4', '/sim/status/v5']) {
        const { simRequest } = await import('./helpers.js');
        assert.equal((await simRequest(t, { path })).body.includes(code), false, path);
      }
      assert.equal(t.logs.join('\n').includes(code), false);
      assert.equal((await allText(t.dirs.dataDir)).includes(code), false);
      assert.ok(t.logs.some((l) => l.includes('recovery code released') && l.includes('pine')));
      assertClean(rig);
      // Not held: asking again (the application is decided now) gets no code.
      const again = await recover(rig, rig.handle(vehicle));
      assert.equal(again.statusCode, 409);
      assert.equal(errorOf(again), 'not_submitted');
    });
  });

  it('names the visitor in every recovery log line: a keyed tag in public mode (review flows F4)', async () => {
    for (const mode of ['public', 'local'] as const) {
      await withRig({ mode }, async (rig) => {
        const vehicle = rig.world.add('pine', { regular: 5 }, undefined, 0);
        const res = await recover(rig, rig.handle(vehicle));
        assert.equal(res.statusCode, 200, res.body);
        const line = rig.t.logs.find((l) => l.includes('recovery code released'));
        assert.ok(line, mode);
        const client = clientOf(line);
        if (mode === 'public') assert.match(String(client), /^[0-9a-f]{8}$/, line);
        else assert.equal(client, 'local', line);
        // Refused too.
        rig.world.recoverAnswer = { status: 409, error: 'no_registration' };
        const other = rig.world.add('pine', { regular: 6 }, undefined, 0);
        assert.equal((await recover(rig, rig.handle(other))).statusCode, 409);
        const refused = rig.t.logs.find((l) => l.includes('recovery refused'));
        assert.ok(refused);
        assert.equal(clientOf(refused), client);
      });
    }
  });

  it('each outcome: a first code when there was no passkey; none when held for review', async () => {
    for (const outcome of ['code_issued', 'revoked_held'] as const) {
      await withRig({}, async (rig) => {
        rig.world.recoverAnswer = outcome;
        const vehicle = rig.world.add('pine', { regular: 5 }, undefined, 0);
        const res = await recover(rig, rig.handle(vehicle));
        assert.equal(res.statusCode, 200, res.body);
        const answer = SimRecoveryResponseSchema.parse(res.json());
        assert.equal(answer.outcome, outcome);
        assert.equal(answer.enrollmentCode === null, outcome === 'revoked_held');
        assert.ok(
          rig.t.logs.some((l) =>
            l.includes(
              outcome === 'revoked_held'
                ? 'recovery: passkeys revoked, held'
                : 'recovery code released',
            ),
          ),
        );
      });
    }
  });

  it('maps every county refusal; a refused vehicle is rejected and never auto-approved', async () => {
    const cases = [
      [{ status: 409, error: 'no_registration' }, 409, 'no_registration', 'identity_not_verified'],
      [{ status: 409, error: 'held_for_review' }, 409, 'held_for_review', 'duplicate_application'],
      [{ status: 409, error: 'registration_year_passed' }, 409, 'registration_year_passed', null],
      [{ status: 409, error: 'invalid_status' }, 409, 'invalid_status', null],
      [{ status: 409, error: 'something_else' }, 503, 'tier_unavailable', null],
      [{ status: 429, error: 'rate_limited' }, 429, 'rate_limited', null],
      [{ status: 500, error: 'internal' }, 503, 'tier_unavailable', null],
      [{ status: 404, error: 'not_found' }, 503, 'tier_unavailable', null],
    ] as const;
    for (const [answer, status, error, rejectedAs] of cases) {
      await withRig({}, async (rig) => {
        const { world, t, clock } = rig;
        world.recoverAnswer = { ...answer };
        const vehicle = world.add('pine', { regular: 5 }, undefined, 0);
        const res = await recover(rig, rig.handle(vehicle));
        const label = `${answer.status} ${answer.error}`;
        assert.equal(res.statusCode, status, `${label}: ${res.body}`);
        assert.equal(errorOf(res), error, label);
        if (status === 429) assert.ok(res.headers['retry-after'], label);
        // Sent once (a 429 or 5xx is not retried while the visitor waits).
        assert.equal(world.recoverCalls.length, 1, label);
        assert.deepEqual(
          world.rejectCalls.map((c) => c.body.reason),
          rejectedAs === null ? [] : [rejectedAs],
          label,
        );
        // The automatic simulated registrar never approves it, even past the fallback age.
        clock.advance(60_000);
        await t.sim.runApprovalPass();
        assert.equal(world.count(approveCalls), 0, label);
        assertClean(rig);
      });
    }
  });

  it('checks the token like my-code; refuses a decided application and a missing registrar', async () => {
    await withRig({}, async (rig) => {
      const { world } = rig;
      const vehicle = world.add('pine', { regular: 5 }, undefined, 0);
      const wrong = await recover(rig, rig.handle(vehicle, 'A'.repeat(43)));
      assert.equal(wrong.statusCode, 404);
      assert.equal(errorOf(wrong), 'not_found');
      const unknown = await recover(rig, { ...rig.handle(vehicle), countyId: 'nowhere' });
      assert.equal(errorOf(unknown), 'unknown_county');
      world.statusFail.set('pine', 'down');
      assert.equal(errorOf(await recover(rig, rig.handle(vehicle))), 'tier_unavailable');
      world.statusFail.delete('pine');
      vehicle.app.status = 'registered';
      const decided = await recover(rig, rig.handle(vehicle));
      assert.equal(decided.statusCode, 409);
      assert.equal(errorOf(decided), 'not_submitted');
      assert.equal(world.recoverCalls.length, 0);
    });
    // Before setup: no registrar session yet.
    await withRig({ setup: false }, async (rig) => {
      const vehicle = rig.world.add('pine', { regular: 5 }, undefined, 0);
      const res = await recover(rig, rig.handle(vehicle));
      assert.equal(res.statusCode, 503);
      assert.equal(errorOf(res), 'not_ready');
      assert.equal(rig.world.recoverCalls.length, 0);
    });
  });

  it('a recovery application cannot be checked in afterwards', async () => {
    await withRig({}, async (rig) => {
      rig.world.recoverAnswer = { status: 503, error: 'unavailable' };
      const vehicle = rig.world.add('pine', { regular: 5 }, undefined, 0);
      assert.equal((await recover(rig, rig.handle(vehicle))).statusCode, 503);
      const res = await rig.post('/sim/check-in', rig.handle(vehicle));
      assert.equal(res.statusCode, 200);
      assert.equal((res.json() as { checkedIn: boolean }).checkedIn, false);
      await rig.t.sim.runApprovalPass();
      assert.equal(rig.world.count(approveCalls), 0);
    });
  });
});
