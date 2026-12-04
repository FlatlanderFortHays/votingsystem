// GET /counts (DESIGN 11.4, 14; Phase 4a spec 4.3): the shape, the scope order, the null rules,
// ?election= ballot numbers from the ballots table, the 400 on unknown query parameters and the
// rate limit. Runs on the county test database with the common migrations only; the registered
// count comes from a fake RegisteredVotersQuery (the real ones are tested at county and state).
// Phase 5a: the registered count is for one year: the election's (its stored manifest's year) with
// ?election=, else the tier's current year.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { getTier, TierCountsSchema, type TierCounts } from '@vs/shared';
import { testDb, underHarness } from '@vs/test-harness/env';
import {
  COUNTS_RATE_LIMIT,
  createCountsExtension,
  type RegisteredVotersQuery,
} from '../src/counts.js';
import {
  buildDemoYearRecord,
  demoYearRecordHash,
  electionRecordHash,
  signDemoYearRecord,
} from '@vs/crypto/election';
import {
  buildTierApp,
  createBoardStore,
  createTierContext,
  parseServerEnv,
  withTransaction,
  type Pool,
  type TierIdentity,
} from '../src/index.js';
import {
  applyElectionRecord,
  DEMO_YEAR_LOCK_KEY,
  ELECTION_LOCK_KEY,
  storeDemoYearRecord,
  storeElectionManifest,
} from '../src/lifecycle/index.js';
import { insertTestBallot, resetTestDatabase } from './helpers/db.js';
import { aliasN, randomIdentity, repoConfig, tcN } from './helpers/fixtures.js';
import { FederalSim, identityOf, testIdentities } from './lifecycle/helpers.js';

const cfg = repoConfig();

