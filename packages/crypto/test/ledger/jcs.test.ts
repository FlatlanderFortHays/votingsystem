import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  bytesToHex,
  canonicalize,
  canonicalizeToBytes,
  JcsError,
  sha256,
} from '../../src/ledger/index.js';

// Non-ASCII and control characters are built from code points so the formatter cannot turn
// them into invisible literal characters.
const ch = (cp: number): string => String.fromCodePoint(cp);
const EURO = ch(0x20ac);
const DALET = ch(0xfb33);
const GRIN = ch(0x1f600);
const C80 = ch(0x80);
const O_UML = ch(0xf6);
const DEL = ch(0x7f);
const LS = ch(0x2028);
const BS = '\\'; // one backslash
const Q = '"';

const vectors: { name: string; input: unknown; output: string; sha: string }[] = [
  {
    name: 'sort',
    input: { b: 2, a: 1 },
    output: '{"a":1,"b":2}',
    sha: '43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777',
  },
  {
    name: 'nested',
    input: { z: [3, { y: null, x: true }], a: 's' },
    output: '{"a":"s","z":[3,{"x":true,"y":null}]}',
    sha: '0c77cd2ea9d13f0318f50c089a91dde66c67ec7646673981ae9d83b78a76212a',
  },
  {
    name: 'rfc8785-sort',
    input: {
      [EURO]: 'Euro Sign',
      [ch(0x0d)]: 'Carriage Return',
      [DALET]: 'Hebrew Letter Dalet With Dagesh',
      '1': 'One',
      [GRIN]: 'Emoji: Grinning Face',
      [C80]: 'Control',
      [O_UML]: 'Latin Small Letter O With Diaeresis',
    },
    output: [
      `{"${BS}r":"Carriage Return",`,
      '"1":"One",',
      `"${C80}":"Control",`,
      `"${O_UML}":"Latin Small Letter O With Diaeresis",`,
      `"${EURO}":"Euro Sign",`,
      `"${GRIN}":"Emoji: Grinning Face",`,
      `"${DALET}":"Hebrew Letter Dalet With Dagesh"}`,
    ].join(''),
    sha: '5e321556d22018a9656991a9e94f77ec175fa193e52a2429d312f8419ec8b08c',
  },
  {
    name: 'escapes',
    input: { s: ['a', Q, 'b', BS, 'c', ch(0x01), ch(0x0a), ch(0x1f), '/', DEL, LS].join('') },
    output: [
      '{"s":"a',
      `${BS}${Q}b`,
      `${BS}${BS}c`,
      `${BS}u0001`,
      `${BS}n`,
      `${BS}u001f/`,
      DEL,
      LS,
      '"}',
    ].join(''),
    sha: '945822044ba631c20e6860f6b0e7862b0c87e6656df6948a9a4c70f3400be557',
  },
  {
    name: 'ints',
    input: [0, -0, 1, -1, 9007199254740991, -9007199254740991],
    output: '[0,0,1,-1,9007199254740991,-9007199254740991]',
    sha: '988269163715a2c527532fd0b9694d6a4256b8dca6c3cf3c31862f8c765d13c6',
  },
  {
    name: 'empty',
    input: [{}, [], '', false],
    output: '[{},[],"",false]',
    sha: '8673b6324fcc833a2dc1a0906e0ace6d37444b75c8ceccbe097f42ea1517b1e4',
  },
];

describe('canonicalize vectors', () => {
  for (const v of vectors) {
    test(v.name, () => {
      assert.equal(canonicalize(v.input), v.output);
      assert.equal(bytesToHex(sha256(canonicalizeToBytes(v.input))), v.sha);
    });
  }

  test('null-prototype objects are plain', () => {
    const o = Object.create(null) as Record<string, unknown>;
    o.b = 1;
    o.a = 2;
    assert.equal(canonicalize(o), '{"a":2,"b":1}');
  });
});

describe('canonicalize rejections', () => {
  class X {}
  const hole: unknown[] = [];
  hole[1] = 1;
  const rejected: [string, unknown][] = [
    ['1.5', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Infinity],
    ['2^53', 2 ** 53],
    ['-(2^53)', -(2 ** 53)],
    ['bigint', 1n],
    ['undefined', undefined],
    ['{a: undefined}', { a: undefined }],
    ['[undefined]', [undefined]],
    ['lone surrogate', String.fromCharCode(0xd800)],
    ['lone surrogate key', { [String.fromCharCode(0xdc00)]: 1 }],
    ['Date', new Date()],
    ['Map', new Map()],
    ['Set', new Set()],
    ['typed array', new Uint8Array(2)],
    ['hole', hole],
    ['class instance', new X()],
    ['symbol key', { [Symbol('s')]: 1 }],
    ['function', () => 1],
    ['symbol', Symbol('s')],
  ];
  for (const [name, value] of rejected) {
    test(name, () => {
      assert.throws(() => canonicalize(value), JcsError);
    });
  }

  test('error message names the JSON path', () => {
    assert.throws(
      () => canonicalize({ contests: [{ alpha: 1.5 }] }),
      (error: unknown) =>
        error instanceof JcsError && error.message.includes('$.contests[0].alpha'),
    );
    assert.throws(
      () => canonicalize({ a: [1, [2, undefined]] }),
      (error: unknown) => error instanceof JcsError && error.message.includes('$.a[1][1]'),
    );
  });
});
