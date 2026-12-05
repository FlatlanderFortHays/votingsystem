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
        'roster_keys',
        'spoiled_ballots',
        'demo_year_records',
        'count_basis',
        'decryption_shares',
        'results',
        'passphrase_keys', // 0010
        'enrollment_proof_challenges',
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

    it('0007 voting tables: the app role revokes roster keys only and never rewrites a spoiled tc', async () => {
      const alias = aliasN(7);
      const credentialId = 'C'.repeat(43);
      const roster = await withTransaction(app, (c) =>
        board.append(c, 'roster_entry', {
          electionId: ELECTION,
          countyId: 'pine',
          alias,
          credentials: [{ credentialId, publicKey: 'pQEC', algorithm: -7 }],
        }),
      );
      await app.query(
        `INSERT INTO roster_keys (credential_id, election_id, county_id, alias, public_key, algorithm,
           county_board_seq, board_seq, added_at) VALUES ($1, $2, 'pine', $3, $4, -7, $5, $5, $6)`,
        [credentialId, ELECTION, alias, Buffer.from([1, 2, 3]), roster.seq, AT],
      );
      const spoiled = await withTransaction(app, (c) =>
        board.append(c, 'ballot_spoiled', {
          electionId: ELECTION,
          countyId: 'pine',
          tc: Buffer.from(tcN(77)).toString('base64url'),
        }),
      );
      await app.query(
        `INSERT INTO spoiled_ballots (tc, election_id, county_id, board_seq, spoiled_at)
         VALUES ($1, $2, 'pine', $3, $4)`,
        [Buffer.from(tcN(77)), ELECTION, spoiled.seq, AT],
      );
      for (const sql of [
        'UPDATE roster_keys SET alias = alias',
        'UPDATE roster_keys SET public_key = public_key',
        'UPDATE roster_keys SET algorithm = algorithm',
        'UPDATE roster_keys SET county_board_seq = county_board_seq',
        'UPDATE roster_keys SET added_at = added_at',
        'DELETE FROM roster_keys',
        'TRUNCATE roster_keys',
        'UPDATE spoiled_ballots SET tc = tc',
        'DELETE FROM spoiled_ballots',
        'TRUNCATE spoiled_ballots',
      ]) {
        await expectCode(app.query(sql), '42501');
      }
      // The revocation columns are granted (and the trigger allows active -> revoked once).
      const revoked = await app.query(
        `UPDATE roster_keys SET status = 'revoked', revoked_at = $2, revoked_county_board_seq = $3,
           revoke_board_seq = $3 WHERE credential_id = $1`,
        [credentialId, AT, roster.seq],
      );
      assert.equal(revoked.rowCount, 1);
      await expectCode(owner.query("UPDATE roster_keys SET status = 'revoked'"), 'VS001');
      await expectCode(owner.query('DELETE FROM roster_keys'), 'VS001');
      await expectCode(owner.query('TRUNCATE roster_keys'), 'VS001');
      await expectCode(owner.query('UPDATE spoiled_ballots SET spoiled_at = spoiled_at'), 'VS001');
      await expectCode(owner.query('DELETE FROM spoiled_ballots'), 'VS001');
      await expectCode(owner.query('TRUNCATE spoiled_ballots'), 'VS001');
    });

    it('0008 demo_year_records: append-only, forward only (VS006) for the app and the owner', async () => {
      const yearRecord = (year: number) => ({
        record: { format: 'vs-demo-year/v1', year, at: AT },
        signature: SIG,
      });
      // A real demo_year board entry for each row's board_seq (the board checks only the shape).
      const insertYear = async (q: pg.Client | Pool, year: number): Promise<unknown> => {
        const signed = yearRecord(year);
        const entry = await withTransaction(app, (c) => board.append(c, 'demo_year', signed));
        return q.query(
          `INSERT INTO demo_year_records (year, record, record_hash, signature, board_seq, applied_at)
           VALUES ($1, $2::jsonb, $3, $4, $5, $6)`,
          [
            year,
            JSON.stringify(signed.record),
            Buffer.from(bytes32(`year-${year}-${entry.seq}`)),
            Buffer.alloc(64),
            entry.seq,
            AT,
          ],
        );
      };
      await insertYear(app, 2027);
      const { rows } = await app.query<{ year: number }>('SELECT year FROM demo_year_records');
      assert.deepEqual(
        rows.map((r) => r.year),
        [2027],
      );
      for (const q of [app, owner]) {
        await expectCode(insertYear(q, 2027), 'VS006'); // equal
        await expectCode(insertYear(q, 2026), 'VS006'); // lower
      }
      await insertYear(app, 2028);
      for (const sql of [
        'UPDATE demo_year_records SET applied_at = applied_at',
        'DELETE FROM demo_year_records',
        'TRUNCATE demo_year_records',
      ]) {
        await expectCode(app.query(sql), '42501');
        await expectCode(owner.query(sql), 'VS001');
      }
      // The CHECK ties the year column to the signed record's year.
      const entry = await withTransaction(app, (c) =>
        board.append(c, 'demo_year', yearRecord(2029)),
      );
      await expectCode(
        app.query(
          `INSERT INTO demo_year_records (year, record, record_hash, signature, board_seq, applied_at)
           VALUES (2029, $1::jsonb, $2, $3, $4, $5)`,
          [
            JSON.stringify(yearRecord(2030).record),
            Buffer.from(bytes32('year-mismatch')),
            Buffer.alloc(64),
            entry.seq,
            AT,
          ],
        ),
        '23514',
      );
    });

    it('0009 count tables: append-only for the app and the owner; CHECKs tie each row to its body', async () => {
      const K = Buffer.from(bytes32('k')).toString('base64url');
      const digest = {
        ballotCount: 1,
        submissionCount: 1,
        activeSetHash: K,
        submissionSetHash: K,
        totalsHash: K,
      };
      const basis = {
        format: 'vs-count-basis/v1',
        electionId: ELECTION,
        manifestHash: K,
        tallyingRecordHash: K,
        at: AT,
        counties: [
          {
            countyId: 'pine',
            observations: [
              { role: 'county', tier: 'pine', status: 'ok', digest, asOf: AT, detail: null },
              { role: 'state', tier: 'aurora', status: 'ok', digest, asOf: AT, detail: null },
              { role: 'federal', tier: 'federal', status: 'ok', digest, asOf: AT, detail: null },
            ],
            outcome: 'agreed',
            oddTier: null,
            reason: null,
            agreed: digest,
            totals: {
              electionId: ELECTION,
              countyId: 'pine',
              contests: [
                {
                  contestId: 'sheriff-pine',
                  options: [{ optionId: 'spruce', alpha: K, beta: K, ballotCount: 1 }],
                },
              ],
            },
          },
        ],
      };
      // The board accepts the 13th entry type (0009 re-adds the entry_type CHECK).
      const basisEntry = await withTransaction(app, (c) =>
        board.append(c, 'count_basis', { basis, signature: SIG }),
      );
      const insertBasis = (q: pg.Client | Pool, body: unknown, checks = '[]') =>
        q.query(
          `INSERT INTO count_basis (election_id, basis, basis_hash, signature, checks, board_seq,
             stored_at) VALUES ($1, $2::jsonb, $3, $4, $5::jsonb, $6, $7)`,
          [
            ELECTION,
            JSON.stringify(body),
            Buffer.from(bytes32(`basis-${JSON.stringify(body)}`)),
            Buffer.alloc(64),
            checks,
            basisEntry.seq,
            AT,
          ],
        );
      await expectCode(insertBasis(app, { ...basis, electionId: 'other-election' }), '23514');
      await expectCode(insertBasis(app, { ...basis, format: 'vs-count-basis/v2' }), '23514');
      await expectCode(insertBasis(app, basis, '{}'), '23514');
      await insertBasis(app, basis);

      const share = {
        trusteeId: 'aurora',
        countyId: 'pine',
        contestId: 'sheriff-pine',
        optionId: 'spruce',
        share: K,
        proof: { a: K, b: K, z: K },
      };
      const sharesEntry = await withTransaction(app, (c) =>
        board.append(c, 'decryption_share', {
          format: 'vs-decryption-shares/v1',
          electionId: ELECTION,
          trusteeId: 'aurora',
          basisHash: K,
          shares: [share],
        }),
      );
      const insertShare = (shareBytes: Buffer, proof: string, trusteeId = 'aurora') =>
        app.query(
          `INSERT INTO decryption_shares (election_id, trustee_id, county_id, contest_id, option_id,
             share, proof, board_seq, stored_at)
           VALUES ($1, $2, 'pine', 'sheriff-pine', 'spruce', $3, $4::jsonb, $5, $6)`,
          [ELECTION, trusteeId, shareBytes, proof, sharesEntry.seq, AT],
        );
      await expectCode(insertShare(Buffer.alloc(31), JSON.stringify(share.proof)), '23514');
      await expectCode(insertShare(Buffer.alloc(32), '[]'), '23514');
      await expectCode(insertShare(Buffer.alloc(32), '{}', 'Aurora'), '23514');
      await insertShare(Buffer.alloc(32), JSON.stringify(share.proof));
      await expectCode(insertShare(Buffer.alloc(32), '{}'), '23505'); // one share per target

      const result = {
        format: 'vs-result/v1',
        electionId: ELECTION,
        countyId: 'pine',
        tier: 'pine',
        basisHash: K,
        status: 'counted',
        totalsHash: K,
        ballotCount: 1,
        contests: [{ contestId: 'sheriff-pine', options: [{ optionId: 'spruce', count: 1 }] }],
        reason: null,
      };
      const resultEntry = await withTransaction(app, (c) => board.append(c, 'result', result));
      const insertResult = (status: string, body: unknown) =>
        app.query(
          `INSERT INTO results (election_id, county_id, status, body, board_seq, stored_at)
           VALUES ($1, 'pine', $2, $3::jsonb, $4, $5)`,
          [ELECTION, status, JSON.stringify(body), resultEntry.seq, AT],
        );
      await expectCode(insertResult('disputed', result), '23514'); // status column vs body
      await expectCode(insertResult('counted', { ...result, countyId: 'cedar' }), '23514');
      await expectCode(insertResult('counted', { ...result, format: 'vs-result/v2' }), '23514');
      await expectCode(insertResult('lost', { ...result, status: 'lost' }), '23514');
      await insertResult('counted', result);

      const { rows } = await app.query<{ n: number }>(
        `SELECT (SELECT count(*) FROM count_basis)::int + (SELECT count(*) FROM decryption_shares)::int
           + (SELECT count(*) FROM results)::int AS n`,
      );
      assert.equal(rows[0]?.n, 3);

      for (const [table, column] of [
        ['count_basis', 'stored_at'],
        ['decryption_shares', 'stored_at'],
        ['results', 'stored_at'],
      ] as const) {
        await expectCode(app.query(`UPDATE ${table} SET ${column} = ${column}`), '42501');
        await expectCode(app.query(`DELETE FROM ${table}`), '42501');
        await expectCode(app.query(`TRUNCATE ${table}`), '42501');
        await expectCode(owner.query(`UPDATE ${table} SET ${column} = ${column}`), 'VS001');
        await expectCode(owner.query(`DELETE FROM ${table}`), 'VS001');
        await expectCode(owner.query(`TRUNCATE ${table} CASCADE`), 'VS001');
      }
    });
  },
);
