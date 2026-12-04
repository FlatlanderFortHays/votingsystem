// Simulate cheating (Phase 5b spec 8.3, 8.4, 10.3) against the stub world (count-world.ts serves
// federal's signed election) and a stub cheat callback: the route checks its body, the election,
// the county, the team, that a callback exists, the per-election cap and the public limits, in
// that order; the job verifies the election is still OPEN or CLOSED (cheat_too_late otherwise),
// hands the insider the right database (the county, or its state for an edit), maps each
// CheatError code to a fixed text and never passes another error's message on, and records the
// cheat in sim-data/cheats/<id>.json and the v6 status (without the client tag).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ErrorBodySchema,
  SimCheatResultSchema,
  SimJobViewV6Schema,
  SimStatusV5Schema,
  SimStatusV6Schema,
} from '@vs/shared';
import {
  CheatError,
  SimStore,
  type CheatCallback,
  type CheatErrorCode,
  type CheatRequest,
} from '../src/index.js';
import {
  publicRequest,
  simRequest,
  startTestSim,
  tempRoot,
  testClock,
  type TestSim,
} from './helpers.js';
import { countWorld, NOW, type CountWorld } from './count-world.js';

const E = 'sim-20261203-090000';
const E2 = 'sim-20261203-091000';
const NAMES = ['Demo General Election', 'Alex Rivers', 'Blair Summit'];

/** A stub insider: records each request; `fail` makes it throw instead. */
function stubCheat(fail?: () => Error): CheatCallback & { requests: CheatRequest[] } {
  const requests: CheatRequest[] = [];
  return {
    requests,
    async run(r) {
      requests.push(r);
      if (fail !== undefined) throw fail();
      return {
        method: r.method,
        tierId: r.tierId,
        countyId: r.countyId,
        requested: r.count,
        affected: r.method === 'toss' ? Math.max(1, r.count - 1) : r.count,
      };
    },
  };
}

