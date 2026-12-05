import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  bytesToHex,
  concatBytes,
  deriveTierSubkey,
  ENROLLMENT_CODE_V2_TAG,
  hexToBytes,
  hmacSha256,
  KEY_TAGS,
  keyedEnrollmentCodeHash,
  lpUtf8,
  sha256,
  utf8Encode,
  type KeyTag,
} from '../../src/ledger/index.js';

// RFC 8032 section 7.1 test 1 secret, used as a tier seed (spec 2.8).
const RFC_SECRET = hexToBytes('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60');
const PINE_KEY = 'd9e5f107910d9b14825052b6ec1823d9a2618e20d09777c3a3bf2f7239995793';
const FEDERAL_KEY = '0f176034ce423bd386236415a7352fa7e226c023c95c0d61fd0c3c977e2daf19';

describe('keyed enrollment-code hashes (spec 2.6)', () => {
  test('tags', () => {
    assert.equal(KEY_TAGS.enrollmentCodeHash, 'vs/key/enrollment-code-hash/v1');
    assert.equal(ENROLLMENT_CODE_V2_TAG, 'vs/enrollment-code/v2');
  });

  test('HKDF subkey vectors; federal differs from pine', () => {
    const pine = deriveTierSubkey(RFC_SECRET, KEY_TAGS.enrollmentCodeHash, 'pine');
    const federal = deriveTierSubkey(RFC_SECRET, KEY_TAGS.enrollmentCodeHash, 'federal');
    assert.equal(bytesToHex(pine), PINE_KEY);
    assert.equal(bytesToHex(federal), FEDERAL_KEY);
    assert.notEqual(bytesToHex(pine), bytesToHex(federal));
  });

  test('v2 hash vectors (16 and 12 characters)', () => {
    const key = hexToBytes(PINE_KEY);
    assert.equal(
      bytesToHex(keyedEnrollmentCodeHash(key, 'ABCDEFGHJKMNPQRS')),
      'b05d50b95ebd07e0de6061df8bfb8df23404ffb287e8819118a4a909abbcfa77',
    );
    assert.equal(
      bytesToHex(keyedEnrollmentCodeHash(key, 'ABCDEFGHJKMN')),
      '39618cce73ae57d0f574ad1f3a6c3b92b27e9865f3a41e8af4c91a904a2c979f',
    );
  });

  test('the legacy v1 hash differs from the keyed one', () => {
    const v1 = sha256(concatBytes(lpUtf8('vs/enrollment-code/v1'), utf8Encode('ABCDEFGHJKMN')));
    assert.equal(
      bytesToHex(v1),
      'b0a17cadf0357779046c6fdd05725e2ee2d1e007b7c6ec642a29862c8aaa9f57',
    );
    const v2 = keyedEnrollmentCodeHash(hexToBytes(PINE_KEY), 'ABCDEFGHJKMN');
    assert.notEqual(bytesToHex(v1), bytesToHex(v2));
  });

  test('hmacSha256 is RFC 4231 test case 2', () => {
    const mac = hmacSha256(utf8Encode('Jefe'), utf8Encode('what do ya want for nothing?'));
    assert.equal(
      bytesToHex(mac),
      '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
    );
  });

  test('keyedEnrollmentCodeHash rejects bad input', () => {
    const key = hexToBytes(PINE_KEY);
    assert.throws(() => keyedEnrollmentCodeHash(key, 'ABCDEFGHJKMNP'), RangeError); // 13
    assert.throws(() => keyedEnrollmentCodeHash(key, 'ABCDEFGHJKMNPQR'), RangeError); // 15
    assert.throws(() => keyedEnrollmentCodeHash(key, 'ABCD-EFGH-JKMN'), RangeError);
    assert.throws(() => keyedEnrollmentCodeHash(key, 'abcdefghjkmn'), RangeError);
    assert.throws(() => keyedEnrollmentCodeHash(key.slice(0, 31), 'ABCDEFGHJKMN'), RangeError);
  });

  test('deriveTierSubkey rejects bad input', () => {
    const tag = KEY_TAGS.enrollmentCodeHash;
    assert.throws(() => deriveTierSubkey(RFC_SECRET.slice(0, 31), tag, 'pine'), RangeError);
    assert.throws(() => deriveTierSubkey(RFC_SECRET, tag, ''), RangeError);
    assert.throws(() => deriveTierSubkey(RFC_SECRET, tag, 'Pine'), RangeError);
    assert.throws(
      () => deriveTierSubkey(RFC_SECRET, 'vs/key/other/v1' as KeyTag, 'pine'),
      RangeError,
    );
  });
});
