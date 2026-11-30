import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  BASE_POINT,
  ciphertextFromJson,
  ciphertextToJson,
  combineJointKey,
  combineShares,
  computeDecryptionShare,
  decodePoint,
  decryptTally,
  encodePoint,
  encryptBallot,
  generateTrusteeKey,
  GROUP_ORDER,
  IDENTITY_POINT,
  mulBase,
  proveKeyPossession,
  randomScalar,
  recoverCount,
  sumCiphertexts,
  TallyError,
  verifyDecryptionShare,
  verifyTrusteePublicKey,
  type BallotStyleSpec,
  type Ciphertext,
  type CiphertextJson,
  type DecryptionShareJson,
  type TrusteeKeyPair,
  type TrusteePublicKeyJson,
} from '../../src/ballot/index.js';

const ELECTION = 'demo-2026';
const TRUSTEE_IDS = ['federal', 'aurora', 'borealis', 'pine', 'cedar', 'harbor'];
const PINE_STYLE: BallotStyleSpec = {
  styleId: 'pine',
  countyId: 'pine',
  contests: [
    { contestId: 'president', selections: 1, options: ['rivers', 'summit', 'meadow', 'skip'] },
    { contestId: 'governor-aurora', selections: 1, options: ['frost', 'glacier', 'skip'] },
    { contestId: 'sheriff-pine', selections: 1, options: ['spruce', 'bark', 'needle', 'skip'] },
  ],
};