async function withCheat(
  cheat: CheatCallback | null,
  setup: (world: CountWorld) => void,
  fn: (t: TestSim, world: CountWorld) => Promise<void>,
  o: { mode?: 'local' | 'public'; now?: () => Date } = {},
): Promise<void> {
  const world = countWorld();
  setup(world);
  const dirs = await tempRoot();
  await world.seed(dirs.dataDir, dirs.trusteesDir, [E, E2]);
  const t = await startTestSim(
    {
      cfg: world.cfg,
      fetch: world.fetch,
      tierBaseUrl: (id) => `http://stub.invalid/${id}`,
      now: o.now ?? (() => NOW),
      mode: o.mode ?? 'local',
      cheat,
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

const post = (t: TestSim, body: unknown, client?: number) =>
  client === undefined
    ? simRequest(t, { method: 'POST', path: '/sim/cheat', body })
    : publicRequest(t, { method: 'POST', path: '/sim/cheat', body, client });

async function cheatJob(t: TestSim, body: Record<string, unknown>) {
  const res = await post(t, body);
  assert.equal(res.statusCode, 202, res.body);
  const started = SimJobViewV6Schema.parse(res.json());
  assert.equal(started.kind, 'cheat');
  await t.sim.idle();
  const job = t.sim.statusV6().job;
  assert.ok(job);
  assert.equal(job.jobId, started.jobId);
  return SimJobViewV6Schema.parse(job);
}

function expectError(res: Awaited<ReturnType<typeof post>>, status: number, error: string): string {
  assert.equal(res.statusCode, status, res.body);
  const body = ErrorBodySchema.parse(res.json());
  assert.equal(body.error, error);
  return body.message ?? '';
}

const STUFF = { electionId: E, method: 'stuff', countyId: 'pine', optionId: 'rivers', count: 5 };

describe('Simulate cheating', () => {
  it('runs each method against the right database and records it (no client tag in the status)', async () => {
    const cheat = stubCheat();
    await withCheat(
      cheat,
      (w) => {
        w.addElection(E, 'OPEN');
        w.addElection(E2, 'CLOSED');
      },
      async (t) => {
        const stuff = await cheatJob(t, STUFF);
        assert.equal(stuff.state, 'succeeded', JSON.stringify(stuff.error));
        assert.equal(stuff.electionId, E);
        assert.deepEqual(SimCheatResultSchema.parse(stuff.result), {
          kind: 'cheat',
          electionId: E,
          method: 'stuff',
          tierId: 'pine',
          countyId: 'pine',
          optionId: 'rivers',
          requested: 5,
          affected: 5,
        });
        const toss = await cheatJob(t, {
          electionId: E,
          method: 'toss',
          countyId: 'cedar',
          count: 3,
        });
        assert.equal(SimCheatResultSchema.parse(toss.result).affected, 2);
        // A state edits its county's stored ballots: the database written is the state's.
        const edit = await cheatJob(t, {
          electionId: E2,
          method: 'edit',
          countyId: 'harbor',
          optionId: 'summit',
          count: 1,
        });
        assert.equal(SimCheatResultSchema.parse(edit.result).tierId, 'borealis');
        assert.deepEqual(cheat.requests, [
          {
            method: 'stuff',
            electionId: E,
            countyId: 'pine',
            tierId: 'pine',
            count: 5,
            optionId: 'rivers',
          },
          {
            method: 'toss',
            electionId: E,
            countyId: 'cedar',
            tierId: 'cedar',
            count: 3,
            optionId: null,
          },
          {
            method: 'edit',
            electionId: E2,
            countyId: 'harbor',
            tierId: 'borealis',
            count: 1,
            optionId: 'summit',
          },
        ]);
        // sim-data keeps the client tag; the status shows everything else, oldest first.
        const file = await new SimStore(t.dirs.dataDir).readCheats(E);
        assert.deepEqual(
          file.map((c) => [
            c.method,
            c.tierId,
            c.countyId,
            c.optionId,
            c.requested,
            c.affected,
            c.clientTag,
          ]),
          [
            ['stuff', 'pine', 'pine', 'rivers', 5, 5, 'local'],
            ['toss', 'cedar', 'cedar', null, 3, 2, 'local'],
          ],
        );
        const v6 = SimStatusV6Schema.parse(t.sim.statusV6());
        assert.deepEqual(v6.cheat, { available: true });
        const view = v6.elections.find((e) => e.electionId === E);
        assert.deepEqual(
          view?.cheats.map((c) => [c.method, c.tierId, c.affected, c.at]),
          [
            ['stuff', 'pine', 5, NOW.toISOString()],
            ['toss', 'cedar', 2, NOW.toISOString()],
          ],
        );
        assert.equal(JSON.stringify(v6).includes('clientTag'), false);
        // v5 shows neither the cheat job nor the cheats.
        const v5 = SimStatusV5Schema.parse(
          (await simRequest(t, { path: '/sim/status/v5' })).json(),
        );
        assert.equal(v5.job, null);
        assert.equal(JSON.stringify(v5).includes('stuff'), false);
        // Logs: ids and counts, never a name or a team label.
        assert.ok(t.logs.some((l) => l.includes('cheat done') && l.includes('"affected":5')));
        for (const l of t.logs) for (const n of NAMES) assert.equal(l.includes(n), false, l);
        assert.equal(
          t.logs.some((l) => l.includes('cheat done') && l.includes('rivers')),
          false,
        );
      },
    );
  });

  it('after the count started: cheat_too_late, the insider never called', async () => {
    const cheat = stubCheat();
    await withCheat(
      cheat,
      (w) => w.addElection(E, 'TALLYING'),
      async (t) => {
        const job = await cheatJob(t, STUFF);
        assert.equal(job.state, 'failed');
        assert.deepEqual(job.error, {
          code: 'cheat_too_late',
          message: 'the count has started; cheating is possible only before it',
        });
        assert.equal(cheat.requests.length, 0);
        assert.deepEqual(await new SimStore(t.dirs.dataDir).readCheats(E), []);
      },
    );
  });

  it('each CheatError code has its own fixed text; another error never passes its message on', async () => {
    const texts: Record<CheatErrorCode, string> = {
      too_late: 'the count has started at that tier',
      no_ballots: 'that database holds no ballots of this county to change',
      busy: 'the database was busy; try again',
      failed: 'the database write failed',
      not_simulator_election: 'the database write failed',
      unknown_tier: 'the database write failed',
      wrong_tier: 'the database write failed',
      no_manifest: 'the database write failed',
      unknown_option: 'the database write failed',
    };
    for (const [code, text] of Object.entries(texts) as [CheatErrorCode, string][]) {
      await withCheat(
        stubCheat(() => new CheatError(code, `custom text for ${code}`)),
        (w) => w.addElection(E, 'OPEN'),
        async (t) => {
          const job = await cheatJob(t, STUFF);
          assert.deepEqual(job.error, { code: 'cheat_failed', message: text }, code);
          assert.equal(JSON.stringify(job).includes('custom text'), false);
          assert.ok(t.logs.some((l) => l.includes('cheat failed') && l.includes(code)));
        },
      );
    }
    const url = 'postgres://vote_owner:hunter2@127.0.0.1:5432/vote_county_pine';
    await withCheat(
      stubCheat(() => new Error(`connect failed for ${url}`)),
      (w) => w.addElection(E, 'OPEN'),
      async (t) => {
        const job = await cheatJob(t, STUFF);
        assert.deepEqual(job.error, { code: 'cheat_failed', message: 'the database write failed' });
        for (const text of [JSON.stringify(job), JSON.stringify(t.sim.statusV6()), ...t.logs]) {
          assert.equal(text.includes('hunter2'), false);
          assert.equal(text.includes('postgres://'), false);
        }
      },
    );
  });
});

describe('POST /sim/cheat route checks', () => {
  it('in order: bad_request, unknown_election, unknown_county, unknown_option, cheat_unavailable', async () => {
    for (const cheat of [stubCheat(), null]) {
      await withCheat(
        cheat,
        (w) => w.addElection(E, 'OPEN'),
        async (t) => {
          for (const bad of [
            { ...STUFF, optionId: null }, // stuff names a team
            { ...STUFF, method: 'toss' }, // toss names none
            { ...STUFF, count: 0 },
            { ...STUFF, count: 51 },
            { ...STUFF, extra: true },
            { ...STUFF, method: 'burn' },
          ]) {
            expectError(await post(t, bad), 400, 'bad_request');
          }
          expectError(
            await post(t, { ...STUFF, electionId: 'sim-20990101-000000' }),
            400,
            'unknown_election',
          );
          expectError(await post(t, { ...STUFF, countyId: 'aurora' }), 400, 'unknown_county');
          expectError(await post(t, { ...STUFF, countyId: 'nowhere' }), 400, 'unknown_county');
          // 'meadow' is on the ballot but not one of this election's teams (the index entry).
          expectError(await post(t, { ...STUFF, optionId: 'meadow' }), 400, 'unknown_option');
          if (cheat === null) {
            const message = expectError(await post(t, STUFF), 503, 'cheat_unavailable');
            assert.match(message, /npm run demo and npm run host/);
            assert.deepEqual(t.sim.statusV6().cheat, { available: false });
          } else {
            const job = await cheatJob(t, STUFF);
            assert.equal(job.state, 'succeeded');
          }
          // Refusals start no job.
          if (cheat === null) assert.equal(t.sim.statusV6().job, null);
        },
      );
    }
  });

  it('at most 10 cheats per election (409 cheat_limit); another election is separate', async () => {
    const cheat = stubCheat();
    await withCheat(
      cheat,
      (w) => {
        w.addElection(E, 'OPEN');
        w.addElection(E2, 'OPEN');
      },
      async (t) => {
        for (let i = 0; i < 10; i++) {
          const job = await cheatJob(t, { ...STUFF, count: 1 });
          assert.equal(job.state, 'succeeded', `${i}: ${JSON.stringify(job.error)}`);
        }
        expectError(await post(t, STUFF), 409, 'cheat_limit');
        assert.equal(cheat.requests.length, 10);
        assert.equal(t.sim.statusV6().elections.find((e) => e.electionId === E)?.cheats.length, 10);
        const other = await cheatJob(t, { ...STUFF, electionId: E2 });
        assert.equal(other.state, 'succeeded');
      },
    );
  });

  it('public limits: 4 per hour per client, 12 per hour in total, counted only when a job starts', async () => {
    const clock = testClock(NOW);
    const cheat = stubCheat();
    await withCheat(
      cheat,
      (w) => {
        w.addElection(E, 'OPEN');
        w.addElection(E2, 'OPEN');
      },
      async (t) => {
        const start = async (client: number, electionId = E): Promise<void> => {
          const res = await post(t, { ...STUFF, electionId, count: 1 }, client);
          assert.equal(res.statusCode, 202, `client ${client}: ${res.body}`);
          await t.sim.idle();
        };
        // Refused bodies cost nothing.
        for (let i = 0; i < 5; i++) expectError(await post(t, { x: 1 }, 1), 400, 'bad_request');
        for (let i = 0; i < 4; i++) await start(1);
        const denied = await post(t, STUFF, 1);
        assert.match(
          expectError(denied, 429, 'rate_limited'),
          /simulated cheats from your address/,
        );
        assert.equal(denied.headers['retry-after'], '3600');
        for (let i = 0; i < 4; i++) await start(2);
        for (let i = 0; i < 4; i++) await start(3, E2);
        assert.match(
          expectError(await post(t, { ...STUFF, electionId: E2 }, 4), 429, 'rate_limited'),
          /simulated cheats on this shared demo/,
        );
        // The client tag in the file is the visitor's 8-hex tag, never the address.
        const file = await new SimStore(t.dirs.dataDir).readCheats(E);
        assert.ok(file.every((c) => /^[0-9a-f]{8}$/.test(c.clientTag)));
        assert.equal(JSON.stringify(file).includes('2001:db8'), false);
        clock.advance(3600 * 1000);
        await start(4, E2);
        assert.equal(cheat.requests.length, 13);
      },
      { mode: 'public', now: clock.now },
    );
  });
});
