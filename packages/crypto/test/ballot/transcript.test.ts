import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { bytesToHex } from '../../src/ledger/index.js';
import {
  encodeScalar,
  fiatShamirChallenge,
  IDENTITY_POINT,
  mulBase,
  transcriptBytes,
  type TranscriptInput,
} from '../../src/ballot/index.js';

const G = (k: number) => mulBase(BigInt(k));

const POK_INPUT: TranscriptInput = {
  tag: 'vs/pok/v1',
  electionId: 'demo-2026',
  jointKey: IDENTITY_POINT,
  context: ['federal'],
  statement: [G(2)],
  commitments: [G(3)],
};

const ZERO_ONE_INPUT: TranscriptInput = {
  tag: 'vs/01/v1',
  electionId: 'demo-2026',
  jointKey: G(7),
  context: ['pine', 'AAECAwQFBgcICQoLDA0ODw', 'sheriff', 'skip'],
  statement: [G(5), G(36)],
  commitments: [G(11), G(12), G(13), G(14)],
};

describe('Fiat–Shamir transcript', () => {
  test('pok transcript bytes and challenge vector', () => {
    assert.equal(
      bytesToHex(transcriptBytes(POK_INPUT)),
      '0000000876732f66732f76310000000976732f706f6b2f76310000000964656d6f2d32303236000000000000000000000000000000000000000000000000000000000000000000000001000000076665646572616c000000016a493210f7499cd17fecb510ae0cea23a110e8d5b901f8acadd3095c73a3b9190000000194741f5d5d52755ece4f23f044ee27d5d1ea1e2bd196b462166b16152a9d0259',
    );
    const c = fiatShamirChallenge(POK_INPUT);
    assert.equal(
      c,
      BigInt('1863429454745661019974558154170358521427441167274595934058095353453165522611'),
    );
    assert.equal(encodeScalar(c), 's65xS8svlZS-Y3w4Ty9L1sL0KXnoG2nDjE778uepHgQ');
  });

  test('0-or-1 challenge vector', () => {
    assert.equal(
      encodeScalar(fiatShamirChallenge(ZERO_ONE_INPUT)),
      'Uyu5wVveGyyfoXXzknBDmq0jVvH8ixCCRvqs-KxuCAQ',
    );
  });

  test('length prefixes prevent context ambiguity', () => {
    const a = fiatShamirChallenge({ ...POK_INPUT, context: ['ab', 'c'] });
    const b = fiatShamirChallenge({ ...POK_INPUT, context: ['a', 'bc'] });
    assert.notEqual(a, b);
  });

  test('moving a point between statement and commitments changes the challenge', () => {
    const base = fiatShamirChallenge({ ...POK_INPUT, statement: [G(2)], commitments: [G(3)] });
    const moved = fiatShamirChallenge({ ...POK_INPUT, statement: [G(2), G(3)], commitments: [] });
    const moved2 = fiatShamirChallenge({ ...POK_INPUT, statement: [], commitments: [G(2), G(3)] });
    assert.notEqual(base, moved);
    assert.notEqual(base, moved2);
    assert.notEqual(moved, moved2);
  });

  test('changing any single input changes the challenge', () => {
    const base = fiatShamirChallenge(ZERO_ONE_INPUT);
    const variants: TranscriptInput[] = [
      { ...ZERO_ONE_INPUT, tag: 'vs/sum/v1' },
      { ...ZERO_ONE_INPUT, electionId: 'demo-2027' },
      { ...ZERO_ONE_INPUT, jointKey: G(8) },
      { ...ZERO_ONE_INPUT, context: ['cedar', 'AAECAwQFBgcICQoLDA0ODw', 'sheriff', 'skip'] },
      { ...ZERO_ONE_INPUT, context: ['pine', 'AAECAwQFBgcICQoLDA0ODA', 'sheriff', 'skip'] },
      { ...ZERO_ONE_INPUT, context: ['pine', 'AAECAwQFBgcICQoLDA0ODw', 'mayor', 'skip'] },
      { ...ZERO_ONE_INPUT, context: ['pine', 'AAECAwQFBgcICQoLDA0ODw', 'sheriff', 'bark'] },
      { ...ZERO_ONE_INPUT, context: ['pine', 'AAECAwQFBgcICQoLDA0ODw', 'sheriff'] },
      { ...ZERO_ONE_INPUT, statement: [G(6), G(36)] },
      { ...ZERO_ONE_INPUT, statement: [G(5), G(37)] },
      { ...ZERO_ONE_INPUT, commitments: [G(11), G(12), G(13), G(15)] },
      { ...ZERO_ONE_INPUT, commitments: [G(12), G(11), G(13), G(14)] },
      { ...ZERO_ONE_INPUT, commitments: [G(11), G(12), G(13)] },
    ];
    const seen = new Set<bigint>([base]);
    for (const v of variants) {
      const c = fiatShamirChallenge(v);
      assert.ok(!seen.has(c), `variant collided: ${JSON.stringify(v.context)}`);
      seen.add(c);
    }
  });

  test('ill-formed strings are refused', () => {
    assert.throws(() => transcriptBytes({ ...POK_INPUT, context: ['\ud800'] }), RangeError);
  });
});
