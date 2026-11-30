import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { parseEnrollmentCode } from '@vs/shared';
import { formatEnrollmentCodeInput, joinStatusCode, splitStatusCode } from '../src/lib/codes.js';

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

  it('drops characters outside the alphabet and stops at 12', () => {
    assert.equal(formatEnrollmentCodeInput('AB!U*CD'), 'ABCD');
    assert.equal(formatEnrollmentCodeInput('0123456789ABCDEF'), '0123-4567-89AB');
  });

  it('produces input that the shared parser accepts', () => {
    const formatted = formatEnrollmentCodeInput('7kq2 m9xd abcd');
    assert.equal(parseEnrollmentCode(formatted), '7KQ2M9XDABCD');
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
