// Section 10 "verified behaviour": the app role cannot rewrite history, the owner is stopped by
// triggers, and the database itself refuses an entry that does not extend the chain.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { testDb, underHarness } from '@vs/test-harness/env';
import {
  createBoardStore,
  pgErrorCode,
  recordAlert,
  withTransaction,
  type Pool,
} from '../src/index.js';
import { insertTestBallot, resetTestDatabase, setElectionState } from './helpers/db.js';
import { aliasN, bytes32, ELECTION, randomIdentity, tcN } from './helpers/fixtures.js';

const AT = '2026-12-01T00:00:00.000Z';
const SIG = 'A'.repeat(86); // schema-valid; the database never checks federal's signature

// An ElectionRecord shaped like federal's (only the fields the CHECKs read matter here).
function recordJson(seq: number, from: string | null, to: string): Record<string, unknown> {
  return {
    version: 1,
    electionId: ELECTION,
    seq,
    from,
    to,
    at: AT,
    manifestHash: null,
    prevRecordHash: null,
  };
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (e) => {
    assert.equal(pgErrorCode(e), code, (e as Error).message);
    return true;
  });
}

describe(
  'privileges and triggers',
  { skip: underHarness() ? false : 'run through npm test' },
  () => {
    let app: Pool;
    let owner: pg.Client;
    const board = createBoardStore(randomIdentity('pine', 'county'));

    before(async () => {
      app = await resetTestDatabase('county');
      await insertTestBallot(app, board, {
        electionId: ELECTION,
        countyId: 'pine',
        alias: aliasN(1),
        seq: 1,
        tc: tcN(1),
      });
      await recordAlert(app, board, {
        kind: 'extra_ballot',
        electionId: ELECTION,
        countyId: 'pine',
        observer: 'pine',
        peer: 'aurora',
        alias: aliasN(1),
        seq: 1,
        tc: Buffer.from(tcN(1)).toString('base64url'),
        detectedAt: '2026-12-01T00:00:40.000Z',
      });
      // One valid row in each lifecycle table, written by the app role as the follow loop would.
      await setElectionState(app, ELECTION, 'DRAFT');
      await insertElectionRecord(1, null, 'DRAFT');
      await app.query(
        `INSERT INTO election_manifests (election_id, signed_manifest, manifest_hash, board_seq,
           stored_at) VALUES ($1, $2::jsonb, $3, $4, $5)`,
        [
          ELECTION,
          JSON.stringify({ manifest: { electionId: ELECTION }, signature: SIG }),
          Buffer.from(bytes32('manifest')),
          await stateChangeSeq(1, null, 'DRAFT'),
          AT,
        ],
      );
      owner = new pg.Client({ connectionString: testDb('county').owner });
      await owner.connect();
    });

    // A real board entry for a board_seq FK (the board checks only the body's shape).
    async function stateChangeSeq(seq: number, from: string | null, to: string): Promise<number> {
      const entry = await withTransaction(app, (c) =>
        board.append(c, 'state_change', {
          electionId: ELECTION,
          from,
          to,
          at: AT,
          federal: { record: recordJson(seq, from, to), signature: SIG },
        }),
      );
      return entry.seq;
    }

    async function insertElectionRecord(
      seq: number,
      from: string | null,
      to: string,
      record: Record<string, unknown> = recordJson(seq, from, to),
    ): Promise<unknown> {
      return app.query(
        `INSERT INTO election_records (election_id, seq, from_state, to_state, record, record_hash,
           signature, board_seq, applied_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)`,
        [
          ELECTION,
          seq,
          from,
          to,
          JSON.stringify(record),
          Buffer.from(bytes32(`record-${seq}-${to}-${JSON.stringify(record)}`)),
          Buffer.alloc(64),
          await stateChangeSeq(1, null, 'DRAFT'),
          AT,
        ],
      );
    }
    after(async () => {
      await owner?.end();
      await app?.end();
    });

    for (const table of ['board_entries', 'ballots']) {
      it(`app role: UPDATE/DELETE/TRUNCATE on ${table} -> 42501`, async () => {
        await expectCode(app.query(`UPDATE ${table} SET seq = seq`), '42501');
        await expectCode(app.query(`DELETE FROM ${table}`), '42501');
        await expectCode(app.query(`TRUNCATE ${table}`), '42501');
      });

      it(`owner role: UPDATE/DELETE/TRUNCATE on ${table} -> VS001`, async () => {
        await expectCode(owner.query(`UPDATE ${table} SET seq = seq`), 'VS001');
        await expectCode(owner.query(`DELETE FROM ${table}`), 'VS001');
        await expectCode(owner.query(`TRUNCATE ${table} CASCADE`), 'VS001');
      });
    }

    for (const table of ['election_records', 'election_manifests']) {
      it(`app role: UPDATE/DELETE/TRUNCATE on ${table} -> 42501`, async () => {
        await expectCode(app.query(`UPDATE ${table} SET election_id = election_id`), '42501');
        await expectCode(app.query(`DELETE FROM ${table}`), '42501');
        await expectCode(app.query(`TRUNCATE ${table}`), '42501');
      });

      it(`owner role: UPDATE/DELETE/TRUNCATE on ${table} -> VS001`, async () => {
        await expectCode(owner.query(`UPDATE ${table} SET election_id = election_id`), 'VS001');
        await expectCode(owner.query(`DELETE FROM ${table}`), 'VS001');
        await expectCode(owner.query(`TRUNCATE ${table}`), 'VS001');
      });
    }

    it('election_records: a record that skips a step -> VS003', async () => {
      await expectCode(insertElectionRecord(3, 'KEY_CEREMONY', 'OPEN'), 'VS003');
    });

    it('election_records: CHECKs pin the linear lifecycle and the record copy -> 23514', async () => {
      await expectCode(insertElectionRecord(2, 'DRAFT', 'OPEN'), '23514');
      await expectCode(
        insertElectionRecord(2, 'DRAFT', 'KEY_CEREMONY', recordJson(3, 'DRAFT', 'KEY_CEREMONY')),
        '23514',
      );
    });

    it('owner role: plain TRUNCATE of ballots -> VS001', async () => {
      await expectCode(owner.query('TRUNCATE ballots'), 'VS001');
    });

    it('app role: cannot disable triggers or create tables', async () => {
      await expectCode(
        app.query('ALTER TABLE board_entries DISABLE TRIGGER board_entries_append_only'),
        '42501',
      );
      await expectCode(app.query('ALTER TABLE ballots DISABLE TRIGGER ALL'), '42501');
      await expectCode(app.query('CREATE TABLE sneaky (x int)'), '42501');
    });

    it('app role: may update alerts.status but not alerts.kind', async () => {
      const res = await app.query("UPDATE alerts SET status = 'acknowledged', updated_at = now()");
      assert.equal(res.rowCount, 1);
      await expectCode(app.query("UPDATE alerts SET kind = 'other'"), '42501');
      await expectCode(app.query('DELETE FROM alerts'), '42501');
    });

    it('app role: reads every table', async () => {
      for (const t of [
        'board_head',
        'board_entries',
        'ballots',
        'totals',
        'counters',
        'alerts',
        'election_state',
        'tier_info',
        'election_records',
        'election_manifests',
      ]) {
        await app.query(`SELECT * FROM ${t} LIMIT 1`);
      }
    });

    it('link trigger: wrong prev_hash or a gap -> VS002', async () => {
      const { rows } = await app.query<{ seq: string }>(
        'SELECT max(seq) AS seq FROM board_entries',
      );
      const next = Number(rows[0]?.seq) + 1;
      const insert = (seq: number, prev: Uint8Array) =>
        app.query(
          'INSERT INTO board_entries (seq, prev_hash, entry_type, body, entry_hash, sig) VALUES ($1, $2, $3, $4::jsonb, $5, $6)',
          [
            seq,
            Buffer.from(prev),
            'state_change',
            '{}',
            Buffer.from(bytes32(`h${seq}`)),
            Buffer.alloc(64),
          ],
        );
      await expectCode(insert(next, bytes32('wrong prev')), 'VS002');
      const head = await board.head(app);
      await expectCode(insert(next + 3, head.entryHash), 'VS002');
      await expectCode(insert(1, new Uint8Array(32)), '23505'); // seq 1 exists: primary key
    });
  },
);
