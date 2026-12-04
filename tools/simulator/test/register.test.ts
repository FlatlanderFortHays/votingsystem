// Simulate registration per year (Phase 5a spec 7.4) against stub counties that keep per-year
// applications and one account per person (matched by licence number within the county, as the
// county's renewal does): the run registers every targeted voter for federal's verified current
// year; a voter with a login passkey and no registration for that year RENEWS (applies for the
// year, is approved, the county links the old account: no code, no new passkey); new voters go
// through the whole flow; a 503 year_not_current is retried until the county has the year; a 409
// registration_year_passed fails the job with year_changed. The v5 status counts registered voters
// for the current year. No identity value, token or code reaches the log. The real-tier run is the
// integrator's year.e2e.test.ts.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { buildDemoYearRecord, signDemoYearRecord, signerFromSecretKey } from '@vs/crypto/election';
import { bytesToB64u, ed25519Keygen } from '@vs/crypto/ledger';
import {
  calendarYear,
  DEMO_YEAR_STATUS_FORMAT,
  parseJurisdictionsConfig,
  SimJobViewSchema,
  SimRegisterResultSchema,
  SimRegisterResultV5Schema,
  type IdentityInput,
  type JurisdictionsConfig,
  type SignedDemoYearRecord,
} from '@vs/shared';
import { SimStore } from '../src/index.js';
import { fixtureConfig, simRequest, startTestSim, tempRoot, type TestSim } from './helpers.js';

const NOW = new Date('2026-12-02T10:00:00.000Z');
const b64 = (n: number): string => Buffer.alloc(32, n % 256).toString('base64url');
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const codeFor = (n: number): string => {
  let tail = '';
  for (let i = 0, v = n; i < 4; i++, v = Math.floor(v / 32)) tail = CROCKFORD[v % 32] + tail;
  return `K7M2-QX9P-${tail}`;
};

interface App {
  id: string;
  countyId: string;
  year: number;
  token: string;
  licence: string;
  identity: IdentityInput;
  status: 'submitted' | 'registered' | 'rejected';
  reason: string | null;
  principal: string | null;
  submittedAt: string;
}

