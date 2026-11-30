// Pins which values each prover and verifier feeds into its Fiat–Shamir transcript (DESIGN 8.1).
// Dropping the statement, a context id or the joint key from a transcript is the "weak Fiat–Shamir"
// flaw that broke Helios; the ordinary accept/reject tests cannot see it, because changing such a
// value usually breaks the verification equations too. Two layers:
//   1. Known-answer vectors from a seeded rng: any change to a transcript changes the proof bytes.
//   2. Each challenge is recomputed here from the full TranscriptInput and checked against the proof.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { concatBytes, lpUtf8, sha512, u32be } from '../../src/ledger/index.js';
import {
  decodePoint,
  decodeScalar,
  encodePoint,
  encryptExp,
  fiatShamirChallenge,
  IDENTITY_POINT,
  mul,
  mulBase,
  proveContestSum,
  proveDecryptionShare,
  proveKeyPossession,
  proveZeroOne,
  randomScalar,
  scalarAdd,
  verifyContestSum,
  verifyDecryptionShareProof,
  verifyKeyPossession,
  verifyZeroOne,
  type Ciphertext,
  type Rng,
} from '../../src/ballot/index.js';

const ELECTION = 'demo-2026';
const ALIAS = 'AAECAwQFBgcICQoLDA0ODw';

// Deterministic byte stream: SHA-512(lp(seed) || u32be(counter)) blocks. Test use only.
function seededRng(seed: string): Rng {
  let counter = 0;
  return (length) => {
    const out = new Uint8Array(length);
    for (let off = 0; off < length; off += 64) {
      const block = sha512(concatBytes(lpUtf8(seed), u32be(counter++)));
      out.set(block.subarray(0, Math.min(64, length - off)), off);
    }
    return out;
  };
}

