import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { computeTrackingCode, equalBytes } from '../../src/ledger/index.js';
import {
  auditBallot,
  BallotError,
  encodePoint,
  encodeScalar,
  encryptBallot,
  encryptExp,
  mulBase,
  proveContestSum,
  proveZeroOne,
  randomScalar,
  scalarAdd,
  verifyEncryptedBallot,
  type BallotStyleSpec,
  type Ciphertext,
  type EncryptedBallotJson,
  type EncryptedContestJson,
} from '../../src/ballot/index.js';

const ELECTION = 'demo-2026';
const ALIAS = 'AAECAwQFBgcICQoLDA0ODw';
const OTHER_ALIAS = 'BBECAwQFBgcICQoLDA0ODw';

const PINE_STYLE: BallotStyleSpec = {
  styleId: 'pine',
  countyId: 'pine',
  contests: [
    { contestId: 'president', selections: 1, options: ['rivers', 'summit', 'meadow', 'skip'] },
    { contestId: 'governor-aurora', selections: 1, options: ['frost', 'glacier', 'skip'] },
    { contestId: 'sheriff-pine', selections: 1, options: ['spruce', 'bark', 'needle', 'skip'] },
  ],
};

const jointKey = mulBase(randomScalar());
const PARAMS = { electionId: ELECTION, jointKey, alias: ALIAS, style: PINE_STYLE };

function pick<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)] as T;
}

function randomChoices(style: BallotStyleSpec): Record<string, string[]> {
  return Object.fromEntries(style.contests.map((c) => [c.contestId, [pick(c.options)]]));
}

function encrypt(choices: Record<string, readonly string[]>, style: BallotStyleSpec = PINE_STYLE) {
  return encryptBallot({ electionId: ELECTION, jointKey, alias: ALIAS, style, choices });
}

function clone<T>(x: T): T {
  return JSON.parse(JSON.stringify(x)) as T;
}

// Builds one contest from raw plaintexts with the low-level API; a plaintext above 1 gets a 0-or-1
// proof produced as if it were 1. Used to construct malicious ballots.
function lowLevelContest(
  contestId: string,
  options: readonly string[],
  ms: readonly number[],
  limit: number,
): EncryptedContestJson {
  const ctx = { electionId: ELECTION, jointKey };
  const cts: Ciphertext[] = [];
  let rSum = 0n;
  const selections = options.map((optionId, i) => {
    const m = ms[i] as number;
    const r = randomScalar();
    const ct = encryptExp(jointKey, m, r);
    cts.push(ct);
    rSum = scalarAdd(rSum, r);
    const claim: 0 | 1 = m === 0 ? 0 : 1;
    return {
      optionId,
      alpha: encodePoint(ct.alpha),
      beta: encodePoint(ct.beta),
      proof01: proveZeroOne(
        ctx,
        { countyId: 'pine', alias: ALIAS, contestId, optionId },
        ct,
        claim,
        r,
      ),
    };
  });
  const sumProof = proveContestSum(
    ctx,
    { countyId: 'pine', alias: ALIAS, contestId, limit },
    cts,
    rSum,
  );
  return { contestId, selections, sumProof };
}

