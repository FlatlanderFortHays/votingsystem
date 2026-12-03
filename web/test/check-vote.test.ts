// web/src/lib/check-vote.ts (Phase 4b spec 5.5): what Check my vote accepts as a tracking code
// (dashes, spaces, lower case, O/I/L read as 0/1, a receipt's base64url tc) and refuses (a wrong
// length, a U, non-zero padding), and each answer of the three tiers in words.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bytesToB64u, formatTrackingCode } from '@vs/crypto';
import type { CheckLine } from '@vs/voting-client';
import { checkLineBad, checkLineText, parseCheckInput } from '../src/lib/check-vote.js';

const TC_BYTES = Uint8Array.from({ length: 32 }, (_, i) => (i * 37 + 11) & 0xff);
const TC = bytesToB64u(TC_BYTES);
const DISPLAY = formatTrackingCode(TC_BYTES);

describe('parseCheckInput', () => {
  it('accepts the display form (13 groups of 4)', () => {
    assert.equal(DISPLAY.split('-').length, 13);
    assert.deepEqual(parseCheckInput(DISPLAY), { ok: true, tc: TC });
  });

  it('accepts spaces, no separators, lower case and surrounding blanks', () => {
    const compact = DISPLAY.replace(/-/g, '');
    for (const text of [
      compact,
      DISPLAY.replace(/-/g, ' '),
      DISPLAY.toLowerCase(),
      `  ${DISPLAY}\n`,
      compact.match(/.{1,2}/g)!.join(' - '),
    ]) {
      assert.deepEqual(parseCheckInput(text), { ok: true, tc: TC }, text);
    }
  });

  it('reads O as 0 and I or L as 1', () => {
    const bytes = new Uint8Array(32); // all zero: "0000-0000-..."
    const zero = formatTrackingCode(bytes);
    assert.deepEqual(parseCheckInput(zero.replace(/0/g, 'O')), {
      ok: true,
      tc: bytesToB64u(bytes),
    });
    const withOnes = formatTrackingCode(Uint8Array.from({ length: 32 }, () => 0x08)); // has 1s
    assert.ok(withOnes.includes('1'));
    const tc = bytesToB64u(Uint8Array.from({ length: 32 }, () => 0x08));
    assert.deepEqual(parseCheckInput(withOnes.replace(/1/g, 'I')), { ok: true, tc });
    assert.deepEqual(parseCheckInput(withOnes.replace(/1/g, 'l')), { ok: true, tc });
  });

  it("accepts a receipt's base64url tc as is", () => {
    assert.deepEqual(parseCheckInput(TC), { ok: true, tc: TC });
    assert.deepEqual(parseCheckInput(` ${TC} `), { ok: true, tc: TC });
  });

  it('refuses empty input, a wrong length, a U and non-zero padding', () => {
    const r = (text: string) => parseCheckInput(text);
    assert.deepEqual(r(''), { ok: false, message: 'Enter a tracking code.' });
    assert.deepEqual(r('   '), { ok: false, message: 'Enter a tracking code.' });
    const short = r(DISPLAY.slice(0, -5));
    assert.equal(short.ok, false);
    assert.match(!short.ok ? short.message : '', /has 48 characters/);
    assert.equal(r(`${DISPLAY}-0`).ok, false);
    const u = r(`U${DISPLAY.slice(1)}`);
    assert.equal(u.ok, false);
    assert.match(!u.ok ? u.message : '', /not a valid tracking code/);
    // The last character carries 4 padding bits that must be zero ('Z' sets them).
    assert.equal(r(`${DISPLAY.slice(0, -1)}Z`).ok, false);
    // base64url of the wrong length is neither form.
    assert.equal(r(TC.slice(0, -1)).ok, false);
  });
});

describe('checkLineText', () => {
  const line = (over: Partial<CheckLine>): CheckLine => ({
    role: 'county',
    tierId: 'pine',
    state: 'active',
    seq: 1,
    boardSeq: 57,
    problem: null,
    ...over,
  });
  const L = 'County Vote (Pine County)';

  it('says each state in words', () => {
    const cases: [Partial<CheckLine>, string][] = [
      [{}, `${L} - Recorded ✓ (current, board #57)`],
      [{ state: 'superseded', boardSeq: 60 }, `${L} - Replaced by a later ballot (board #60)`],
      [{ state: 'spoiled', seq: null }, `${L} - Spoiled (audited, never counted)`],
      [{ state: 'not_found', boardSeq: null }, `${L} - Not found`],
      [{ state: 'invalid', problem: 'bad_signature' }, `${L} - Invalid signature ✗`],
      [{ state: 'invalid', problem: 'wrong_tier' }, `${L} - Invalid answer ✗ (wrong_tier)`],
      [{ state: 'unreachable', problem: 'timeout' }, `${L} - Did not answer`],
      [{ state: 'error', problem: 'http_500' }, `${L} - Error (http_500)`],
    ];
    for (const [over, text] of cases) assert.equal(checkLineText(line(over), L), text);
  });

  it('marks only an invalid answer red', () => {
    assert.equal(checkLineBad(line({ state: 'invalid' })), true);
    for (const state of ['active', 'superseded', 'spoiled', 'not_found', 'unreachable'] as const) {
      assert.equal(checkLineBad(line({ state })), false, state);
    }
  });
});
