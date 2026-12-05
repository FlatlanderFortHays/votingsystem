import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { parseEnrollmentCode } from '@vs/shared';
import {
  codeTimeLeft,
  ENROLLMENT_CODE_PLACEHOLDER,
  formatEnrollmentCodeInput,
  joinStatusCode,
  splitStatusCode,
} from '../src/lib/codes.js';

const TOKEN = 'A'.repeat(42) + 'g'; // 43 base64url chars encoding 32 bytes

describe('formatEnrollmentCodeInput', () => {
  it('groups as typed', () => {
    assert.equal(formatEnrollmentCodeInput(''), '');
    assert.equal(formatEnrollmentCodeInput('abc'), 'ABC');
    assert.equal(formatEnrollmentCodeInput('abcd'), 'ABCD');
    assert.equal(formatEnrollmentCodeInput('abcde'), 'ABCD-E');
    assert.equal(formatEnrollmentCodeInput('ABCD-EFGH-JKMN'), 'ABCD-EFGH-JKMN');
  });

  it('accepts lower case, spaces and hyphens and maps look-alikes', () => {
    assert.equal(formatEnrollmentCodeInput(' 7kq2 m9xd-ab0o '), '7KQ2-M9XD-AB00');
    assert.equal(formatEnrollmentCodeInput('ilIL'), '1111');
  });

  it('drops characters outside the alphabet and stops at 16 (a letter code)', () => {
    assert.equal(formatEnrollmentCodeInput('AB!U*CD'), 'ABCD');
    assert.equal(formatEnrollmentCodeInput('0123456789ABCDEF'), '0123-4567-89AB-CDEF');
    assert.equal(formatEnrollmentCodeInput('0123456789ABCDEFGHJK'), '0123-4567-89AB-CDEF');
    assert.equal(formatEnrollmentCodeInput('0123456789ABC'), '0123-4567-89AB-C');
    assert.equal(ENROLLMENT_CODE_PLACEHOLDER, 'XXXX-XXXX-XXXX-XXXX');
  });

  it('produces input that the shared parser accepts (12 and 16 characters)', () => {
    const formatted = formatEnrollmentCodeInput('7kq2 m9xd abcd');
    assert.equal(parseEnrollmentCode(formatted), '7KQ2M9XDABCD');
    const long = formatEnrollmentCodeInput('7kq2 m9xd abcd efgh');
    assert.equal(long, '7KQ2-M9XD-ABCD-EFGH');
    assert.equal(parseEnrollmentCode(long), '7KQ2M9XDABCDEFGH');
    // 13 to 15 characters are not a code yet.
    assert.equal(parseEnrollmentCode(formatEnrollmentCodeInput('7kq2 m9xd abcd e')), null);
  });
});

describe('codeTimeLeft', () => {
  it('reads days and hours for a letter code, m:ss for an office code', () => {
    const MIN = 60_000;
    const HOUR = 60 * MIN;
    const DAY = 24 * HOUR;
    assert.equal(codeTimeLeft(14 * DAY), '14 days');
    assert.equal(codeTimeLeft(13 * DAY + 23 * HOUR + 59 * MIN), '13 days 23 hours');
    assert.equal(codeTimeLeft(DAY + HOUR), '1 day 1 hour');
    assert.equal(codeTimeLeft(2 * HOUR + 5 * MIN + 30_000), '2 hours 5 minutes');
    assert.equal(codeTimeLeft(HOUR), '1 hour');
    assert.equal(codeTimeLeft(15 * MIN), '15:00');
    assert.equal(codeTimeLeft(61_500), '1:02');
    assert.equal(codeTimeLeft(0), 'expired');
    assert.equal(codeTimeLeft(-5), 'expired');
    assert.equal(codeTimeLeft(Number.NaN), 'expired');
  });
});

describe('status code join/split', () => {
  it('round-trips', () => {
    const applicationId = randomUUID();
    const code = joinStatusCode(applicationId, TOKEN);
    assert.equal(code, `${applicationId}.${TOKEN}`);
    assert.deepEqual(splitStatusCode(code), { applicationId, statusToken: TOKEN });
  });

  it('ignores surrounding and embedded whitespace and upper-case ids', () => {
    const applicationId = randomUUID();
    const pasted = `  ${applicationId.toUpperCase()}.\n${TOKEN}  `;
    assert.deepEqual(splitStatusCode(pasted), { applicationId, statusToken: TOKEN });
  });

  it('rejects malformed codes', () => {
    const applicationId = randomUUID();
    assert.equal(splitStatusCode(''), null);
    assert.equal(splitStatusCode(applicationId), null);
    assert.equal(splitStatusCode(`${applicationId}.${TOKEN}.x`), null);
    assert.equal(splitStatusCode(`not-a-uuid.${TOKEN}`), null);
    assert.equal(splitStatusCode(`${applicationId}.${TOKEN.slice(1)}`), null);
    assert.equal(splitStatusCode(`${applicationId}.${TOKEN.slice(0, -1)}+`), null);
  });
});
