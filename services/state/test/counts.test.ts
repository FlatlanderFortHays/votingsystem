// The state's registered-voter count per county for GET /counts (Phase 4a spec 4.3): only
// 'registered' registry rows count, per county of its scope, on the real state tables; and the
// route answers them in config order. Phase 5a: the count is per registration year (the election's
// year from its stored manifest, else the tier's current year).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import {
  buildTierApp,
  createBoardStore,
  createPool,
  createTierContext,
  parseServerEnv,
  type Pool,
} from '@vs/server-core';
import { createCountsExtension } from '@vs/server-core/counts';
import { calendarYear, getTier, TierCountsSchema } from '@vs/shared';
import { testDb, underHarness } from '@vs/test-harness/env';
import { stateRegisteredVoters } from '../src/counts.js';
import { identityOf, resetAndMigrate, STATE_DIRS, superClient, testIdentities } from './helpers.js';

type Status = 'pending_federal' | 'registered' | 'pending_review';

let serial = 0;
const Y = calendarYear(new Date());

async function insertRegistration(
  countyId: string,
  status: Status,
  year: number = Y,
): Promise<void> {
  serial += 1;
  const client = await superClient('state');
  try {
    await client.query(
      `INSERT INTO registrations (statewide_id, county_id, application_id, given_name,
         family_name, date_of_birth, address_line1, city, postal_code, licence_number, ssn4,
         name_key, fp, status, review_reason, created_at, updated_at, registration_year)
       VALUES ($1, $2, $3, 'Test', 'Person', '1980-01-01', '1 Test St', 'Pine Falls', '12345',
         $4, '1234', 'test person', $5, $6, $7, now(), now(), $8)`,
      [
        `ABCD-EFGH-JKMN-${String(serial).padStart(4, '0')}`,
        countyId,
        randomUUID(),
        `AU01${String(serial).padStart(6, '0')}`,
        Buffer.alloc(32, serial),
        status,
        status === 'pending_review' ? 'cross_state_match' : null,
        year,
      ],
    );
  } finally {
    await client.end();
  }
}

describe('state GET /counts', { skip: underHarness() ? false : 'run through npm test' }, () => {
  const { cfg, identities } = testIdentities();
  let pool: Pool;
  let app: FastifyInstance;

  before(async () => {
    await resetAndMigrate('state', STATE_DIRS);
    pool = createPool(testDb('state').app, 2);
    // pine 2 registered; cedar 1 registered (+ one of each other status); none for harbor.
    await insertRegistration('pine', 'registered');
    await insertRegistration('pine', 'pending_federal');
    await insertRegistration('pine', 'registered');
    await insertRegistration('cedar', 'pending_review');
    await insertRegistration('cedar', 'registered');
    await insertRegistration('cedar', 'pending_federal');
    // Other years never count in this year's numbers.
    await insertRegistration('pine', 'registered', Y - 1);
    await insertRegistration('cedar', 'registered', Y + 1);

    const tier = getTier(cfg, 'aurora');
    const identity = identityOf(identities, 'aurora');
    const board = createBoardStore(identity);
    const env = parseServerEnv({ TIER_ID: 'aurora', DATABASE_URL: testDb('state').app });
    const ctx = createTierContext({ tier, jurisdictions: cfg, identity, pool, board, env });
    app = buildTierApp({
      tier,
      jurisdictions: cfg,
      identity,
      pool,
      board,
      reconciler: null,
      logger: false,
      extensions: [createCountsExtension(ctx, { registeredVoters: stateRegisteredVoters })],
    });
    await app.ready();
  });
  after(async () => {
    await app?.close();
    await pool?.end();
  });

  it('counts only registered registry rows of the asked year, per county', async () => {
    const counts = await stateRegisteredVoters(pool, ['pine', 'cedar', 'harbor'], Y);
    assert.equal(counts.get('pine'), 2);
    assert.equal(counts.get('cedar'), 1);
    assert.equal(counts.has('harbor'), false);
    assert.deepEqual([...(await stateRegisteredVoters(pool, ['cedar'], Y))], [['cedar', 1]]);
    assert.deepEqual(
      [...(await stateRegisteredVoters(pool, ['pine', 'cedar'], Y - 1))],
      [['pine', 1]],
    );
    assert.deepEqual(
      [...(await stateRegisteredVoters(pool, ['pine', 'cedar'], Y + 1))],
      [['cedar', 1]],
    );
  });

  it('the route answers every county of the state in config order', async () => {
    const res = await app.inject({ method: 'GET', url: '/counts' });
    assert.equal(res.statusCode, 200);
    const c = TierCountsSchema.parse(res.json());
    assert.equal(c.tier, 'aurora');
    assert.equal(c.kind, 'state');
    assert.deepEqual(c.counties, [
      { countyId: 'pine', registeredVoters: 2, ballotCount: null, submissionCount: null },
      { countyId: 'cedar', registeredVoters: 1, ballotCount: null, submissionCount: null },
    ]);
    const e = TierCountsSchema.parse(
      (await app.inject({ method: 'GET', url: '/counts?election=demo-2026' })).json(),
    );
    assert.deepEqual(
      e.counties.map((x) => [x.countyId, x.registeredVoters, x.ballotCount, x.submissionCount]),
      [
        ['pine', 2, 0, 0],
        ['cedar', 1, 0, 0],
      ],
    );
  });
});
