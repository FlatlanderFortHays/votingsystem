import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  b64uToBytes,
  bytesToHex,
  computeActiveSetHash,
  computeSubmissionSetHash,
  computeTotalsHash,
  selectActiveRefs,
  sha256,
  sortBallotRefs,
  totalsJsonHash,
  totalsToJson,
  utf8Encode,
  type BallotRef,
  type TotalsRow,
} from '../../src/ledger/index.js';

const E = 'demo-2026';
const C = 'pine';
const tcN = (n: number): Uint8Array => sha256(utf8Encode(`tc-${n}`));

const REFS: BallotRef[] = [
  { alias: 'BBBBBBBBBBBBBBBBBBBBBA', seq: 1, tc: tcN(3) },
  { alias: 'AAAAAAAAAAAAAAAAAAAAAA', seq: 2, tc: tcN(2) },
  { alias: 'AAAAAAAAAAAAAAAAAAAAAA', seq: 1, tc: tcN(1) },
  { alias: '_AAAAAAAAAAAAAAAAAAAAA', seq: 1, tc: tcN(4) },
  { alias: 'aAAAAAAAAAAAAAAAAAAAAA', seq: 1, tc: tcN(5) },
];
const SUBMISSIONS = '8b72f43956973679744a88148a0a798a1d5a69b1a4d73188d3a6eec5c5386e20';
const ACTIVE = '47a3d6c80fbcb6a0199261507a812927df0a366889cc7df509edcb5120ae42da';

const B = b64uToBytes('4vKuCmq8TnGohKlhxQBRX1jjC2qlgt2NtqZZReCNLXY', 32);
const B2 = b64uToBytes('akkyEPdJnNF_7LUQrgzqI6EQ6NW5AfisrdMJXHOjuRk', 32);
const ID = new Uint8Array(32);
const ROWS: TotalsRow[] = [
  { contestId: 'sheriff', optionId: 'skip', alpha: B, beta: B2, ballotCount: 2 },
  { contestId: 'president', optionId: 'cand-b', alpha: ID, beta: ID, ballotCount: 2 },
  { contestId: 'president', optionId: 'cand-a', alpha: B, beta: B, ballotCount: 2 },
];
const TOTALS = '89af9ac84308ba2595b429d782416ac3942ec6577a63de64a8e9bcd996f1522b';

// Deterministic shuffles (no Math.random: failures must be reproducible).
function shuffled<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let s = seed;
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) % 2147483648;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

describe('ballot set hashes', () => {
  test('vectors', () => {
    assert.equal(bytesToHex(computeSubmissionSetHash(E, C, REFS)), SUBMISSIONS);
    assert.equal(bytesToHex(computeActiveSetHash(E, C, REFS)), ACTIVE);
  });

  test('input order does not matter', () => {
    for (let seed = 1; seed <= 5; seed++) {
      const refs = shuffled(REFS, seed);
      assert.equal(bytesToHex(computeSubmissionSetHash(E, C, refs)), SUBMISSIONS);
      assert.equal(bytesToHex(computeActiveSetHash(E, C, refs)), ACTIVE);
    }
  });

  test('byte order sorting and active selection', () => {
    assert.deepEqual(
      sortBallotRefs(REFS).map((r) => `${r.alias[0]}${r.seq}`),
      ['A1', 'A2', 'B1', '_1', 'a1'],
    );
    const active = selectActiveRefs(REFS);
    assert.equal(active.length, 4);
    assert.deepEqual(active[0], REFS[1]);
    assert.equal(bytesToHex(computeActiveSetHash(E, C, active)), ACTIVE);
  });

  test('empty vectors', () => {
    assert.equal(
      bytesToHex(computeActiveSetHash(E, C, [])),
      'c9e64ebd24c1df864f10fa84cc83b1e2a0632f3ad337f470502e8e53ab5b87c5',
    );
    assert.equal(
      bytesToHex(computeSubmissionSetHash(E, C, [])),
      '09e729a0aff038a895a0fd3528aa0e7dcda33c71164d2882f7b27f54ef9ecffd',
    );
  });

  test('duplicate (alias, seq) and bad tc length throw', () => {
    const dup = [...REFS, { alias: 'AAAAAAAAAAAAAAAAAAAAAA', seq: 1, tc: tcN(9) }];
    assert.throws(() => computeSubmissionSetHash(E, C, dup));
    assert.throws(() => computeActiveSetHash(E, C, dup));
    assert.throws(() => sortBallotRefs([{ alias: 'x', seq: 1, tc: new Uint8Array(31) }]));
  });
});

describe('totals hash', () => {
  test('vector and JSON shape', () => {
    assert.equal(bytesToHex(computeTotalsHash(E, C, ROWS)), TOTALS);
    const json = totalsToJson(E, C, ROWS);
    assert.deepEqual(
      json.contests.map((c) => [c.contestId, c.options.map((o) => o.optionId)]),
      [
        ['president', ['cand-a', 'cand-b']],
        ['sheriff', ['skip']],
      ],
    );
    assert.equal(json.contests[0]?.options[1]?.alpha, 'A'.repeat(43));
  });

  test('empty totals vector', () => {
    assert.equal(
      bytesToHex(computeTotalsHash(E, C, [])),
      '04ff851179be08cac8cada19c18c4248e3fbf6d2447f357118b1996efbbacb28',
    );
  });

  test('row order does not matter', () => {
    for (let seed = 1; seed <= 5; seed++) {
      assert.equal(bytesToHex(computeTotalsHash(E, C, shuffled(ROWS, seed))), TOTALS);
    }
  });

  test('totalsJsonHash of totalsToJson equals computeTotalsHash (Phase 5b)', () => {
    assert.equal(bytesToHex(totalsJsonHash(totalsToJson(E, C, ROWS))), TOTALS);
    assert.equal(
      bytesToHex(totalsJsonHash(totalsToJson(E, C, []))),
      bytesToHex(computeTotalsHash(E, C, [])),
    );
    // A JSON round trip (as the count basis carries it) hashes the same.
    const json = JSON.parse(JSON.stringify(totalsToJson(E, C, ROWS))) as ReturnType<
      typeof totalsToJson
    >;
    assert.equal(bytesToHex(totalsJsonHash(json)), TOTALS);
    // Any change to the JSON changes the hash.
    const other = structuredClone(json);
    (other.contests[0]?.options[0] as { ballotCount: number }).ballotCount = 3;
    assert.notEqual(bytesToHex(totalsJsonHash(other)), TOTALS);
  });

  test('duplicate row and bad lengths throw', () => {
    assert.throws(() => computeTotalsHash(E, C, [...ROWS, { ...(ROWS[0] as TotalsRow) }]));
    assert.throws(() =>
      computeTotalsHash(E, C, [{ ...(ROWS[0] as TotalsRow), alpha: new Uint8Array(31) }]),
    );
  });
});
