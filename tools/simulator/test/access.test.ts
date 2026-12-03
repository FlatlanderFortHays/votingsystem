// POST /sim/become-registrar and /sim/become-admin (hosting spec 4.4, 4.5) with a stub grant
// callback: a 201 schema-valid grant whose code appears only in that answer (not in the status, a
// log line or sim-data/grants.json); unknown county 400; no callback 503; the total cap (409
// grant_limit) exact under concurrency and persisted across a restart; an unreadable grants.json
// fails closed; a failing or invalid callback answers 500 without its text and costs nothing; the
// per-client and global limits in public mode, counted only for grants actually made.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { LightMyRequestResponse } from 'fastify';
import {
  ErrorBodySchema,
  SIM_GRANTS_TOTAL,
  SimAccessGrantSchema,
  SimStatusSchema,
  type SimMode,
} from '@vs/shared';
import {
  SIM_GRANTS_FILE_FORMAT,
  SimGrantsFileSchema,
  SimStore,
  type AccessGrant,
  type AccessGrants,
} from '../src/index.js';
import {
  publicRequest,
  simRequest,
  startTestSim,
  tempRoot,
  testClock,
  type TempRoot,
  type TestSim,
} from './helpers.js';

const NOW = new Date('2026-12-02T10:00:00.000Z');
const CODE_CHARS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A distinct well-formed code per grant. */
function codeFor(n: number): string {
  let out = '';
  for (let i = 0; i < 12; i++) out += CODE_CHARS[(n * 7 + i * 13 + (n >> i)) % 32];
  return `${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8)}`;
}

interface StubAccess extends AccessGrants {
  issued: AccessGrant[];
  calls: string[];
  maxInFlight: number;
  fail: 'no' | 'throw' | 'bad_code' | 'bad_id';
}

function stubAccess(delayMs = 0): StubAccess {
  let inFlight = 0;
  const stub: StubAccess = {
    issued: [],
    calls: [],
    maxInFlight: 0,
    fail: 'no',
    admin: () => make('admin'),
    registrar: (countyId) => make(`registrar ${countyId}`),
  };
  async function make(what: string): Promise<AccessGrant> {
    stub.calls.push(what);
    inFlight += 1;
    stub.maxInFlight = Math.max(stub.maxInFlight, inFlight);
    try {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (stub.fail === 'throw') {
        throw new Error('connect ECONNREFUSED postgres://vs_app:hunter2@127.0.0.1:8690/pine');
      }
      const grant: AccessGrant = {
        principalId: stub.fail === 'bad_id' ? 'not-a-uuid' : randomUUID(),
        code: stub.fail === 'bad_code' ? 'abcd' : codeFor(stub.issued.length + 1),
        expiresAt: new Date(NOW.getTime() + 900_000),
      };
      if (stub.fail === 'no') stub.issued.push(grant);
      return grant;
    } finally {
      inFlight -= 1;
    }
  }
  return stub;
}

async function withSim(
  mode: SimMode,
  access: AccessGrants | null,
  fn: (t: TestSim, clock: ReturnType<typeof testClock>) => Promise<void>,
  dirs?: TempRoot,
): Promise<void> {
  const clock = testClock(NOW);
  const t = await startTestSim({ mode, access, now: clock.now }, dirs);
  try {
    await fn(t, clock);
  } finally {
    await t.close();
  }
}

function become(
  t: TestSim,
  mode: SimMode,
  role: 'registrar' | 'admin',
  options: { countyId?: string; client?: number } = {},
): Promise<LightMyRequestResponse> {
  const path = role === 'admin' ? '/sim/become-admin' : '/sim/become-registrar';
  const body = role === 'admin' ? {} : { countyId: options.countyId ?? 'pine' };
  return mode === 'public'
    ? publicRequest(t, { method: 'POST', path, body, client: options.client ?? 1 })
    : simRequest(t, { method: 'POST', path, body });
}

const errorOf = (res: LightMyRequestResponse): string => ErrorBodySchema.parse(res.json()).error;

async function grantsFile(t: TestSim): Promise<unknown> {
  return JSON.parse(await readFile(join(t.dirs.dataDir, 'grants.json'), 'utf8')) as unknown;
}

