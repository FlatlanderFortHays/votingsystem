// Lifecycle storage (Phase 3 spec 5.2, 8, 16.2): applyElectionRecord / storeElectionManifest write
// in the fixed order (board entry first), atomically with the caller's transaction (a failure after
// the board append rolls the board entry back too), and readElectionHead / listElectionRecords read
// back exactly what federal signed.
import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';
import { bytesToB64u } from '@vs/crypto/ledger';
import { electionRecordHash, manifestHash } from '@vs/crypto/election';
import { underHarness } from '@vs/test-harness/env';
import { createBoardStore, pgErrorCode, withTransaction, type Pool } from '../../src/index.js';
import {
  applyElectionRecord,
  listElectionRecords,
  readElectionHead,
  storeElectionManifest,
} from '../../src/lifecycle/index.js';
import { resetTestDatabase } from '../helpers/db.js';
import { ELECTION_ID, FederalSim, identityOf, lifecycleCounts, testIdentities } from './helpers.js';

describe('lifecycle store', { skip: underHarness() ? false : 'run through npm test' }, () => {
  const { cfg, identities } = testIdentities();
  const board = createBoardStore(identityOf(identities, 'aurora'));
  const federal = identityOf(identities, 'federal');
  let pool: Pool;

  beforeEach(async () => {
    await pool?.end();
    pool = await resetTestDatabase('state');
  });
  after(async () => {
    await pool?.end();
  });

  const apply = (s: FederalSim, index: number, at = new Date()) =>
    withTransaction(pool, (client) =>
      applyElectionRecord(client, board, {
        signed: s.records[index]!,
        recordHash: electionRecordHash(s.records[index]!.record),
        appliedAt: at,
      }),
    );
  const storeManifest = (s: FederalSim, at = new Date()) =>
    withTransaction(pool, (client) =>
      storeElectionManifest(client, board, {
        signed: s.manifest!,
        manifestHash: s.manifestHash!,
        storedAt: at,
      }),
    );

  it('readElectionHead: null for an unknown election', async () => {
    assert.equal(await readElectionHead(pool, ELECTION_ID), null);
    assert.deepEqual(await listElectionRecords(pool, ELECTION_ID), []);
  });

  it('applyElectionRecord: board entry, then election_state, then election_records', async () => {
    const s = new FederalSim(cfg, federal).advanceTo('DRAFT');
    const at = new Date('2026-12-01T10:00:00.000Z');
    const { boardSeq } = await apply(s, 0, at);
    assert.equal(boardSeq, 1);

    const entry = await board.get(pool, 1);
    assert.equal(entry?.entryType, 'state_change');
    assert.deepEqual(entry?.body, {
      electionId: ELECTION_ID,
      from: null,
      to: 'DRAFT',
      at: s.records[0]!.record.at,
      federal: s.records[0],
    });

    const { rows } = await pool.query<{
      seq: number;
      from_state: string | null;
      to_state: string;
      record: unknown;
      record_hash: Buffer;
      signature: Buffer;
      board_seq: string;
      applied_at: Date;
    }>('SELECT * FROM election_records');
    assert.equal(rows.length, 1);
    const row = rows[0]!;
    assert.equal(row.seq, 1);
    assert.equal(row.from_state, null);
    assert.equal(row.to_state, 'DRAFT');
    assert.deepEqual(row.record, s.records[0]!.record);
    assert.equal(bytesToB64u(row.record_hash), electionRecordHash(s.records[0]!.record));
    assert.equal(bytesToB64u(row.signature), s.records[0]!.signature);
    assert.equal(Number(row.board_seq), 1);
    assert.equal(row.applied_at.toISOString(), at.toISOString());

    const head = await readElectionHead(pool, ELECTION_ID);
    assert.equal(head?.state, 'DRAFT');
    assert.equal(head?.updatedAt.toISOString(), at.toISOString());
    assert.equal(head?.manifest, null);
    assert.deepEqual(head?.last, {
      seq: 1,
      signed: s.records[0],
      recordHash: electionRecordHash(s.records[0]!.record),
      boardSeq: 1,
      appliedAt: at,
    });
  });

  it('storeElectionManifest: board entry, election_manifests, election_state.manifest', async () => {
    const s = new FederalSim(cfg, federal).advanceTo('KEY_CEREMONY');
    s.finalize();
    s.step(); // OPEN
    await apply(s, 0);
    await apply(s, 1);
    const at = new Date('2026-12-01T11:00:00.000Z');
    const { boardSeq } = await storeManifest(s, at);
    assert.equal(boardSeq, 3);
    await apply(s, 2);

    const entry = await board.get(pool, 3);
    assert.equal(entry?.entryType, 'manifest');
    assert.deepEqual(entry?.body, s.manifest);
    const { rows } = await pool.query<{
      signed_manifest: unknown;
      manifest_hash: Buffer;
      board_seq: string;
    }>('SELECT signed_manifest, manifest_hash, board_seq FROM election_manifests');
    assert.deepEqual(rows[0]?.signed_manifest, s.manifest);
    assert.equal(bytesToB64u(rows[0]!.manifest_hash), manifestHash(s.manifest!.manifest));
    assert.equal(Number(rows[0]?.board_seq), 3);

    const head = await readElectionHead(pool, ELECTION_ID);
    assert.equal(head?.state, 'OPEN');
    assert.deepEqual(head?.manifest, {
      signed: s.manifest,
      manifestHash: s.manifestHash,
      boardSeq: 3,
    });
    assert.equal(head?.last?.seq, 3);
    const { rows: st } = await pool.query<{ manifest: unknown }>(
      'SELECT manifest FROM election_state',
    );
    assert.deepEqual(st[0]?.manifest, s.manifest);

    const all = await listElectionRecords(pool, ELECTION_ID);
    assert.deepEqual(
      all.map((r) => [r.seq, r.boardSeq]),
      [
        [1, 1],
        [2, 2],
        [3, 4],
      ],
    );
    assert.deepEqual(
      all.map((r) => r.signed),
      s.records,
    );
    assert.ok((await board.verifyChain(pool)).ok);
  });

  it('a failure after the board append rolls the board entry back too (records)', async () => {
    const s = new FederalSim(cfg, federal).advanceTo('KEY_CEREMONY');
    // Record 2 without record 1: the link trigger (VS003) fires after the board append and the
    // election_state upsert.
    await assert.rejects(apply(s, 1), (e) => pgErrorCode(e) === 'VS003');
    assert.deepEqual(await lifecycleCounts(pool), {
      board: 0,
      records: 0,
      manifests: 0,
      states: 0,
    });
    assert.equal((await board.head(pool)).seq, 0);
  });

  it('a failure after the board append rolls the board entry back too (manifest)', async () => {
    const s = new FederalSim(cfg, federal).advanceTo('KEY_CEREMONY');
    s.finalize();
    // No election_state row: the election_manifests FK refuses after the board append.
    await assert.rejects(storeManifest(s), (e) => pgErrorCode(e) === '23503');
    assert.deepEqual(await lifecycleCounts(pool), {
      board: 0,
      records: 0,
      manifests: 0,
      states: 0,
    });
  });

  it('a second manifest for the same election is refused, with nothing written', async () => {
    const s = new FederalSim(cfg, federal).advanceTo('KEY_CEREMONY');
    await apply(s, 0);
    await apply(s, 1);
    s.finalize();
    await storeManifest(s);
    const before = await lifecycleCounts(pool);
    s.finalize({ closesAt: '2026-12-20T00:00:00.000Z' });
    await assert.rejects(storeManifest(s), (e) => pgErrorCode(e) === '23505');
    assert.deepEqual(await lifecycleCounts(pool), before);
  });

  it('the same record twice is refused, with nothing written', async () => {
    const s = new FederalSim(cfg, federal).advanceTo('DRAFT');
    await apply(s, 0);
    await assert.rejects(apply(s, 0), (e) => pgErrorCode(e) === '23505');
    assert.deepEqual(await lifecycleCounts(pool), {
      board: 1,
      records: 1,
      manifests: 0,
      states: 1,
    });
  });

  it('a record hash that does not match the record is a programming error; nothing written', async () => {
    const s = new FederalSim(cfg, federal).advanceTo('DRAFT');
    await assert.rejects(
      withTransaction(pool, (client) =>
        applyElectionRecord(client, board, {
          signed: s.records[0]!,
          recordHash: manifestHash(new FederalSim(cfg, federal).finalize().manifest),
          appliedAt: new Date(),
        }),
      ),
      /does not match/,
    );
    assert.equal((await board.head(pool)).seq, 0);
  });
});