/** Stub counties with per-year applications and accounts, and a stub federal for the year. */
function countyWorld() {
  const keys = ed25519Keygen();
  const signer = signerFromSecretKey(keys.secretKey);
  const base = structuredClone(fixtureConfig());
  base.federal.publicKey = bytesToB64u(keys.publicKey);
  const cfg: JurisdictionsConfig = parseJurisdictionsConfig(base);
  const apps = new Map<string, App>();
  const passkeys = new Map<string, number>(); // principal -> active passkeys
  const codes: string[] = [];
  const codeOwner = new Map<string, string>(); // code -> principal
  const calls: string[] = [];
  const years: SignedDemoYearRecord[] = [];
  const at = (): string => NOW.toISOString();
  const state = {
    /** The county's current year lags federal's until this many applies were refused. */
    notCurrentFor: 0,
    /** Every apply answers 409 registration_year_passed. */
    yearPassed: false,
  };
  const currentYear = (): number => Math.max(calendarYear(NOW), years.at(-1)?.record.year ?? 0);

  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const err = (status: number, error: string): Response => json(status, { error });
  const view = (a: App) => ({
    applicationId: a.id,
    countyId: a.countyId,
    status: a.status,
    reason: a.reason,
    identity: a.identity,
    statewideId: null,
    submittedAt: a.submittedAt,
    updatedAt: at(),
    decidedAt: a.status === 'submitted' ? null : at(),
    enrollment: {
      principalCreated: a.principal !== null,
      activePasskeys: a.principal === null ? 0 : (passkeys.get(a.principal) ?? 0),
      activeCodeExpiresAt: null,
    },
  });

  const fetchStub: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const [, tierId = '', ...rest] = url.pathname.split('/');
    const path = `/${rest.join('/')}`;
    const method = init?.method ?? 'GET';
    const body =
      init?.body !== undefined ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push(`${tierId} ${method} ${path}`);
    const role = tierId === cfg.federal.id ? 'admin' : 'registrar';

    if (method === 'GET' && path === '/demo-year') {
      return json(200, {
        format: DEMO_YEAR_STATUS_FORMAT,
        tier: tierId,
        enabled: true,
        calendarYear: calendarYear(NOW),
        currentYear: currentYear(),
        records: years,
      });
    }
    // ---- passkeys: the simulator's registrars (bootstrap) and the voters (enrollment codes) ----
    if (path === '/passkeys/register/options') {
      const code = body.enrollmentCode as string;
      const voter = codeOwner.has(code);
      return json(200, {
        challengeId: randomUUID(),
        role: voter ? 'voter' : role,
        via: voter ? 'enrollment_code' : 'bootstrap_code',
        options: {
          challenge: b64(1),
          rp: { name: 'VotingSystem', id: 'localhost' },
          user: { id: 'dXNlcg', name: 'someone', displayName: 'someone' },
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        },
      });
    }
    if (path === '/passkeys/register/verify') {
      const response = body.response as { id: string };
      return json(200, { credentialId: response.id, role, via: 'bootstrap_code', boardSeq: 1 });
    }
    if (path === '/login/options') {
      return json(200, {
        challengeId: randomUUID(),
        options: { challenge: b64(2), rpId: 'localhost' },
      });
    }
    if (path === '/login/verify') {
      return json(200, {
        token: b64(3),
        session: {
          role,
          countyId: tierId,
          label: `${tierId}-${role}`,
          createdAt: at(),
          expiresAt: at(),
          idleExpiresAt: at(),
        },
      });
    }

    // ---- the county ----
    if (method === 'POST' && path === '/applications') {
      if (state.yearPassed) return err(409, 'registration_year_passed');
      if (state.notCurrentFor > 0) {
        state.notCurrentFor -= 1;
        return err(503, 'year_not_current');
      }
      const identity = body.identity as IdentityInput;
      const year = (body.registrationYear as number | undefined) ?? currentYear();
      const a: App = {
        id: randomUUID(),
        countyId: tierId,
        year,
        token: b64(apps.size + 10),
        licence: identity.licenceNumber,
        identity,
        status: 'submitted',
        reason: null,
        principal: null,
        submittedAt: at(),
      };
      apps.set(a.id, a);
      return json(201, {
        applicationId: a.id,
        countyId: tierId,
        status: 'submitted',
        statusToken: a.token,
        submittedAt: a.submittedAt,
      });
    }
    const status = /^\/applications\/([^/]+)\/status$/.exec(path);
    if (method === 'GET' && status !== null) {
      const a = apps.get(status[1] ?? '');
      if (a === undefined) return err(404, 'not_found');
      return json(200, {
        applicationId: a.id,
        countyId: a.countyId,
        status: a.status,
        reason: a.reason,
        submittedAt: a.submittedAt,
        updatedAt: at(),
      });
    }
    if (method === 'GET' && path === '/registrar/queue') {
      const mine = [...apps.values()].filter((a) => a.countyId === tierId);
      return json(200, {
        countyId: tierId,
        submitted: mine.filter((a) => a.status === 'submitted').map(view),
        recent: [],
      });
    }
    const action = /^\/registrar\/applications\/([^/]+)\/(approve|enrollment-code)$/.exec(path);
    if (method === 'POST' && action !== null) {
      const a = apps.get(action[1] ?? '');
      if (a === undefined || a.countyId !== tierId) return err(404, 'not_found');
      if (action[2] === 'approve') {
        if (a.status !== 'submitted') return err(409, 'invalid_status');
        // The state's per-year licence dedup.
        const same = [...apps.values()].find(
          (o) =>
            o !== a &&
            o.countyId === tierId &&
            o.licence === a.licence &&
            o.year === a.year &&
            o.status === 'registered',
        );
        if (same !== undefined) {
          a.status = 'rejected';
          a.reason = 'already_registered';
          return json(200, { application: view(a), enrollmentCode: null, stateContacted: true });
        }
        a.status = 'registered';
        // Renewal: the newest earlier account of this licence in this county.
        const older = [...apps.values()]
          .filter(
            (o) =>
              o.countyId === tierId &&
              o.licence === a.licence &&
              o.year < a.year &&
              o.principal !== null,
          )
          .sort((x, y) => y.year - x.year)[0];
        let enrollmentCode = null;
        if (older !== undefined) {
          a.principal = older.principal;
        } else {
          a.principal = randomUUID();
          const code = codeFor(codes.length + 1);
          codes.push(code);
          codeOwner.set(code, a.principal);
          enrollmentCode = { code, expiresAt: at(), purpose: 'initial' };
        }
        return json(200, { application: view(a), enrollmentCode, stateContacted: true });
      }
      if (a.status !== 'registered') return err(409, 'not_registered');
      if (a.principal !== null && (passkeys.get(a.principal) ?? 0) > 0) {
        return err(409, 'already_enrolled');
      }
      a.principal ??= randomUUID();
      const code = codeFor(codes.length + 1);
      codes.push(code);
      codeOwner.set(code, a.principal);
      return json(200, {
        application: view(a),
        enrollmentCode: { code, expiresAt: at(), purpose: 'initial' },
        stateContacted: false,
      });
    }
    return err(404, 'not_found');
  };

  // A voter's passkey enrollment: count it against the code's principal.
  const wrapped: typeof fetch = async (input, init) => {
    const res = await fetchStub(input, init);
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/passkeys/register/options') && init?.body !== undefined) {
      const code = (JSON.parse(String(init.body)) as { enrollmentCode?: string }).enrollmentCode;
      const owner = code === undefined ? undefined : codeOwner.get(code);
      if (owner !== undefined) {
        passkeys.set(owner, (passkeys.get(owner) ?? 0) + 1);
        enrolled.count += 1;
      }
    }
    return res;
  };

  const enrolled = { count: 0 }; // voters' passkey enrollments (with an enrollment code)
  const startYear = (year: number): void => {
    years.push(signDemoYearRecord(buildDemoYearRecord({ year, at: at() }), signer));
  };
  return { cfg, fetch: wrapped, calls, apps, codes, state, startYear, enrolled };
}