describe('proof known-answer vectors (seeded rng)', () => {
  const K = mulBase(randomScalar(seededRng('kat/joint')));
  const ctx = { electionId: ELECTION, jointKey: K };
  const r0 = randomScalar(seededRng('kat/r0'));
  const r1 = randomScalar(seededRng('kat/r1'));
  const ct0 = encryptExp(K, 0, r0);
  const ct1 = encryptExp(K, 1, r1);
  const sel = { countyId: 'pine', alias: ALIAS, contestId: 'president', optionId: 'rivers' };
  const contest = { countyId: 'pine', alias: ALIAS, contestId: 'president', limit: 1 };
  const trusteeSecret = randomScalar(seededRng('kat/trustee'));
  const shareBind = {
    trusteeId: 'pine',
    countyId: 'pine',
    contestId: 'president',
    optionId: 'rivers',
  };

  test('inputs', () => {
    assert.equal(encodePoint(K), 'OIWGr1nZfk9YFAeSpzc343944JUlXq0cXPG6pUjQen0');
    assert.deepEqual(
      { alpha: encodePoint(ct1.alpha), beta: encodePoint(ct1.beta) },
      {
        alpha: 'lg29EOUCtzd3SMHkKLyi26ksni5B_0bMk7E0cVp6r3k',
        beta: 'Jp8MQYxhhhtmvTndPW4TbkoB8ISU17Fd2MfeN6ADyiY',
      },
    );
  });

  test('proveZeroOne, m = 0 and m = 1', () => {
    const p0 = proveZeroOne(ctx, sel, ct0, 0, r0, seededRng('kat/01/0'));
    assert.deepEqual(p0, {
      a0: '4JNMUxi3Iif7lIGnFrY17esY07E8BJjur3MFO_xVflE',
      b0: 'mINDiErtJ0ZjKXHU2O9-qblbVJPqw2GwwvedcpAqAn0',
      a1: 'WrNhMDmWk0-0TEBp-HP5I4WQEnGN_IehQUXaEYr9RyQ',
      b1: '9kB7piyz49ignShn7hNqObkpNHt3eIbFBCvj33bQOyI',
      c0: 'diJKswXYee73ZNPuhZmLhRMAxad8zgEyyZP6uU1nCgA',
      c1: '0EBS2lXMGwn9vtLc_cQruuVNpM9NCm43AX87-l5hdAA',
      z0: 'W4QCl16Joc_vBu9E8Zkthgxma7F8tlXtkwZiFoaTwAs',
      z1: 'c7NQMMmT7I8lh3_T99pwId8VagQWqAYmud0HJVCXbAM',
    });
    assert.ok(verifyZeroOne(ctx, sel, ct0, p0));
    const p1 = proveZeroOne(ctx, sel, ct1, 1, r1, seededRng('kat/01/1'));
    assert.deepEqual(p1, {
      a0: 'AN0AW6unDWJeesSjn7OKBQ9Spj_cgYWHrTnTOF_54QI',
      b0: 'cPiSb0HEupS1NmHlebnHq9fugjtFNWuW4xieEADdTAM',
      a1: 'FvBwRjsvuwU4V5W0Z0EnzhtkTiQubkT4fn7clNllLnM',
      b1: '-qbaaUUccHpo1Rkmo_pD0CVpwu-xVQsqaqfG4f206jk',
      c0: 's8jnQ-JplvRpKgw4sNSe5OmpvmFw5lBvUi-QTQxZlQA',
      c1: 'pNI6PeJc1L7VP0I8zXJOmippdroECdBg5wM2m-BSxAE',
      z0: '8COCXhcQ9ED_Q8N1WlvJVP0TGbqS85zFjY91oufQjwU',
      z1: 'qgmyOCFmkVS_PkvpowvXbWScgF1MRYsESfU3gA4EJAM',
    });
    assert.ok(verifyZeroOne(ctx, sel, ct1, p1));
  });

  test('proveContestSum', () => {
    const p = proveContestSum(ctx, contest, [ct0, ct1], scalarAdd(r0, r1), seededRng('kat/sum'));
    assert.deepEqual(p, {
      a: '_krvxiSiyiC6b28OooddufHuaz6JqpCWaE4TnHJPmgI',
      b: 'pHcHA7HxKXFJfbW2ky_GDp0praryIVuVZItT_viV2Vg',
      z: 'lAI9QvyI-FoMCGotB0y2_gPG1BcCQzUR6mqSOXJwFg8',
    });
    assert.ok(verifyContestSum(ctx, contest, [ct0, ct1], p));
  });

  test('proveKeyPossession', () => {
    const p = proveKeyPossession(ELECTION, 'pine', trusteeSecret, seededRng('kat/pok'));
    assert.deepEqual(p, {
      a: 'RnBOw1b2a82hdhyfjKKp6jIDrkTVlZZ2EFdKAZOOckU',
      z: 'oN2DcRZxn3NclQsKcn5oP9-aMppB5Aow20Ttt_Uj5AY',
    });
    assert.ok(verifyKeyPossession(ELECTION, 'pine', mulBase(trusteeSecret), p));
  });

  test('proveDecryptionShare', () => {
    const share = mul(ct1.alpha, trusteeSecret);
    assert.equal(encodePoint(share), 'PNLfwETZbsmjdQGITogq8GhRppoCl5vTBiPPMDZiQ1A');
    const p = proveDecryptionShare(ctx, shareBind, ct1, trusteeSecret, share, seededRng('kat/dec'));
    assert.deepEqual(p, {
      a: 'gCSPBnPRlQNvYCKHq2_8NTTAnufvqM0906t6dbwpWCw',
      b: 'sk5BVPR5P_g3oJ8cJ-bNVpnhMqF5aMqTI-bR1VTqsns',
      z: 'E4kW-Q0JAROxjbMx-QTebm-XJLa8Q1gon5mI4xbNjgI',
    });
    assert.ok(verifyDecryptionShareProof(ctx, shareBind, ct1, mulBase(trusteeSecret), share, p));
  });
});