describe('encryptBallot / verifyEncryptedBallot', () => {
  test('every choice of every contest encrypts and verifies', () => {
    for (const contest of PINE_STYLE.contests) {
      for (const option of contest.options) {
        const choices = { ...randomChoices(PINE_STYLE), [contest.contestId]: [option] };
        const { ballot, secrets } = encrypt(choices);
        assert.deepEqual(verifyEncryptedBallot(ballot, PARAMS), { ok: true });
        const sc = secrets.contests.find((c) => c.contestId === contest.contestId);
        assert.deepEqual(
          sc?.selections.filter((s) => s.m === 1).map((s) => s.optionId),
          [option],
        );
      }
    }
  });

  test('random full ballot: shape, tracking code and JSON round trip', () => {
    const choices = randomChoices(PINE_STYLE);
    const { ballot, secrets, trackingCode } = encrypt(choices);
    assert.equal(ballot.electionId, ELECTION);
    assert.equal(ballot.countyId, 'pine');
    assert.equal(ballot.styleId, 'pine');
    assert.deepEqual(
      ballot.contests.map((c) => [c.contestId, c.selections.map((s) => s.optionId)]),
      PINE_STYLE.contests.map((c) => [c.contestId, c.options]),
    );
    assert.equal(secrets.contests.length, 3);
    assert.ok(equalBytes(trackingCode, computeTrackingCode(ballot)));
    const copy = clone(ballot);
    assert.deepEqual(verifyEncryptedBallot(copy, PARAMS), { ok: true });
    assert.ok(equalBytes(computeTrackingCode(copy), trackingCode));
  });

  test('fresh randomness: two encryptions of the same choices differ', () => {
    const choices = randomChoices(PINE_STYLE);
    const a = encrypt(choices);
    const b = encrypt(choices);
    assert.ok(!equalBytes(a.trackingCode, b.trackingCode));
  });

  test('general L: a 2-of-4 contest', () => {
    const style: BallotStyleSpec = {
      styleId: 'pine',
      countyId: 'pine',
      contests: [{ contestId: 'board', selections: 2, options: ['a', 'b', 'c', 'd'] }],
    };
    const { ballot } = encrypt({ board: ['b', 'd'] }, style);
    assert.deepEqual(verifyEncryptedBallot(ballot, { ...PARAMS, style }), { ok: true });
  });

  describe('rejections', () => {
    const { ballot } = encrypt(randomChoices(PINE_STYLE));

    test('other electionId / countyId / styleId', () => {
      assert.equal(
        verifyEncryptedBallot({ ...clone(ballot), electionId: 'demo-2027' }, PARAMS).ok,
        false,
      );
      assert.deepEqual(verifyEncryptedBallot(ballot, { ...PARAMS, electionId: 'demo-2027' }), {
        ok: false,
        reason: 'election_mismatch',
        contestId: null,
        optionId: null,
      });
      const county = verifyEncryptedBallot({ ...clone(ballot), countyId: 'cedar' }, PARAMS);
      assert.equal(county.ok === false && county.reason, 'county_mismatch');
      const style = verifyEncryptedBallot({ ...clone(ballot), styleId: 'cedar' }, PARAMS);
      assert.equal(style.ok === false && style.reason, 'style_mismatch');
    });

    test('missing, extra and reordered contests; reordered options', () => {
      const reason = (b: EncryptedBallotJson) => {
        const r = verifyEncryptedBallot(b, PARAMS);
        return r.ok ? 'ok' : r.reason;
      };
      const missing = clone(ballot);
      missing.contests.pop();
      assert.equal(reason(missing), 'style_mismatch');
      const extra = clone(ballot);
      extra.contests.push(clone(ballot.contests[0]!));
      assert.equal(reason(extra), 'style_mismatch');
      const reorderedContests = clone(ballot);
      reorderedContests.contests.reverse();
      assert.equal(reason(reorderedContests), 'style_mismatch');
      const reorderedOptions = clone(ballot);
      reorderedOptions.contests[0]!.selections.reverse();
      assert.equal(reason(reorderedOptions), 'style_mismatch');
      const missingOption = clone(ballot);
      missingOption.contests[1]!.selections.pop();
      assert.equal(reason(missingOption), 'style_mismatch');
    });

    test('identity alpha', () => {
      const b = clone(ballot);
      b.contests[1]!.selections[2]!.alpha = 'A'.repeat(43);
      assert.deepEqual(verifyEncryptedBallot(b, PARAMS), {
        ok: false,
        reason: 'identity_alpha',
        contestId: 'governor-aurora',
        optionId: 'skip',
      });
    });

    test('non-canonical fields are encoding errors', () => {
      const tamper = (f: (b: EncryptedBallotJson) => void) => {
        const b = clone(ballot);
        f(b);
        const r = verifyEncryptedBallot(b, PARAMS);
        return r.ok ? 'ok' : r.reason;
      };
      const nonCanonical = (s: string) => s.slice(0, 42) + 'Z'; // nonzero leftover bits
      assert.equal(
        tamper(
          (b) =>
            (b.contests[0]!.selections[0]!.alpha = nonCanonical(
              b.contests[0]!.selections[0]!.alpha,
            )),
        ),
        'encoding',
      );
      assert.equal(
        tamper(
          (b) =>
            (b.contests[0]!.selections[1]!.beta = nonCanonical(b.contests[0]!.selections[1]!.beta)),
        ),
        'encoding',
      );
      assert.equal(
        tamper(
          (b) =>
            (b.contests[2]!.selections[0]!.proof01.c1 = nonCanonical(
              b.contests[2]!.selections[0]!.proof01.c1,
            )),
        ),
        'encoding',
      );
      assert.equal(
        tamper((b) => (b.contests[2]!.sumProof.z = nonCanonical(b.contests[2]!.sumProof.z))),
        'encoding',
      );
      // A scalar >= l (here l itself) is a second spelling of a smaller value.
      assert.equal(
        tamper(
          (b) =>
            (b.contests[0]!.selections[0]!.proof01.z0 =
              '7dP1XBpjEljWnPei3vneFAAAAAAAAAAAAAAAAAAAABA'),
        ),
        'encoding',
      );
      assert.equal(
        tamper(
          (b) =>
            (b.contests[0]!.selections[0]!.alpha = '_________________________________________38'),
        ),
        'encoding',
      );
    });

    test('malformed input never throws', () => {
      const r1 = verifyEncryptedBallot(null as unknown as EncryptedBallotJson, PARAMS);
      assert.equal(r1.ok, false);
      const b = clone(ballot) as unknown as { contests: { sumProof?: unknown }[] };
      delete b.contests[0]!.sumProof;
      const r2 = verifyEncryptedBallot(b as unknown as EncryptedBallotJson, PARAMS);
      assert.equal(r2.ok === false && r2.reason, 'encoding');
    });

    test('overvote: an encryption of 2 is caught by the 0-or-1 proof', () => {
      const b = clone(ballot);
      // "summit" encrypts 2, its 0-or-1 proof is produced as if m = 1.
      b.contests[0] = lowLevelContest(
        'president',
        PINE_STYLE.contests[0]!.options,
        [0, 2, 0, 0],
        1,
      );
      assert.deepEqual(verifyEncryptedBallot(b, PARAMS), {
        ok: false,
        reason: 'proof01_invalid',
        contestId: 'president',
        optionId: 'summit',
      });
    });

    test('"5 votes" for one candidate is caught', () => {
      const b = clone(ballot);
      b.contests[2] = lowLevelContest(
        'sheriff-pine',
        PINE_STYLE.contests[2]!.options,
        [5, 0, 0, 0],
        1,
      );
      const r = verifyEncryptedBallot(b, PARAMS);
      assert.equal(r.ok === false && r.reason, 'proof01_invalid');
    });

    test('two selections in an L = 1 contest fail the sum proof', () => {
      const b = clone(ballot);
      b.contests[1] = lowLevelContest(
        'governor-aurora',
        PINE_STYLE.contests[1]!.options,
        [1, 1, 0],
        1,
      );
      assert.deepEqual(verifyEncryptedBallot(b, PARAMS), {
        ok: false,
        reason: 'sum_proof_invalid',
        contestId: 'governor-aurora',
        optionId: null,
      });
    });

    test('zero selections fail the sum proof', () => {
      const b = clone(ballot);
      b.contests[1] = lowLevelContest(
        'governor-aurora',
        PINE_STYLE.contests[1]!.options,
        [0, 0, 0],
        1,
      );
      const r = verifyEncryptedBallot(b, PARAMS);
      assert.equal(r.ok === false && r.reason, 'sum_proof_invalid');
    });

    test('ballot copying: verifying under a different alias or key fails', () => {
      const r = verifyEncryptedBallot(ballot, { ...PARAMS, alias: OTHER_ALIAS });
      assert.equal(r.ok === false && r.reason, 'proof01_invalid');
      const k = verifyEncryptedBallot(ballot, { ...PARAMS, jointKey: mulBase(randomScalar()) });
      assert.equal(k.ok === false && k.reason, 'proof01_invalid');
    });

    test('a swapped selection (copied from another ballot) fails', () => {
      const other = encrypt(randomChoices(PINE_STYLE)).ballot;
      const b = clone(ballot);
      b.contests[0]!.selections[0] = clone(other.contests[0]!.selections[0]!);
      const r = verifyEncryptedBallot(b, PARAMS);
      assert.equal(r.ok, false);
    });
  });

  test('encryptBallot rejects invalid choices with BallotError', () => {
    const base = randomChoices(PINE_STYLE);
    assert.throws(() => encrypt({ ...base, president: ['nobody'] }), BallotError);
    assert.throws(() => encrypt({ ...base, president: ['rivers', 'summit'] }), BallotError);
    assert.throws(() => encrypt({ ...base, president: ['rivers', 'rivers'] }), BallotError);
    assert.throws(() => encrypt({ ...base, president: [] }), BallotError);
    const missing: Record<string, string[]> = { ...base };
    delete missing['sheriff-pine'];
    assert.throws(() => encrypt(missing), BallotError);
    assert.throws(() => encrypt({ ...base, 'sheriff-cedar': ['timber'] }), BallotError);
    assert.throws(
      () =>
        encryptBallot({
          electionId: ELECTION,
          jointKey: mulBase(0n),
          alias: ALIAS,
          style: PINE_STYLE,
          choices: base,
        }),
      BallotError,
    );
  });
});

