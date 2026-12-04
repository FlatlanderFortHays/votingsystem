import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  bytesToB64u,
  computeActiveSetHash,
  computeSubmissionSetHash,
  computeTotalsHash,
  sortBallotRefs,
  type BallotRef,
  type TotalsRow,
} from '@vs/crypto/ledger';
import type { BallotRefWire, ReconcileSnapshot } from '@vs/shared';
import { underHarness } from '@vs/test-harness/env';
import {
  alertDedupKey,
  computeReconcileSnapshot,
  computeReconcileSummary,
  computeReconcileTcList,
  createBoardStore,
  diffBallotRefs,
  listKnownElections,
  pgErrorCode,
  snapshotDigest,
  snapshotDigestWith,
  snapshotsMatch,
  withTransaction,
  type Pool,
} from '../src/index.js';
import {
  insertTestBallot,
  insertTotalsRow,
  resetTestDatabase,
  setElectionState,
} from './helpers/db.js';
import { aliasN, bytes32, ELECTION, randomIdentity, tcN } from './helpers/fixtures.js';

const ENTRY2_BODY = {
  kind: 'extra_ballot',
  electionId: 'demo-2026',
  countyId: 'pine',
  observer: 'pine',
  peer: 'aurora',
  alias: 'AAECAwQFBgcICQoLDA0ODw',
  seq: 1,
  tc: 'rzENlPmitl3p6VBlQUgctT_J48eUay9LG3ud9jDdjVw',
  detectedAt: '2026-12-01T00:00:40.000Z',
} as const;

describe('alertDedupKey', () => {
  it('matches the spec vector and ignores detectedAt', () => {
    const key = '8070d7ebdfb87797ba1e7343782b760a13376dd46898fa5f5ffad1f9baf01f65';
    assert.equal(alertDedupKey(ENTRY2_BODY), key);
    assert.equal(alertDedupKey({ ...ENTRY2_BODY, detectedAt: '2027-01-01T00:00:00.000Z' }), key);
    const { detectedAt: _ignored, ...draft } = ENTRY2_BODY;
    assert.equal(alertDedupKey(draft), key);
    assert.notEqual(alertDedupKey({ ...ENTRY2_BODY, peer: 'federal' }), key);
    assert.notEqual(alertDedupKey({ ...ENTRY2_BODY, observer: 'aurora' }), key);
  });
});

describe('diffBallotRefs', () => {
  const ref = (n: number, seq: number, tc: number): BallotRefWire => ({
    alias: aliasN(n),
    seq,
    tc: bytesToB64u(tcN(tc)),
  });

  it('finds nothing in identical lists, in any order', () => {
    const list = [ref(1, 1, 1), ref(2, 1, 2), ref(2, 2, 3)];
    assert.deepEqual(diffBallotRefs(list, [...list].reverse()), []);
    assert.deepEqual(diffBallotRefs([], []), []);
  });

  it('classifies missing, extra and conflicting ballots', () => {
    const here = [ref(1, 1, 1), ref(2, 1, 2), ref(3, 1, 3)];
    const peer = [ref(1, 1, 1), ref(2, 1, 99), ref(4, 1, 4), ref(3, 2, 5)];
    const items = diffBallotRefs(here, peer);
    const byAlias = new Map(items.map((i) => [`${i.alias}|${i.seq}`, i]));
    assert.equal(items.length, 4);
    assert.deepEqual(byAlias.get(`${aliasN(2)}|1`), {
      kind: 'conflicting_ballot',
      alias: aliasN(2),
      seq: 1,
      tcHere: bytesToB64u(tcN(2)),
      tcPeer: bytesToB64u(tcN(99)),
    });
    assert.deepEqual(byAlias.get(`${aliasN(3)}|1`), {
      kind: 'extra_ballot',
      alias: aliasN(3),
      seq: 1,
      tc: bytesToB64u(tcN(3)),
    });
    assert.deepEqual(byAlias.get(`${aliasN(3)}|2`), {
      kind: 'missing_ballot',
      alias: aliasN(3),
      seq: 2,
      tc: bytesToB64u(tcN(5)),
    });
    assert.deepEqual(byAlias.get(`${aliasN(4)}|1`), {
      kind: 'missing_ballot',
      alias: aliasN(4),
      seq: 1,
      tc: bytesToB64u(tcN(4)),
    });
  });

  it('sorts by alias bytes, then seq', () => {
    const a = (alias: string, seq: number): BallotRefWire => ({
      alias,
      seq,
      tc: bytesToB64u(tcN(`${alias}${seq}`)),
    });
    // Byte order is A < B < _ < a, unlike most locale collations.
    const here = [
      a('aAAAAAAAAAAAAAAAAAAAAA', 1),
      a('_AAAAAAAAAAAAAAAAAAAAA', 1),
      a('BBBBBBBBBBBBBBBBBBBBBA', 2),
      a('BBBBBBBBBBBBBBBBBBBBBA', 1),
    ];
    const items = diffBallotRefs(here, [a('AAAAAAAAAAAAAAAAAAAAAA', 1)]);
    assert.deepEqual(
      items.map((i) => `${i.alias[0]}${i.seq}`),
      ['A1', 'B1', 'B2', '_1', 'a1'],
    );
    assert.equal(items[0]!.kind, 'missing_ballot');
  });

  it('rejects a malformed tc', () => {
    assert.throws(() => diffBallotRefs([{ alias: aliasN(1), seq: 1, tc: 'short' }], []));
  });
});