describe('GET /counts', { skip: underHarness() ? false : 'run through npm test' }, () => {
  let pool: Pool;
  const apps: FastifyInstance[] = [];
  const queried: (readonly string[])[] = [];
  // A fake registry: pine 7, cedar 2, harbor 4 (aurora scope = pine, cedar).
  const fakeRegistered: RegisteredVotersQuery = async (q, countyIds) => {
    await q.query('SELECT 1'); // runs inside the route's snapshot transaction
    queried.push([...countyIds]);
    const all = new Map([
      ['pine', 7],
      ['cedar', 2],
      ['harbor', 4],
    ]);
    return new Map([...all].filter(([id]) => countyIds.includes(id)));
  };

  const appFor = async (
    tierId: string,
    registered: RegisteredVotersQuery | null,
    multiplier = '100',
    identity?: TierIdentity,
  ): Promise<FastifyInstance> => {
    const tier = getTier(cfg, tierId);
    const id = identity ?? randomIdentity(tierId, tier.kind);
    const board = createBoardStore(id);
    const env = parseServerEnv({
      TIER_ID: tierId,
      DATABASE_URL: testDb('county').app,
      RATE_LIMIT_MULTIPLIER: multiplier,
    });
    const ctx = createTierContext({ tier, jurisdictions: cfg, identity: id, pool, board, env });
    const app = buildTierApp({
      tier,
      jurisdictions: cfg,
      identity: id,
      pool,
      board,
      reconciler: null,
      logger: false,
      extensions: [createCountsExtension(ctx, { registeredVoters: registered })],
    });
    await app.ready();
    apps.push(app);
    return app;
  };

  const counts = async (app: FastifyInstance, url = '/counts'): Promise<TierCounts> => {
    const res = await app.inject({ method: 'GET', url });
    assert.equal(res.statusCode, 200, res.body);
    return TierCountsSchema.parse(res.json());
  };

  const pineIdentity = randomIdentity('pine', 'county');
  before(async () => {
    pool = await resetTestDatabase('county');
    // Ballots of two elections: e1 pine alias 1 (seq 1, 2), alias 2; e1 cedar alias 3; e2 pine
    // alias 4. One board (pine's) holds them all; the counts only read the ballots table.
    const board = createBoardStore(pineIdentity);
    const ballots = [
      { electionId: 'e1', countyId: 'pine', alias: aliasN(1), seq: 1, tc: tcN(1) },
      { electionId: 'e1', countyId: 'pine', alias: aliasN(1), seq: 2, tc: tcN(2) },
      { electionId: 'e1', countyId: 'pine', alias: aliasN(2), seq: 1, tc: tcN(3) },
      { electionId: 'e1', countyId: 'cedar', alias: aliasN(3), seq: 1, tc: tcN(4) },
      { electionId: 'e2', countyId: 'pine', alias: aliasN(4), seq: 1, tc: tcN(5) },
    ];
    for (const b of ballots) await insertTestBallot(pool, board, b);
  });
  after(async () => {
    for (const app of apps) await app.close();
    await pool?.end();
  });

  it('a state answers its scope in config order with its registry counts', async () => {
    const app = await appFor('aurora', fakeRegistered);
    const before = Date.now();
    const c = await counts(app);
    assert.equal(c.format, 'vs-counts/v1');
    assert.equal(c.tier, 'aurora');
    assert.equal(c.kind, 'state');
    assert.equal(c.electionId, null);
    assert.ok(Math.abs(Date.parse(c.asOf) - before) < 60_000);
    assert.deepEqual(c.counties, [
      { countyId: 'pine', registeredVoters: 7, ballotCount: null, submissionCount: null },
      { countyId: 'cedar', registeredVoters: 2, ballotCount: null, submissionCount: null },
    ]);
    assert.deepEqual(queried.at(-1), ['pine', 'cedar']);
  });

  it('?election= adds the ballot numbers; counties without ballots count 0', async () => {
    const app = await appFor('aurora', fakeRegistered);
    const c = await counts(app, '/counts?election=e1');
    assert.equal(c.electionId, 'e1');
    assert.deepEqual(c.counties, [
      // pine: 2 aliases with a ballot, 3 stored submissions (alias 1 re-voted)
      { countyId: 'pine', registeredVoters: 7, ballotCount: 2, submissionCount: 3 },
      { countyId: 'cedar', registeredVoters: 2, ballotCount: 1, submissionCount: 1 },
    ]);
    const none = await counts(app, '/counts?election=nothing-here');
    assert.deepEqual(
      none.counties.map((x) => [x.ballotCount, x.submissionCount]),
      [
        [0, 0],
        [0, 0],
      ],
    );
  });

  it('a county answers only itself; missing registry ids count 0', async () => {
    const app = await appFor('pine', async () => new Map(), '100', pineIdentity);
    const c = await counts(app, '/counts?election=e2');
    assert.equal(c.kind, 'county');
    assert.deepEqual(c.counties, [
      { countyId: 'pine', registeredVoters: 0, ballotCount: 1, submissionCount: 1 },
    ]);
  });

  it('federal reports every county with registeredVoters null', async () => {
    const app = await appFor('federal', null);
    const c = await counts(app);
    assert.equal(c.kind, 'federal');
    assert.deepEqual(
      c.counties.map((x) => x.countyId),
      ['pine', 'cedar', 'harbor'],
    );
    assert.ok(c.counties.every((x) => x.registeredVoters === null && x.ballotCount === null));
    const e1 = await counts(app, '/counts?election=e1');
    assert.deepEqual(
      e1.counties.map((x) => [x.countyId, x.registeredVoters, x.ballotCount, x.submissionCount]),
      [
        ['pine', null, 2, 3],
        ['cedar', null, 1, 1],
        ['harbor', null, 0, 0],
      ],
    );
  });

  it('refuses unknown or malformed query parameters with 400 bad_request', async () => {
    const app = await appFor('aurora', fakeRegistered);
    for (const url of [
      '/counts?county=pine',
      '/counts?election=Bad_Id',
      '/counts?election=e1&election=e2',
      '/counts?election=',
    ]) {
      const res = await app.inject({ method: 'GET', url });
      assert.equal(res.statusCode, 400, url);
      assert.equal(res.json<{ error: string }>().error, 'bad_request', url);
    }
  });

  it('rate limits per client (120 per minute x multiplier) with 429 and retry-after', async () => {
    const app = await appFor('federal', null, '1');
    const hit = (remoteAddress: string) =>
      app.inject({ method: 'GET', url: '/counts', remoteAddress });
    for (let i = 0; i < COUNTS_RATE_LIMIT.max; i++) {
      assert.equal((await hit('2001:db8:1::7')).statusCode, 200);
    }
    const limited = await hit('2001:db8:1::7');
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.json<{ error: string }>().error, 'rate_limited');
    assert.ok(Number(limited.headers['retry-after']) >= 1);
    // Another client (another /64) is not affected.
    assert.equal((await hit('2001:db8:2::6')).statusCode, 200);
  });

  it('answers without auth and never includes anything but counts', async () => {
    const app = await appFor('aurora', fakeRegistered);
    const res = await app.inject({ method: 'GET', url: '/counts?election=e1' });
    assert.equal(res.statusCode, 200);
    const keys = Object.keys(res.json<Record<string, unknown>>()).sort();
    assert.deepEqual(keys, ['asOf', 'counties', 'electionId', 'format', 'kind', 'tier']);
  });
});

