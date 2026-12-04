// The county's registered-voter count for GET /counts (Phase 4a spec 4.3): only 'registered'
// applications count, per county, on the real county tables; and the route answers it. Phase 5a:
// only those of the asked registration year (the route: the tier's current year without a stored
// manifest).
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
import { countyRegisteredVoters } from '../src/counts.js';
import { COUNTY_MIGRATION_DIRS } from '../src/migrations.js';
import { resetAndMigrate, superClient, testConfig } from './helpers/tiers.js';

const STATUSES = [
  'submitted',
  'rejected',
  'approved',
  'pending_federal',
  'registered',
  'pending_review',
] as const;
type Status = (typeof STATUSES)[number];

const Y = calendarYear(new Date());

let serial = 0;
async function insertApplication(
  countyId: string,
  status: Status,
  year: number = Y,
): Promise<void> {
  serial += 1;
  const client = await superClient('county');
  try {
    const reason =
      status === 'rejected' ? 'other' : status === 'pending_review' ? 'same_name_and_dob' : null;
    const decided = status === 'submitted' ? null : new Date();
    const statewide = ['pending_federal', 'registered', 'pending_review'].includes(status)
      ? `ABCD-EFGH-JKMN-${String(serial).padStart(4, '0')}`
      : null;
    const token = Buffer.alloc(32, serial);
    await client.query(
      `INSERT INTO applications (id, county_id, status, reason, given_name, family_name,
         date_of_birth, address_line1, city, postal_code, licence_number, ssn4,
         status_token_hash, submitted_at, updated_at, decided_at, statewide_id, registration_year)
       VALUES ($1, $2, $3, $4, 'Test', 'Person', '1980-01-01', '1 Test St', 'Pine Falls',
         '12345', $5, '1234', $6, now(), now(), $7, $8, $9)`,
      [
        randomUUID(),
        countyId,
        status,
        reason,
        `AU01${String(serial).padStart(6, '0')}`,
        token,
        decided,
        statewide,
        year,
      ],
    );
  } finally {
    await client.end();
  }
}

describe('county GET /counts', { skip: underHarness() ? false : 'run through npm test' }, () => {
  const { cfg, identities } = testConfig();
  let pool: Pool;
  let app: FastifyInstance;

  before(async () => {
    await resetAndMigrate('county', COUNTY_MIGRATION_DIRS);
    pool = createPool(testDb('county').app, 2);
    // pine: 3 registered among every other status; cedar (another county's rows in the same test
    // database, which never happens in production) 1 registered.
    for (const status of STATUSES) await insertApplication('pine', status);
    await insertApplication('pine', 'registered');
    await insertApplication('pine', 'registered');
    await insertApplication('cedar', 'registered');
    await insertApplication('cedar', 'pending_federal');
    // Other years never count in this year's numbers.
    await insertApplication('pine', 'registered', Y - 1);
    await insertApplication('cedar', 'registered', Y + 1);

    const tier = getTier(cfg, 'pine');
    const identity = identities.get('pine');
    if (identity === undefined) throw new Error('no pine identity');
    const board = createBoardStore(identity);
    const env = parseServerEnv({ TIER_ID: 'pine', DATABASE_URL: testDb('county').app });
    const ctx = createTierContext({ tier, jurisdictions: cfg, identity, pool, board, env });
    app = buildTierApp({
      tier,
      jurisdictions: cfg,
      identity,
      pool,
      board,
      reconciler: null,
      logger: false,
      extensions: [createCountsExtension(ctx, { registeredVoters: countyRegisteredVoters })],
    });
    await app.ready();
  });
  after(async () => {
    await app?.close();
    await pool?.end();
  });

  it('counts only registered applications of the asked year, per county', async () => {
    const counts = await countyRegisteredVoters(pool, ['pine', 'cedar', 'harbor'], Y);
    assert.equal(counts.get('pine'), 3);
    assert.equal(counts.get('cedar'), 1);
    assert.equal(counts.has('harbor'), false); // missing ids are left out (the route counts 0)
    const pineOnly = await countyRegisteredVoters(pool, ['pine'], Y);
    assert.deepEqual([...pineOnly], [['pine', 3]]);
    assert.deepEqual(
      [...(await countyRegisteredVoters(pool, ['pine', 'cedar'], Y - 1))],
      [['pine', 1]],
    );
    assert.deepEqual(
      [...(await countyRegisteredVoters(pool, ['pine', 'cedar'], Y + 1))],
      [['cedar', 1]],
    );
  });

  it('the route reports the county itself, with ballot fields only for ?election=', async () => {
    const res = await app.inject({ method: 'GET', url: '/counts' });
    assert.equal(res.statusCode, 200);
    const c = TierCountsSchema.parse(res.json());
    assert.equal(c.tier, 'pine');
    assert.deepEqual(c.counties, [
      { countyId: 'pine', registeredVoters: 3, ballotCount: null, submissionCount: null },
    ]);
    const withElection = TierCountsSchema.parse(
      (await app.inject({ method: 'GET', url: '/counts?election=demo-2026' })).json(),
    );
    assert.deepEqual(withElection.counties, [
      { countyId: 'pine', registeredVoters: 3, ballotCount: 0, submissionCount: 0 },
    ]);
  });
});