function shuffle<T>(items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

function isTallyError(code: string) {
  return (e: unknown) => e instanceof TallyError && e.code === code;
}

const trustees: TrusteeKeyPair[] = TRUSTEE_IDS.map((id) => generateTrusteeKey(ELECTION, id));
const publicKeys: TrusteePublicKeyJson[] = trustees.map((t) => t.json);

describe('key ceremony', () => {
  test('every trustee key verifies', () => {
    for (const t of trustees) {
      assert.ok(verifyTrusteePublicKey(ELECTION, t.json), t.trusteeId);
      assert.equal(t.json.publicKey, encodePoint(mulBase(t.secret)));
    }
    assert.equal(verifyTrusteePublicKey('demo-2027', trustees[0]!.json), false);
    assert.equal(
      verifyTrusteePublicKey(ELECTION, { ...trustees[0]!.json, trusteeId: 'aurora' }),
      false,
    );
  });

  test('joint key is the sum of the trustee keys', () => {
    const K = combineJointKey(ELECTION, publicKeys);
    let expected = IDENTITY_POINT;
    for (const t of trustees) expected = expected.add(t.publicKey);
    assert.ok(K.equals(expected));
    const sSum = trustees.reduce((a, t) => (a + t.secret) % GROUP_ORDER, 0n);
    assert.ok(K.equals(mulBase(sSum)));
  });

  test("rogue key K_n = K' − Σ K_j is rejected without a valid PoK", () => {
    const attackerSecret = randomScalar();
    let others = IDENTITY_POINT;
    for (const t of trustees.slice(0, -1)) others = others.add(t.publicKey);
    const rogue = mulBase(attackerSecret).subtract(others);
    const last = trustees[trustees.length - 1]!;
    const copied: TrusteePublicKeyJson = {
      trusteeId: last.trusteeId,
      publicKey: encodePoint(rogue),
      pok: last.json.pok,
    };
    const random: TrusteePublicKeyJson = {
      trusteeId: last.trusteeId,
      publicKey: encodePoint(rogue),
      pok: proveKeyPossession(ELECTION, last.trusteeId, randomScalar()),
    };
    for (const forged of [copied, random]) {
      assert.equal(verifyTrusteePublicKey(ELECTION, forged), false);
      const keys = [...publicKeys.slice(0, -1), forged];
      assert.throws(() => combineJointKey(ELECTION, keys), isTallyError('invalid_pok'));
    }
  });

  test('identity and non-canonical public keys are rejected', () => {
    const t = trustees[0]!;
    assert.equal(verifyTrusteePublicKey(ELECTION, { ...t.json, publicKey: 'A'.repeat(43) }), false);
    assert.equal(
      verifyTrusteePublicKey(ELECTION, {
        ...t.json,
        publicKey: t.json.publicKey.slice(0, 42) + 'Z',
      }),
      false,
    );
  });

  test('duplicate trustee, duplicate key, empty list and identity sum throw', () => {
    assert.throws(() => combineJointKey(ELECTION, []), isTallyError('empty'));
    const dupTrustee = generateTrusteeKey(ELECTION, 'pine').json;
    assert.throws(
      () => combineJointKey(ELECTION, [...publicKeys, dupTrustee]),
      isTallyError('duplicate_trustee'),
    );
    const t = trustees[0]!;
    const sameKey: TrusteePublicKeyJson = {
      trusteeId: 'other',
      publicKey: t.json.publicKey,
      pok: proveKeyPossession(ELECTION, 'other', t.secret),
    };
    assert.throws(
      () => combineJointKey(ELECTION, [...publicKeys, sameKey]),
      isTallyError('duplicate_key'),
    );
    // K and −K, each with a valid PoK, sum to the identity.
    const s = randomScalar();
    const pos: TrusteePublicKeyJson = {
      trusteeId: 'pos',
      publicKey: encodePoint(mulBase(s)),
      pok: proveKeyPossession(ELECTION, 'pos', s),
    };
    const neg: TrusteePublicKeyJson = {
      trusteeId: 'neg',
      publicKey: encodePoint(mulBase(GROUP_ORDER - s)),
      pok: proveKeyPossession(ELECTION, 'neg', GROUP_ORDER - s),
    };
    assert.ok(verifyTrusteePublicKey(ELECTION, pos) && verifyTrusteePublicKey(ELECTION, neg));
    assert.throws(() => combineJointKey(ELECTION, [pos, neg]), isTallyError('identity_key'));
  });
});

describe('tally of 30 ballots', () => {
  const jointKey = combineJointKey(ELECTION, publicKeys);
  const counts = new Map<string, number>();
  const perOption = new Map<string, Ciphertext[]>();
  const key = (contestId: string, optionId: string) => `${contestId}/${optionId}`;
  for (const c of PINE_STYLE.contests) {
    for (const o of c.options) {
      counts.set(key(c.contestId, o), 0);
      perOption.set(key(c.contestId, o), []);
    }
  }
  for (let i = 0; i < 30; i++) {
    const choices: Record<string, string[]> = {};
    for (const c of PINE_STYLE.contests) {
      const o = c.options[Math.floor(Math.random() * c.options.length)]!;
      choices[c.contestId] = [o];
      counts.set(key(c.contestId, o), counts.get(key(c.contestId, o))! + 1);
    }
    const alias = `${String(i).padStart(21, 'A')}A`;
    const { ballot } = encryptBallot({
      electionId: ELECTION,
      jointKey,
      alias,
      style: PINE_STYLE,
      choices,
    });
    for (const contest of ballot.contests) {
      for (const sel of contest.selections) {
        perOption.get(key(contest.contestId, sel.optionId))!.push(ciphertextFromJson(sel));
      }
    }
  }
  const aggregates = new Map<string, CiphertextJson>();

  test('aggregates are byte-identical in 3 shuffled orders', () => {
    for (const [k, cts] of perOption) {
      const reference = ciphertextToJson(sumCiphertexts(cts));
      for (let round = 0; round < 3; round++) {
        assert.deepEqual(ciphertextToJson(sumCiphertexts(shuffle(cts))), reference);
      }
      aggregates.set(k, reference);
    }
    assert.equal(aggregates.size, 11);
  });

  const sharesFor = (contestId: string, optionId: string): DecryptionShareJson[] =>
    trustees.map((t) =>
      computeDecryptionShare({
        electionId: ELECTION,
        jointKey,
        trusteeId: t.trusteeId,
        secret: t.secret,
        countyId: 'pine',
        contestId,
        optionId,
        ciphertext: aggregates.get(key(contestId, optionId))!,
      }),
    );

  test('every share verifies and decryptTally recovers all 11 counts', () => {
    let total = 0;
    for (const c of PINE_STYLE.contests) {
      for (const o of c.options) {
        const ciphertext = aggregates.get(key(c.contestId, o))!;
        const shares = sharesFor(c.contestId, o);
        shares.forEach((share, i) => {
          assert.ok(
            verifyDecryptionShare({
              electionId: ELECTION,
              jointKey,
              trusteePublicKey: trustees[i]!.publicKey,
              ciphertext,
              share,
              expected: {
                trusteeId: trustees[i]!.trusteeId,
                countyId: 'pine',
                contestId: c.contestId,
                optionId: o,
              },
            }),
          );
        });
        const n = decryptTally({
          electionId: ELECTION,
          jointKey,
          trustees: publicKeys,
          ciphertext,
          shares: shuffle(shares),
          countyId: 'pine',
          contestId: c.contestId,
          optionId: o,
          maxCount: 30,
        });
        assert.equal(n, counts.get(key(c.contestId, o)), key(c.contestId, o));
        total += n;
      }
    }
    assert.equal(total, 90);
  });

  test('false, missing, extra and duplicate shares are rejected', () => {
    const contestId = 'president';
    const optionId = 'rivers';
    const ciphertext = aggregates.get(key(contestId, optionId))!;
    const shares = sharesFor(contestId, optionId);
    const run = (s: readonly DecryptionShareJson[], trusteeList = publicKeys) =>
      decryptTally({
        electionId: ELECTION,
        jointKey,
        trustees: trusteeList,
        ciphertext,
        shares: s,
        countyId: 'pine',
        contestId,
        optionId,
        maxCount: 30,
      });
    // False share D_i + G with the original proof.
    const falseShare: DecryptionShareJson = {
      ...shares[2]!,
      share: encodePoint(decodePoint(shares[2]!.share).add(BASE_POINT)),
    };
    assert.throws(
      () => run([...shares.slice(0, 2), falseShare, ...shares.slice(3)]),
      isTallyError('invalid_share'),
    );
    // A share labelled for another option.
    const relabelled: DecryptionShareJson = { ...shares[0]!, optionId: 'summit' };
    assert.throws(() => run([relabelled, ...shares.slice(1)]), isTallyError('invalid_share'));
    assert.throws(() => run(shares.slice(1)), isTallyError('missing_share'));
    const stranger = generateTrusteeKey(ELECTION, 'stranger');
    const extra = computeDecryptionShare({
      electionId: ELECTION,
      jointKey,
      trusteeId: 'stranger',
      secret: stranger.secret,
      countyId: 'pine',
      contestId,
      optionId,
      ciphertext,
    });
    assert.throws(() => run([...shares, extra]), isTallyError('extra_share'));
    assert.throws(() => run([...shares, shares[4]!]), isTallyError('extra_share'));
    // A trustee list that does not sum to the joint key is refused.
    assert.throws(() => run(shares, publicKeys.slice(0, -1)), isTallyError('invalid_share'));
    assert.equal(run(shares), counts.get(key(contestId, optionId)));
  });

  test('combineShares on an empty aggregate gives the identity', () => {
    const empty: Ciphertext = { alpha: IDENTITY_POINT, beta: IDENTITY_POINT };
    const zeros = trustees.map((t) => {
      const s = computeDecryptionShare({
        electionId: ELECTION,
        jointKey,
        trusteeId: t.trusteeId,
        secret: t.secret,
        countyId: 'pine',
        contestId: 'president',
        optionId: 'skip',
        ciphertext: ciphertextToJson(empty),
      });
      return decodePoint(s.share);
    });
    assert.ok(combineShares(empty, zeros).is0());
    assert.equal(recoverCount(combineShares(empty, zeros), 0), 0);
  });
});

describe('recoverCount', () => {
  test('t = 0, 1, 30 with maxCount 30', () => {
    for (const t of [0, 1, 30]) assert.equal(recoverCount(mulBase(BigInt(t)), 30), t);
  });

  test('t = 31 with maxCount 30 is count_not_found', () => {
    assert.throws(() => recoverCount(mulBase(31n), 30), isTallyError('count_not_found'));
  });

  test('t = 99_999 with maxCount 100_000 in under 10 s', () => {
    const start = performance.now();
    assert.equal(recoverCount(mulBase(99_999n), 100_000), 99_999);
    assert.ok(performance.now() - start < 10_000);
  });

  test('bad maxCount', () => {
    for (const bad of [-1, 1.5, 2 ** 32, Number.NaN]) {
      assert.throws(() => recoverCount(BASE_POINT, bad), isTallyError('bad_max_count'));
    }
  });
});