describe('each challenge covers the full transcript', () => {
  const K = mulBase(randomScalar());
  const ctx = { electionId: ELECTION, jointKey: K };

  test('vs/01/v1: c0 + c1 = H(election, K, county, alias, contest, option, α, β, A0, B0, A1, B1)', () => {
    const sel = { countyId: 'pine', alias: ALIAS, contestId: 'president', optionId: 'rivers' };
    for (const m of [0, 1] as const) {
      const r = randomScalar();
      const ct = encryptExp(K, m, r);
      const p = proveZeroOne(ctx, sel, ct, m, r);
      const expected = fiatShamirChallenge({
        tag: 'vs/01/v1',
        electionId: ELECTION,
        jointKey: K,
        context: ['pine', ALIAS, 'president', 'rivers'],
        statement: [ct.alpha, ct.beta],
        commitments: [p.a0, p.b0, p.a1, p.b1].map(decodePoint),
      });
      assert.equal(scalarAdd(decodeScalar(p.c0), decodeScalar(p.c1)), expected, `m = ${m}`);
    }
  });

  test('vs/sum/v1: c = H(election, K, county, alias, contest, String(L), Σα, Σβ, A, B)', () => {
    const rs = [randomScalar(), randomScalar(), randomScalar()];
    const cts = [0, 1, 1].map((m, i) => encryptExp(K, m, rs[i]!));
    const rSum = rs.reduce((a, b) => scalarAdd(a, b), 0n);
    const bind = { countyId: 'pine', alias: ALIAS, contestId: 'council', limit: 2 };
    const p = proveContestSum(ctx, bind, cts, rSum);
    const total: Ciphertext = {
      alpha: cts.reduce((acc, ct) => acc.add(ct.alpha), IDENTITY_POINT),
      beta: cts.reduce((acc, ct) => acc.add(ct.beta), IDENTITY_POINT),
    };
    const A = decodePoint(p.a);
    const c = fiatShamirChallenge({
      tag: 'vs/sum/v1',
      electionId: ELECTION,
      jointKey: K,
      context: ['pine', ALIAS, 'council', '2'],
      statement: [total.alpha, total.beta],
      commitments: [A, decodePoint(p.b)],
    });
    // Σα ≠ identity, so z·G = A + c·Σα holds for exactly one c.
    assert.ok(mulBase(decodeScalar(p.z)).equals(A.add(mul(total.alpha, c))));
  });

  test('vs/pok/v1: c = H(election, identity, trusteeId, K_i, A)', () => {
    const s = randomScalar();
    const Ki = mulBase(s);
    const p = proveKeyPossession(ELECTION, 'pine', s);
    const A = decodePoint(p.a);
    const c = fiatShamirChallenge({
      tag: 'vs/pok/v1',
      electionId: ELECTION,
      jointKey: IDENTITY_POINT,
      context: ['pine'],
      statement: [Ki],
      commitments: [A],
    });
    assert.ok(mulBase(decodeScalar(p.z)).equals(A.add(mul(Ki, c))));
  });

  test('vs/dec/v1: c = H(election, K, trustee, county, contest, option, K_i, α, β, D, a, b)', () => {
    const s = randomScalar();
    const Ki = mulBase(s);
    const ct = encryptExp(K, 3, randomScalar());
    const D = mul(ct.alpha, s);
    const bind = { trusteeId: 'aurora', countyId: 'pine', contestId: 'president', optionId: 'x' };
    const p = proveDecryptionShare(ctx, bind, ct, s, D);
    const a = decodePoint(p.a);
    const c = fiatShamirChallenge({
      tag: 'vs/dec/v1',
      electionId: ELECTION,
      jointKey: K,
      context: ['aurora', 'pine', 'president', 'x'],
      statement: [Ki, ct.alpha, ct.beta, D],
      commitments: [a, decodePoint(p.b)],
    });
    assert.ok(mulBase(decodeScalar(p.z)).equals(a.add(mul(Ki, c))));
  });
});