describe('become-registrar and become-admin', () => {
  it('a grant is 201 and schema-valid; its code is only in that answer', async () => {
    const access = stubAccess();
    await withSim('local', access, async (t) => {
      const reg = await become(t, 'local', 'registrar', { countyId: 'cedar' });
      assert.equal(reg.statusCode, 201, reg.body);
      assert.equal(reg.headers['cache-control'], 'no-store');
      const grant = SimAccessGrantSchema.parse(reg.json());
      assert.deepEqual(grant, {
        format: 'vs-sim-grant/v1',
        role: 'registrar',
        tierId: 'cedar',
        principalId: access.issued[0]?.principalId,
        code: access.issued[0]?.code,
        expiresAt: new Date(NOW.getTime() + 900_000).toISOString(),
      });
      const adm = await become(t, 'local', 'admin');
      assert.equal(adm.statusCode, 201, adm.body);
      const admin = SimAccessGrantSchema.parse(adm.json());
      assert.equal(admin.role, 'admin');
      assert.equal(admin.tierId, 'federal');
      assert.deepEqual(access.calls, ['registrar cedar', 'admin']);

      // The status: counts only.
      const statusRes = await simRequest(t, { path: '/sim/status/v4' });
      const status = SimStatusSchema.parse(statusRes.json());
      assert.deepEqual(status.access, {
        available: true,
        registrarGrants: 1,
        adminGrants: 1,
        remaining: SIM_GRANTS_TOTAL - 2,
      });
      // The file: counts only.
      const file = SimGrantsFileSchema.parse(await grantsFile(t));
      assert.deepEqual(file, { format: SIM_GRANTS_FILE_FORMAT, registrar: { cedar: 1 }, admin: 1 });
      const fileText = JSON.stringify(file);
      // The log: one attributable line per grant, with the principal id and no code.
      const granted = t.logs.filter((l) => l.includes('access granted'));
      assert.equal(granted.length, 2);
      assert.ok(granted[0]?.includes(grant.principalId));
      assert.ok(granted[0]?.includes('"client":"local"'));
      assert.ok(granted[1]?.includes(admin.principalId));
      for (const code of [grant.code, admin.code]) {
        assert.equal(statusRes.body.includes(code), false);
        assert.equal(fileText.includes(code), false);
        assert.equal(t.logs.join('\n').includes(code), false);
      }
      assert.equal(fileText.includes(grant.principalId), false);
    });
  });

  it('unknown county 400 (before anything else); no callback 503', async () => {
    const access = stubAccess();
    await withSim('local', access, async (t) => {
      for (const countyId of ['nowhere', 'aurora', 'federal']) {
        const res = await become(t, 'local', 'registrar', { countyId });
        assert.equal(res.statusCode, 400, countyId);
        assert.equal(errorOf(res), 'unknown_county');
      }
      assert.deepEqual(access.calls, []);
    });
    await withSim('public', null, async (t) => {
      for (const role of ['registrar', 'admin'] as const) {
        const res = await become(t, 'public', role);
        assert.equal(res.statusCode, 503, role);
        assert.equal(errorOf(res), 'grants_unavailable');
      }
      const status = SimStatusSchema.parse(
        (await publicRequest(t, { path: '/sim/status/v4' })).json(),
      );
      assert.equal(status.access.available, false);
    });
  });

  it('a failing or invalid callback is 500 without its text, and is not counted', async () => {
    const access = stubAccess();
    await withSim('public', access, async (t) => {
      for (const fail of ['throw', 'bad_code', 'bad_id'] as const) {
        access.fail = fail;
        const res = await become(t, 'public', 'registrar');
        assert.equal(res.statusCode, 500, fail);
        assert.deepEqual(res.json(), {
          error: 'internal',
          message: 'could not create the account',
        });
      }
      const text = t.logs.join('\n');
      assert.equal(text.includes('hunter2'), false);
      assert.equal(text.includes('postgres'), false);
      assert.equal(t.logs.filter((l) => l.includes('grant failed')).length, 3);
      // Nothing was counted: the status and the per-client budget are untouched.
      const status = SimStatusSchema.parse(
        (await publicRequest(t, { path: '/sim/status/v4' })).json(),
      );
      assert.equal(status.access.remaining, SIM_GRANTS_TOTAL);
      access.fail = 'no';
      for (let i = 0; i < 5; i++) {
        assert.equal((await become(t, 'public', 'registrar')).statusCode, 201, `grant ${i}`);
      }
    });
  });

  it('the total cap is exact under concurrency (grants run one at a time) and survives a restart', async () => {
    const dirs = await tempRoot();
    try {
      // 495 granted before.
      const store = new SimStore(dirs.dataDir);
      await store.ensureDirs();
      await store.writeGrants({
        format: SIM_GRANTS_FILE_FORMAT,
        registrar: { pine: 400, cedar: 45 },
        admin: 50,
      });
      const access = stubAccess(5);
      await withSim(
        'local',
        access,
        async (t) => {
          const answers = await Promise.all(
            Array.from({ length: 10 }, (_, i) =>
              become(t, 'local', i % 2 === 0 ? 'admin' : 'registrar'),
            ),
          );
          const codes = answers.map((a) => a.statusCode).sort();
          assert.deepEqual(codes, [201, 201, 201, 201, 201, 409, 409, 409, 409, 409]);
          for (const a of answers.filter((x) => x.statusCode === 409)) {
            assert.equal(errorOf(a), 'grant_limit');
          }
          assert.equal(access.maxInFlight, 1);
          assert.equal(access.issued.length, 5);
          const status = SimStatusSchema.parse(
            (await simRequest(t, { path: '/sim/status/v4' })).json(),
          );
          assert.equal(status.access.remaining, 0);
          assert.equal(status.access.registrarGrants + status.access.adminGrants, SIM_GRANTS_TOTAL);
        },
        dirs,
      );
      // A restart on the same sim-data keeps the cap.
      const again = stubAccess();
      await withSim(
        'local',
        again,
        async (t) => {
          const res = await become(t, 'local', 'admin');
          assert.equal(res.statusCode, 409);
          assert.equal(errorOf(res), 'grant_limit');
          assert.deepEqual(again.calls, []);
          const status = SimStatusSchema.parse(
            (await simRequest(t, { path: '/sim/status/v4' })).json(),
          );
          assert.equal(status.access.remaining, 0);
        },
        dirs,
      );
    } finally {
      await dirs.remove();
    }
  });

  it('an unreadable grants.json fails closed until a reset', async () => {
    const dirs = await tempRoot();
    try {
      await mkdir(dirs.dataDir, { recursive: true });
      await writeFile(
        join(dirs.dataDir, 'grants.json'),
        '{"format":"vs-sim-grants/v1","admin":-1}',
      );
      const access = stubAccess();
      await withSim(
        'local',
        access,
        async (t) => {
          const res = await become(t, 'local', 'registrar');
          assert.equal(res.statusCode, 409);
          assert.equal(errorOf(res), 'grant_limit');
          assert.deepEqual(access.calls, []);
          assert.ok(
            t.logs.some(
              (l) => l.includes('sim-data could not be read') && l.includes('sim_data_invalid'),
            ),
          );
          const status = SimStatusSchema.parse(
            (await simRequest(t, { path: '/sim/status/v4' })).json(),
          );
          assert.equal(status.access.remaining, 0);
        },
        dirs,
      );
    } finally {
      await dirs.remove();
    }
  });

  it('public mode: 5 grants per hour per client and 60 in total, with retry-after', async () => {
    const access = stubAccess();
    await withSim('public', access, async (t, clock) => {
      for (let i = 0; i < 5; i++) {
        const res = await become(t, 'public', i % 2 === 0 ? 'registrar' : 'admin', { client: 1 });
        assert.equal(res.statusCode, 201, `grant ${i}`);
        assert.equal(
          res.headers['access-control-allow-origin'],
          'https://votingsystem-61a.pages.dev',
        );
      }
      clock.advance(60_000);
      const denied = await become(t, 'public', 'admin', { client: 1 });
      assert.equal(denied.statusCode, 429);
      assert.equal(errorOf(denied), 'rate_limited');
      assert.equal(denied.headers['retry-after'], String(3600 - 60));
      assert.equal(denied.headers['access-control-expose-headers'], 'retry-after');
      // Refused before the body: even a bad county is 429 now.
      const bad = await become(t, 'public', 'registrar', { client: 1, countyId: 'nowhere' });
      assert.equal(bad.statusCode, 429);
      assert.equal(access.calls.length, 5);

      // The log names the client by a stable 8-hex tag, never its address.
      const tags = t.logs
        .filter((l) => l.includes('access granted'))
        .map((l) => /"client":"([0-9a-f]{8})"/.exec(l)?.[1]);
      assert.equal(tags.length, 5);
      assert.equal(new Set(tags).size, 1);
      assert.equal(t.logs.join('\n').includes('2001:db8'), false);

      // Global: 11 more clients take the total to 60; the 61st is refused for everyone.
      for (let c = 2; c <= 12; c++) {
        for (let i = 0; i < 5; i++) {
          const res = await become(t, 'public', 'registrar', { client: c, countyId: 'harbor' });
          assert.equal(res.statusCode, 201, `client ${c} grant ${i}`);
        }
      }
      const global = await become(t, 'public', 'admin', { client: 13 });
      assert.equal(global.statusCode, 429);
      assert.match(ErrorBodySchema.parse(global.json()).message ?? '', /shared demo/);
      assert.equal(access.issued.length, 60);

      // An hour later both limits allow again.
      clock.advance(3600 * 1000);
      assert.equal((await become(t, 'public', 'admin', { client: 1 })).statusCode, 201);
      const status = SimStatusSchema.parse(
        (await publicRequest(t, { path: '/sim/status/v4' })).json(),
      );
      assert.deepEqual(status.access, {
        available: true,
        registrarGrants: 58,
        adminGrants: 3,
        remaining: SIM_GRANTS_TOTAL - 61,
      });
    });
  });
});
