// GET /election-status/:electionId (Phase 3 spec 11, 16.2): every tier's own view of an election,
// public, from the records and manifest this tier applied. Unknown: 200 with nulls. Bad id: 400.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { electionRecordHash } from '@vs/crypto/election';
import { getTier, TierElectionStatusSchema } from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import { buildTierApp, createBoardStore, withTransaction, type Pool } from '../../src/index.js';
import { applyElectionRecord, storeElectionManifest } from '../../src/lifecycle/index.js';
import { resetTestDatabase } from '../helpers/db.js';
import { ELECTION_ID, FederalSim, identityOf, testIdentities } from './helpers.js';

describe('GET /election-status', { skip: underHarness() ? false : 'run through npm test' }, () => {
  const { cfg, identities } = testIdentities();
  const identity = identityOf(identities, 'pine');
  const board = createBoardStore(identity);
  let pool: Pool;
  let app: FastifyInstance;

  before(async () => {
    pool = await resetTestDatabase('county');
    app = buildTierApp({
      tier: getTier(cfg, 'pine'),
      jurisdictions: cfg,
      identity,
      pool,
      board,
      reconciler: null,
      logger: false,
    });
    await app.ready();
  });
  after(async () => {
    await app?.close();
    await pool?.end();
  });

  const status = async (id: string) => {
    const res = await app.inject({ method: 'GET', url: `/election-status/${id}` });
    return { status: res.statusCode, body: res.json() as unknown };
  };

  it('an unknown election answers 200 with every field null', async () => {
    const r = await status(ELECTION_ID);
    assert.equal(r.status, 200);
    assert.deepEqual(TierElectionStatusSchema.parse(r.body), {
      tier: 'pine',
      electionId: ELECTION_ID,
      state: null,
      manifestHash: null,
      lastRecord: null,
      lastRecordBoardSeq: null,
      updatedAt: null,
    });
  });

  it('a bad election id is 400 bad_request', async () => {
    for (const bad of ['Bad-Id', '-leading', 'x'.repeat(65), 'a%20b']) {
      const r = await status(bad);
      assert.equal(r.status, 400, bad);
      assert.equal((r.body as { error: string }).error, 'bad_request');
    }
  });

  it('an applied election shows this tier own state, manifest hash and last record', async () => {
    const s = new FederalSim(cfg, identityOf(identities, 'federal')).advanceTo('OPEN');
    const at = new Date('2026-12-01T12:00:00.000Z');
    await withTransaction(pool, async (client) => {
      for (const [i, signed] of s.records.entries()) {
        if (i === 2) {
          await storeElectionManifest(client, board, {
            signed: s.manifest!,
            manifestHash: s.manifestHash!,
            storedAt: at,
          });
        }
        await applyElectionRecord(client, board, {
          signed,
          recordHash: electionRecordHash(signed.record),
          appliedAt: at,
        });
      }
    });
    const r = await status(ELECTION_ID);
    assert.equal(r.status, 200);
    assert.deepEqual(TierElectionStatusSchema.parse(r.body), {
      tier: 'pine',
      electionId: ELECTION_ID,
      state: 'OPEN',
      manifestHash: s.manifestHash,
      lastRecord: s.records[2],
      lastRecordBoardSeq: 4,
      updatedAt: at.toISOString(),
    });
    // CORS: public like every core route.
    const res = await app.inject({
      method: 'GET',
      url: `/election-status/${ELECTION_ID}`,
      headers: { origin: 'http://localhost:5173' },
    });
    assert.equal(res.statusCode, 200);
  });
});