describe('Benaloh audit', () => {
  const AUDIT_PARAMS = { electionId: ELECTION, jointKey, style: PINE_STYLE };

  test('returns the choices and the tracking code', () => {
    const choices = randomChoices(PINE_STYLE);
    const { ballot, secrets, trackingCode } = encrypt(choices);
    const result = auditBallot(ballot, secrets, AUDIT_PARAMS);
    assert.ok(result.ok);
    assert.deepEqual(result.choices, choices);
    assert.ok(equalBytes(result.trackingCode, trackingCode));
    // Survives the JSON round trip a second device would see.
    const again = auditBallot(clone(ballot), clone(secrets), AUDIT_PARAMS);
    assert.ok(again.ok);
  });

  test('wrong r -> ciphertext_mismatch', () => {
    const { ballot, secrets } = encrypt(randomChoices(PINE_STYLE));
    const s = clone(secrets);
    s.contests[1]!.selections[0]!.r = encodeScalar(randomScalar());
    assert.deepEqual(auditBallot(ballot, s, AUDIT_PARAMS), {
      ok: false,
      reason: 'ciphertext_mismatch',
      contestId: 'governor-aurora',
      optionId: 'frost',
    });
  });

  test('m flipped -> ciphertext_mismatch', () => {
    const { ballot, secrets } = encrypt(randomChoices(PINE_STYLE));
    const s = clone(secrets);
    const sel = s.contests[2]!.selections[3]!;
    sel.m = sel.m === 1 ? 0 : 1;
    const r = auditBallot(ballot, s, AUDIT_PARAMS);
    assert.equal(r.ok === false && r.reason, 'ciphertext_mismatch');
  });

  test('m = 2 -> invalid_plaintext', () => {
    const { ballot, secrets } = encrypt(randomChoices(PINE_STYLE));
    const s = clone(secrets) as unknown as { contests: { selections: { m: number }[] }[] };
    s.contests[0]!.selections[1]!.m = 2;
    const r = auditBallot(ballot, s as unknown as typeof secrets, AUDIT_PARAMS);
    assert.deepEqual(r, {
      ok: false,
      reason: 'invalid_plaintext',
      contestId: 'president',
      optionId: 'summit',
    });
  });

  test('malformed r -> encoding; mismatched shapes -> style_mismatch', () => {
    const { ballot, secrets } = encrypt(randomChoices(PINE_STYLE));
    const s = clone(secrets);
    s.contests[0]!.selections[0]!.r = '7dP1XBpjEljWnPei3vneFAAAAAAAAAAAAAAAAAAAABA';
    const r = auditBallot(ballot, s, AUDIT_PARAMS);
    assert.equal(r.ok === false && r.reason, 'encoding');
    const short = clone(secrets);
    short.contests.pop();
    const r2 = auditBallot(ballot, short, AUDIT_PARAMS);
    assert.equal(r2.ok === false && r2.reason, 'style_mismatch');
    const r3 = auditBallot(ballot, { ...clone(secrets), countyId: 'cedar' }, AUDIT_PARAMS);
    assert.equal(r3.ok === false && r3.reason, 'style_mismatch');
  });

  test('electionId or styleId differing in ballot or secrets -> style_mismatch', () => {
    // Shapes and ciphertexts all match, so only the id comparisons can reject these.
    const { ballot, secrets } = encrypt(randomChoices(PINE_STYLE));
    assert.ok(auditBallot(ballot, secrets, AUDIT_PARAMS).ok);
    const cases = [
      [{ ...clone(ballot), electionId: 'demo-2027' }, secrets],
      [ballot, { ...clone(secrets), electionId: 'demo-2027' }],
      [{ ...clone(ballot), styleId: 'cedar' }, secrets],
      [ballot, { ...clone(secrets), styleId: 'cedar' }],
    ] as const;
    for (const [b, s] of cases) {
      const r = auditBallot(b, s, AUDIT_PARAMS);
      assert.deepEqual(r, { ok: false, reason: 'style_mismatch', contestId: null, optionId: null });
    }
  });

  test('a cheating device (encrypted a different choice than it reveals) is caught', () => {
    // The voter picked rivers; the device encrypted summit and reveals secrets claiming rivers.
    const honest = { ...randomChoices(PINE_STYLE), president: ['rivers'] };
    const cast = encrypt({ ...honest, president: ['summit'] });
    const claimed = clone(cast.secrets);
    for (const sel of claimed.contests[0]!.selections) sel.m = sel.optionId === 'rivers' ? 1 : 0;
    const r = auditBallot(cast.ballot, claimed, AUDIT_PARAMS);
    assert.equal(r.ok === false && r.reason, 'ciphertext_mismatch');
    // And an honest reveal shows the voter what was really encrypted.
    const truth = auditBallot(cast.ballot, cast.secrets, AUDIT_PARAMS);
    assert.ok(truth.ok);
    assert.deepEqual(truth.choices.president, ['summit']);
  });

  test('selection count is checked', () => {
    const b: EncryptedBallotJson = encrypt(randomChoices(PINE_STYLE)).ballot;
    // Low-level contest with two 1s: audit reveals it even though each ciphertext matches.
    const options = PINE_STYLE.contests[0]!.options;
    const rs = options.map(() => randomScalar());
    const ms = [1, 1, 0, 0] as const;
    b.contests[0] = {
      contestId: 'president',
      selections: options.map((optionId, i) => {
        const ct = encryptExp(jointKey, ms[i]!, rs[i]!);
        return {
          optionId,
          alpha: encodePoint(ct.alpha),
          beta: encodePoint(ct.beta),
          proof01: b.contests[0]!.selections[i]!.proof01,
        };
      }),
      sumProof: b.contests[0]!.sumProof,
    };
    const secrets = {
      electionId: ELECTION,
      countyId: 'pine',
      styleId: 'pine',
      contests: b.contests.map((c, ci) => ({
        contestId: c.contestId,
        selections: c.selections.map((s, i) => ({
          optionId: s.optionId,
          m: ci === 0 ? ms[i]! : (0 as 0 | 1),
          r: ci === 0 ? encodeScalar(rs[i]!) : encodeScalar(1n),
        })),
      })),
    };
    const r = auditBallot(b, secrets, AUDIT_PARAMS);
    assert.deepEqual(r, {
      ok: false,
      reason: 'selection_count',
      contestId: 'president',
      optionId: null,
    });
  });
});