type CountyWorld = ReturnType<typeof countyWorld>;

async function withWorld(fn: (t: TestSim, world: CountyWorld) => Promise<void>): Promise<void> {
  const world = countyWorld();
  const dirs = await tempRoot();
  const t = await startTestSim(
    {
      cfg: world.cfg,
      fetch: world.fetch,
      tierBaseUrl: (id) => `http://stub.invalid/${id}`,
      now: () => NOW,
      pollIntervalMs: 5,
      bootstrap: { admin: async () => 'AAAA-BBBB-CCCC', registrar: async () => 'AAAA-BBBB-CCCC' },
    },
    dirs,
  );
  try {
    await fn(t, world);
  } finally {
    await t.close();
    await dirs.remove();
  }
}

async function register(t: TestSim, body: Record<string, unknown> = { perCounty: 2 }) {
  const res = await simRequest(t, { method: 'POST', path: '/sim/register', body });
  assert.equal(res.statusCode, 202, res.body);
  // The deployed site parses this answer as the v4 job view.
  assert.equal(SimJobViewSchema.parse(res.json()).kind, 'register');
  await t.sim.idle();
  return t.sim.statusV5().job;
}

const enrollCount = (world: CountyWorld): number => world.enrolled.count;

describe('Simulate registration per year (stub counties)', () => {
  it('registers new voters for the current year, then renews them in the next with the same passkey', async () => {
    await withWorld(async (t, world) => {
      const first = await register(t);
      assert.equal(first?.state, 'succeeded', JSON.stringify(first?.error));
      const r1 = SimRegisterResultV5Schema.parse(first?.result);
      assert.equal(r1.year, 2026);
      for (const c of r1.counties) {
        assert.deepEqual(
          [c.target, c.enrolled, c.registered, c.renewed, c.waiting, c.failed],
          [2, 2, 2, 0, 0, 0],
          c.countyId,
        );
      }
      assert.equal(enrollCount(world), 6);
      // Every application said which year.
      assert.ok([...world.apps.values()].every((a) => a.year === 2026));
      const store = new SimStore(t.dirs.dataDir);
      const before = (await store.readVoters('pine'))?.voters ?? [];
      const credentials = before.map((v) => v.credential?.credentialId);
      assert.ok(credentials.every((c) => c !== undefined));

      // The demo moves to 2027: v5 counts nobody as registered for 2027 until they renew.
      world.startYear(2027);
      const codesBefore = world.codes.length;
      const second = await register(t);
      assert.equal(second?.state, 'succeeded', JSON.stringify(second?.error));
      const r2 = SimRegisterResultV5Schema.parse(second?.result);
      assert.equal(r2.year, 2027);
      for (const c of r2.counties) {
        assert.deepEqual(
          [c.enrolled, c.registered, c.renewed, c.waiting, c.failed],
          [2, 2, 2, 0, 0],
          c.countyId,
        );
      }
      // No new code, no new passkey: the county linked the same account.
      assert.equal(enrollCount(world), 6);
      assert.equal(world.codes.length, codesBefore);
      const after = (await store.readVoters('pine'))?.voters ?? [];
      assert.deepEqual(
        after.map((v) => v.credential?.credentialId),
        credentials,
      );
      assert.deepEqual(
        after.map((v) => v.registrations.map((r) => [r.year, r.status])),
        after.map(() => [
          [2026, 'registered'],
          [2027, 'registered'],
        ]),
      );
      const v5 = t.sim.statusV5();
      assert.equal(v5.year.current, 2027);
      assert.deepEqual(
        v5.voters.map((v) => [v.countyId, v.simulated, v.enrolled, v.registered]),
        [
          ['pine', 2, 2, 2],
          ['cedar', 2, 2, 2],
          ['harbor', 2, 2, 2],
        ],
      );
      // The frozen v4 view of the job keeps the old result shape.
      const v4 = t.sim.status().job;
      SimRegisterResultSchema.parse(v4?.result);

      // A top-up in 2027: the new voter goes through the whole flow, the others are done.
      const third = await register(t, { perCounty: 3 });
      const r3 = SimRegisterResultV5Schema.parse(third?.result);
      assert.deepEqual(
        r3.counties.map((c) => [c.enrolled, c.registered, c.renewed]),
        [
          [3, 3, 0],
          [3, 3, 0],
          [3, 3, 0],
        ],
      );
      assert.equal(enrollCount(world), 9);
      // No identity value, token or code in the log.
      const text = t.logs.join('\n');
      for (const a of world.apps.values()) {
        for (const v of [a.token, a.licence, a.id, a.identity.dateOfBirth]) {
          assert.equal(text.includes(v), false);
        }
      }
      for (const code of world.codes) assert.equal(text.includes(code), false);
    });
  });

  it('a county that has not reached the year (503 year_not_current) is asked again', async () => {
    await withWorld(async (t, world) => {
      world.state.notCurrentFor = 8; // more than one call's own retries
      const job = await register(t, { perCounty: 1 });
      assert.equal(job?.state, 'succeeded', JSON.stringify(job?.error));
      const result = SimRegisterResultV5Schema.parse(job?.result);
      assert.ok(result.counties.every((c) => c.registered === 1 && c.failed === 0));
      assert.equal(world.state.notCurrentFor, 0);
      assert.equal(world.apps.size, 3); // nothing created twice
    });
  });

  it('the demo moving on during the run (409 registration_year_passed) fails with year_changed', async () => {
    await withWorld(async (t, world) => {
      world.state.yearPassed = true;
      const job = await register(t, { perCounty: 1 });
      assert.equal(job?.state, 'failed');
      assert.equal(job?.error?.code, 'year_changed');
      assert.match(job?.error?.message ?? '', /another year/);
      assert.equal(world.apps.size, 0);
    });
  });
});
