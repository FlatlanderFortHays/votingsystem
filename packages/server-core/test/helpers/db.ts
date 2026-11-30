// Test database helpers (spec 14.2). Only ever used against the throwaway cluster `npm test` starts.
import pg from 'pg';
import { bytesToB64u } from '@vs/crypto/ledger';
import { testDb, type TestDbKind } from '@vs/test-harness/env';
import {
  COMMON_MIGRATIONS_DIR,
  createPool,
  runMigrations,
  withTransaction,
  type BoardEntryRow,
  type BoardStore,
  type Pool,
} from '../../src/index.js';

// Drops and recreates the public schema as the owner (who owns it after bootstrap). Leaves the
// database without any migration applied.
export async function resetSchema(kind: TestDbKind): Promise<void> {
  const client = new pg.Client({ connectionString: testDb(kind).owner });
  await client.connect();
  try {
    await client.query('DROP SCHEMA public CASCADE');
    await client.query('CREATE SCHEMA public');
  } finally {
    await client.end();
  }
}

export async function migrate(kind: TestDbKind, dirs: readonly string[]): Promise<string[]> {
  // Owner CONNECTION LIMIT is 2: a pool of 1, ended right after.
  const owner = createPool(testDb(kind).owner, 1);
  try {
    return await runMigrations(owner, { dirs });
  } finally {
    await owner.end();
  }
}

// Fresh schema with migrations applied; returns an app-role pool (max 4 = app CONNECTION LIMIT).
export async function resetTestDatabase(
  kind: TestDbKind,
  dirs: readonly string[] = [COMMON_MIGRATIONS_DIR],
): Promise<Pool> {
  await resetSchema(kind);
  await migrate(kind, dirs);
  return createPool(testDb(kind).app, 4);
}

export interface TestBallot {
  electionId: string;
  countyId: string;
  alias: string;
  seq: number;
  tc: Uint8Array;
  request?: unknown;
}

// What Phase 3 intake will do for an accepted ballot: board entry and ballot row in one transaction.
export async function insertTestBallot(
  pool: Pool,
  board: BoardStore,
  ballot: TestBallot,
): Promise<BoardEntryRow> {
  return withTransaction(pool, async (client) => {
    const entry = await board.append(client, 'ballot_cast', {
      electionId: ballot.electionId,
      countyId: ballot.countyId,
      alias: ballot.alias,
      seq: ballot.seq,
      tc: bytesToB64u(ballot.tc),
    });
    await client.query(
      'INSERT INTO ballots (election_id, county_id, alias, seq, tc, request, board_seq) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)',
      [
        ballot.electionId,
        ballot.countyId,
        ballot.alias,
        ballot.seq,
        Buffer.from(ballot.tc),
        JSON.stringify(ballot.request ?? { test: true }),
        entry.seq,
      ],
    );
    return entry;
  });
}

export interface TestTotalsRow {
  electionId: string;
  countyId: string;
  contestId: string;
  optionId: string;
  alpha: Uint8Array;
  beta: Uint8Array;
  ballotCount: number;
}

export async function insertTotalsRow(pool: Pool, row: TestTotalsRow): Promise<void> {
  await pool.query(
    'INSERT INTO totals (election_id, county_id, contest_id, option_id, alpha, beta, ballot_count) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [
      row.electionId,
      row.countyId,
      row.contestId,
      row.optionId,
      Buffer.from(row.alpha),
      Buffer.from(row.beta),
      row.ballotCount,
    ],
  );
}

export async function setElectionState(
  pool: Pool,
  electionId: string,
  state: string,
): Promise<void> {
  await pool.query(
    'INSERT INTO election_state (election_id, state) VALUES ($1, $2) ON CONFLICT (election_id) DO UPDATE SET state = EXCLUDED.state',
    [electionId, state],
  );
}