describe('reconcile snapshots', { skip: underHarness() ? false : 'run through npm test' }, () => {
  const board = createBoardStore(randomIdentity('pine', 'county'));
  let pool: Pool;
  const refs: BallotRef[] = [];
  const totals: TotalsRow[] = [];

  before(async () => {
    pool = await resetTestDatabase('county');
    const add = async (n: number, seq: number, tc: number): Promise<void> => {
      await insertTestBallot(pool, board, {
        electionId: ELECTION,
        countyId: 'pine',
        alias: aliasN(n),
        seq,
        tc: tcN(tc),
      });
      refs.push({ alias: aliasN(n), seq, tc: tcN(tc) });
    };
    await add(1, 1, 1);
    await add(2, 1, 2);
    await add(2, 2, 3); // a re-vote: alias 2 counts once
    await add(3, 1, 4);
    // Ballots of another county and another election never leak into pine's snapshot.
    await insertTestBallot(pool, board, {
      electionId: ELECTION,
      countyId: 'cedar',
      alias: aliasN(9),
      seq: 1,
      tc: tcN(90),
    });
    await insertTestBallot(pool, board, {
      electionId: 'other-2026',
      countyId: 'pine',
      alias: aliasN(9),
      seq: 1,
      tc: tcN(91),
    });
    for (const [contestId, optionId, count] of [
      ['sheriff-pine', 'skip', 1],
      ['president', 'rivers', 2],
      ['president', 'skip', 1],
    ] as const) {
      const row = {
        contestId,
        optionId,
        alpha: bytes32(`${optionId}-a`),
        beta: bytes32(`${optionId}-b`),
        ballotCount: count,
      };
      await insertTotalsRow(pool, { electionId: ELECTION, countyId: 'pine', ...row });
      totals.push(row);
    }
    await setElectionState(pool, 'draft-2027', 'DRAFT');
  });
  after(async () => {
    await pool?.end();
  });

  it('snapshot fields equal the ledger functions over the stored data', async () => {
    const snap = await computeReconcileSnapshot(pool, 'pine', ELECTION, 'pine');
    assert.equal(snap.tier, 'pine');
    assert.equal(snap.electionId, ELECTION);
    assert.equal(snap.countyId, 'pine');
    assert.equal(snap.ballotCount, 3);
    assert.equal(snap.submissionCount, 4);
    assert.equal(snap.activeSetHash, bytesToB64u(computeActiveSetHash(ELECTION, 'pine', refs)));
    assert.equal(
      snap.submissionSetHash,
      bytesToB64u(computeSubmissionSetHash(ELECTION, 'pine', refs)),
    );
    assert.equal(snap.totalsHash, bytesToB64u(computeTotalsHash(ELECTION, 'pine', totals)));
    assert.ok(Math.abs(Date.parse(snap.asOf) - Date.now()) < 60_000);
  });

  it('an unknown election or empty county gives a zero snapshot', async () => {
    const empty = await computeReconcileSnapshot(pool, 'pine', 'nothing-here', 'pine');
    assert.equal(empty.ballotCount, 0);
    assert.equal(empty.submissionCount, 0);
    assert.equal(
      empty.activeSetHash,
      bytesToB64u(computeActiveSetHash('nothing-here', 'pine', [])),
    );
  });

  it('tc list is sorted canonically', async () => {
    const list = await computeReconcileTcList(pool, 'pine', ELECTION, 'pine');
    assert.deepEqual(
      list.entries,
      sortBallotRefs(refs).map((r) => ({ alias: r.alias, seq: r.seq, tc: bytesToB64u(r.tc) })),
    );
  });

  it('the ballots table refuses a seq the wire schema cannot carry', async () => {
    // A row with seq > 1,000,000 could never be sent in a tc list or an alert, so peers would see
    // the whole list as invalid (finding: one poison row blinds the reconciler).
    // The board entry is valid (seq 1); only the ballots row carries the bad seq, as an insider
    // writing SQL directly could do.
    for (const seq of [0, 1_000_001]) {
      await assert.rejects(
        withTransaction(pool, async (client) => {
          const tc = tcN(`poison-${seq}`);
          const entry = await board.append(client, 'ballot_cast', {
            electionId: ELECTION,
            countyId: 'pine',
            alias: aliasN(50),
            seq: 1,
            tc: bytesToB64u(tc),
          });
          await client.query(
            'INSERT INTO ballots (election_id, county_id, alias, seq, tc, request, board_seq) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)',
            [ELECTION, 'pine', aliasN(50), seq, Buffer.from(tc), '{}', entry.seq],
          );
        }),
        (e) => pgErrorCode(e) === '23514',
        `seq ${seq}`,
      );
    }
  });

  it('lists known elections from election_state and ballots', async () => {
    assert.deepEqual(await listKnownElections(pool), ['demo-2026', 'draft-2027', 'other-2026']);
  });

  it('snapshotsMatch compares the digest fields only', async () => {
    const a = await computeReconcileSnapshot(pool, 'pine', ELECTION, 'pine');
    const b: ReconcileSnapshot = { ...a, tier: 'aurora', asOf: '2020-01-01T00:00:00.000Z' };
    assert.equal(snapshotsMatch(a, b), true);
    for (const field of ['ballotCount', 'submissionCount'] as const) {
      assert.equal(snapshotsMatch(a, { ...b, [field]: a[field] + 1 }), false);
    }
    for (const field of ['activeSetHash', 'submissionSetHash', 'totalsHash'] as const) {
      assert.equal(snapshotsMatch(a, { ...b, [field]: 'A'.repeat(43) }), false);
    }
    assert.deepEqual(Object.keys(snapshotDigest(a)).sort(), [
      'activeSetHash',
      'ballotCount',
      'submissionCount',
      'submissionSetHash',
      'totalsHash',
    ]);
  });

  // Phase 5b (spec 7.2, 10.2).
  it('computeReconcileSummary: the snapshots of the scope and the distinct roster aliases', async () => {
    await setElectionState(pool, ELECTION, 'OPEN');
    const { rows } = await pool.query<{ seq: string }>('SELECT min(seq) AS seq FROM board_entries');
    const seq = Number(rows[0]!.seq);
    // [credential, county, alias n, revoked]: a revoked key and the alias's next key count once.
    const roster: [string, string, number, boolean][] = [
      ['cred-1', 'pine', 1, true],
      ['cred-2', 'pine', 1, false],
      ['cred-3', 'pine', 2, false],
      ['cred-4', 'cedar', 3, false],
    ];
    for (const [credentialId, countyId, n, revoked] of roster) {
      await pool.query(
        `INSERT INTO roster_keys (credential_id, election_id, county_id, alias, public_key, algorithm,
           county_board_seq, board_seq, added_at, status, revoked_at, revoked_county_board_seq,
           revoke_board_seq)
         VALUES ($1, $2, $3, $4, $5, -7, $6, $6, now(), $7,
           CASE WHEN $8 THEN now() END, CASE WHEN $8 THEN $6::bigint END,
           CASE WHEN $8 THEN $6::bigint END)`,
        [
          bytesToB64u(bytes32(credentialId)),
          ELECTION,
          countyId,
          aliasN(n),
          Buffer.from(bytes32(credentialId)),
          seq,
          revoked ? 'revoked' : 'active',
          revoked,
        ],
      );
    }
    const summary = await computeReconcileSummary(
      pool,
      { id: 'aurora', kind: 'state', scope: ['pine', 'cedar'] },
      ELECTION,
    );
    assert.equal(summary.format, 'vs-reconcile-summary/v1');
    assert.equal(summary.tier, 'aurora');
    assert.deepEqual(
      summary.counties.map((c) => [c.snapshot.countyId, c.rosterAliases]),
      [
        ['pine', 2],
        ['cedar', 1],
      ],
    );
    for (const entry of summary.counties) {
      const alone = await computeReconcileSnapshot(
        pool,
        'aurora',
        ELECTION,
        entry.snapshot.countyId,
      );
      assert.deepEqual(snapshotDigest(entry.snapshot), snapshotDigest(alone));
      assert.equal(entry.snapshot.tier, 'aurora');
      assert.equal(entry.snapshot.asOf, summary.asOf);
      assert.deepEqual(
        await snapshotDigestWith(pool, ELECTION, entry.snapshot.countyId),
        snapshotDigest(alone),
      );
    }
    const empty = await computeReconcileSummary(
      pool,
      { id: 'pine', kind: 'county', scope: ['pine'] },
      'nothing-here',
    );
    assert.equal(empty.counties[0]!.snapshot.ballotCount, 0);
    assert.equal(empty.counties[0]!.rosterAliases, 0);
  });
});
