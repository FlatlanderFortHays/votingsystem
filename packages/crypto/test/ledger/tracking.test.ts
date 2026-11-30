import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  bytesToB64u,
  bytesToHex,
  computeTrackingCode,
  EncodingError,
  formatTrackingCode,
  parseTrackingCode,
  randomBytes,
} from '../../src/ledger/index.js';

const B = '4vKuCmq8TnGohKlhxQBRX1jjC2qlgt2NtqZZReCNLXY';
const SAMPLE_BALLOT = {
  electionId: 'demo-2026',
  countyId: 'pine',
  styleId: 'pine',
  contests: [
    {
      contestId: 'sheriff',
      selections: [
        {
          optionId: 'skip',
          alpha: B,
          beta: B,
          proof01: { a0: 'A', b0: 'A', a1: 'A', b1: 'A', c0: 'A', c1: 'A', z0: 'A', z1: 'A' },
        },
      ],
      sumProof: { a: 'A', b: 'A', z: 'A' },
    },
  ],
};
const SAMPLE_DISPLAY = '0R62-C1H4-VQ9Y-VZF4-03T5-DV1R-ATSJ-D3A2-4YAT-9EVV-WQTT-F1PG-PE70';

describe('tracking code', () => {
  test('sample ballot vector', () => {
    const tc = computeTrackingCode(SAMPLE_BALLOT);
    assert.equal(
      bytesToHex(tc),
      '060c260624ddd3edfde400f456ec3856b3268d422795a4bb7be5f5a786d0b38e',
    );
    assert.equal(bytesToB64u(tc), 'BgwmBiTd0-395AD0Vuw4VrMmjUInlaS7e-X1p4bQs44');
    assert.equal(formatTrackingCode(tc), SAMPLE_DISPLAY);
    assert.deepEqual(parseTrackingCode(SAMPLE_DISPLAY), tc);
  });

  test('zero and all-ones display vectors', () => {
    assert.equal(
      formatTrackingCode(new Uint8Array(32)),
      '0000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0000',
    );
    assert.equal(
      formatTrackingCode(new Uint8Array(32).fill(0xff)),
      'ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZG',
    );
  });

  test('groups returns a prefix', () => {
    const tc = computeTrackingCode(SAMPLE_BALLOT);
    assert.equal(formatTrackingCode(tc, 1), '0R62');
    assert.equal(formatTrackingCode(tc, 3), '0R62-C1H4-VQ9Y');
    assert.equal(formatTrackingCode(tc, 13), SAMPLE_DISPLAY);
    assert.throws(() => formatTrackingCode(tc, 0), RangeError);
    assert.throws(() => formatTrackingCode(tc, 14), RangeError);
    assert.throws(() => formatTrackingCode(new Uint8Array(31)), EncodingError);
  });

  test('parse round trip on 100 random codes', () => {
    for (let i = 0; i < 100; i++) {
      const tc = randomBytes(32);
      assert.deepEqual(parseTrackingCode(formatTrackingCode(tc)), tc);
    }
  });

  test('parse tolerates case, spaces and look-alike letters', () => {
    const tc = computeTrackingCode(SAMPLE_BALLOT);
    assert.deepEqual(parseTrackingCode(SAMPLE_DISPLAY.toLowerCase()), tc);
    assert.deepEqual(parseTrackingCode(SAMPLE_DISPLAY.replace(/-/g, ' ')), tc);
    assert.deepEqual(parseTrackingCode(`  ${SAMPLE_DISPLAY.replace(/-/g, '')}\n`), tc);
    // O -> 0, I/L -> 1
    assert.deepEqual(parseTrackingCode(SAMPLE_DISPLAY.replace(/0/g, 'O').replace(/1/g, 'l')), tc);
    assert.deepEqual(parseTrackingCode(SAMPLE_DISPLAY.replace(/1/g, 'I')), tc);
  });

  test('rejections', () => {
    const compact = SAMPLE_DISPLAY.replace(/-/g, '');
    assert.throws(() => parseTrackingCode(compact.slice(0, 51)), EncodingError);
    assert.throws(() => parseTrackingCode(`${compact}0`), EncodingError);
    assert.throws(() => parseTrackingCode(`U${compact.slice(1)}`), EncodingError);
    assert.throws(() => parseTrackingCode(`${compact.slice(0, 51)}1`), EncodingError);
    assert.throws(() => parseTrackingCode(''), EncodingError);
  });
});