describe(
  'GET /counts: registered voters per year (Phase 5a)',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    const { cfg: keyed, identities } = testIdentities();
    const federal = identityOf(identities, 'federal');
    const pine = identityOf(identities, 'pine');
    let pool: Pool;
    let app: FastifyInstance;
    const years: number[] = [];
    const clock = { ms: Date.parse('2026-12-01T12:00:00.000Z') };
    const byYear: RegisteredVotersQuery = async (_q, countyIds, year) => {
      years.push(year);
      return new Map(countyIds.map((id) => [id, year - 2000]));
    };

    /** Record 1 and a manifest for `electionId` at pine (version 2 with `year`, else 1). */
    const holdManifest = async (electionId: string, year: number | null): Promise<void> => {
      const sim = new FederalSim(keyed, federal, electionId);
      if (year !== null) sim.v2 = { year };
      sim.step();
      sim.finalize();
      await withTransaction(pool, async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1)', [ELECTION_LOCK_KEY]);
        const signed = sim.records[0]!;
        await applyElectionRecord(client, board, {
          signed,
          recordHash: electionRecordHash(signed.record),
          appliedAt: new Date(clock.ms),
        });
        await storeElectionManifest(client, board, {
          signed: sim.manifest!,
          manifestHash: sim.manifestHash!,
          storedAt: new Date(clock.ms),
        });
      });
    };
    const board = createBoardStore(pine);

    before(async () => {
      pool = await resetTestDatabase('county');
      const tier = getTier(keyed, 'pine');
      const env = parseServerEnv({
        TIER_ID: 'pine',
        DATABASE_URL: testDb('county').app,
        RATE_LIMIT_MULTIPLIER: '100',
        DEMO_YEAR_ENABLED: 'true',
      });
      const ctx = createTierContext({
        tier,
        jurisdictions: keyed,
        identity: pine,
        pool,
        board,
        env,
        now: () => new Date(clock.ms),
      });
      app = buildTierApp({
        tier,
        jurisdictions: keyed,
        identity: pine,
        pool,
        board,
        reconciler: null,
        logger: false,
        extensions: [createCountsExtension(ctx, { registeredVoters: byYear })],
      });
      await app.ready();
      await holdManifest('v1-election', null);
      await holdManifest('v2-2027', 2027);
    });
    after(async () => {
      await app?.close();
      await pool?.end();
    });

    const registered = async (url: string): Promise<number | null> => {
      const res = await app.inject({ method: 'GET', url });
      assert.equal(res.statusCode, 200, res.body);
      return TierCountsSchema.parse(res.json()).counties[0]?.registeredVoters ?? null;
    };

    it('without an election, or one with no manifest here: the current year', async () => {
      assert.equal(await registered('/counts'), 26);
      assert.equal(await registered('/counts?election=unknown-here'), 26);
      assert.deepEqual(years.splice(0), [2026, 2026]);
    });

    it("with an election: its manifest's year (version 1 is 2026's)", async () => {
      assert.equal(await registered('/counts?election=v2-2027'), 27);
      assert.equal(await registered('/counts?election=v1-election'), 26);
      assert.deepEqual(years.splice(0), [2027, 2026]);
    });

    it("federal's year record raises the current year; an election keeps its own year", async () => {
      await withTransaction(pool, async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1)', [DEMO_YEAR_LOCK_KEY]);
        const record = buildDemoYearRecord({ year: 2028, at: new Date(clock.ms).toISOString() });
        await storeDemoYearRecord(client, board, {
          signed: signDemoYearRecord(record, federal),
          recordHash: demoYearRecordHash(record),
          appliedAt: new Date(clock.ms),
        });
      });
      assert.equal(await registered('/counts'), 28);
      assert.equal(await registered('/counts?election=v2-2027'), 27);
      assert.deepEqual(years.splice(0), [2028, 2027]);
    });
  },
);
