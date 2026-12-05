import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  confirmIssue,
  normalizePassphrase,
  PASSPHRASE_CHALLENGE_TTL_MS,
  PASSPHRASE_ISSUE_TEXT,
  PASSPHRASE_KDF,
  PASSPHRASE_KDF_BOUNDS,
  PASSPHRASE_MAX_FAILURES,
  PASSPHRASE_MISMATCH_MESSAGE,
  PASSPHRASE_RULE_HINT,
  PASSPHRASE_SALT_BYTES,
  PASSPHRASE_STRENGTH_TEXT,
  passphraseIssue,
  passphraseLength,
  passphraseStrength,
  passphraseWords,
} from '../src/index.js';

describe('normalizePassphrase', () => {
  it('the spec vector: NFKC, trimmed, inner whitespace collapsed, case kept', () => {
    assert.equal(
      normalizePassphrase('  Ｃorrect horse \t BATTERY　staple  '),
      'Correct horse BATTERY staple',
    );
  });
  it('is idempotent', () => {
    for (const s of ['  a  b ', 'Ｃ　x', 'Correct horse', '', ' \n\t ']) {
      const once = normalizePassphrase(s);
      assert.equal(normalizePassphrase(once), once);
    }
  });
  it('counts code points and words', () => {
    assert.equal(passphraseLength('\u{1F600}ab'), 3);
    assert.equal(passphraseWords('cat dog sun'), 3);
    assert.equal(passphraseWords('a bb ccc dddd'), 2);
  });
});

describe('passphraseIssue', () => {
  it('empty', () => {
    assert.equal(passphraseIssue('', null), 'empty');
    assert.equal(passphraseIssue(' \t\n ', null), 'empty');
  });
  it('minimum: 12 characters or 3 words of 3+ letters', () => {
    assert.equal(passphraseIssue('abcde fghij', null), 'too_short'); // 11 chars, 2 words
    assert.equal(passphraseIssue('abcdefghijkl', null), null); // 12 chars
    assert.equal(passphraseIssue('  abcdefghijk  ', null), 'too_short'); // trimmed to 11
    assert.equal(passphraseIssue('cat dog sun', null), null); // 11 chars, 3 words
    assert.equal(passphraseIssue('a b c d', null), 'too_short');
    assert.equal(passphraseIssue('ab cd ef gh', null), 'too_short'); // words too short
  });
  it('maximum: 200 code points', () => {
    assert.equal(passphraseIssue('x'.repeat(200), null), null);
    assert.equal(passphraseIssue('x'.repeat(201), null), 'too_long');
  });
  it('not the name (any order, spaces, hyphens, apostrophes, case)', () => {
    const names = { givenName: 'Ana Maria', familyName: 'Lopez' };
    assert.equal(passphraseIssue('Ana Maria Lopez', names), 'same_as_name');
    assert.equal(passphraseIssue('lopez ana maria', names), 'same_as_name');
    assert.equal(passphraseIssue('Ana-Maria Lopez', names), 'same_as_name');
    assert.equal(passphraseIssue("Ana Maria Lo'pez.", names), 'same_as_name');
    assert.equal(passphraseIssue('Ana Maria Lopez Garden', names), null);
    assert.equal(passphraseIssue('Ana Maria Lopez', null), null); // no name check
    const long = { givenName: 'Bartholomew', familyName: 'Featherstonehaugh' };
    assert.equal(passphraseIssue('featherstonehaugh', long), 'same_as_name');
    assert.equal(passphraseIssue('Bartholomew', long), 'too_short');
  });
  it('checks run in order: a short name form is too_short first', () => {
    const names = { givenName: 'Ana', familyName: 'Lopez' };
    assert.equal(passphraseIssue('Ana Lopez', names), 'too_short');
    assert.equal(passphraseIssue('lopez ana', names), 'too_short');
    assert.equal(passphraseIssue('Ana-Lopez', names), 'too_short');
  });
  it('an empty name form never matches', () => {
    const names = { givenName: '', familyName: '' };
    assert.equal(passphraseIssue('correct horse battery', names), null);
  });
});

describe('confirmIssue', () => {
  it('compares normalized forms', () => {
    assert.equal(confirmIssue('cat dog sun', ''), 'confirm_empty');
    assert.equal(confirmIssue('cat dog sun', '   '), 'confirm_empty');
    assert.equal(confirmIssue('cat dog sun', 'cat dog moon'), 'confirm_mismatch');
    assert.equal(confirmIssue('cat dog sun', 'Cat dog sun'), 'confirm_mismatch');
    assert.equal(confirmIssue('cat dog sun', '  cat   dog\tsun '), null);
  });
});

describe('passphraseStrength', () => {
  it('levels', () => {
    assert.equal(passphraseStrength('abcde fghij'), 'too_short');
    assert.equal(passphraseStrength('cat dog sun'), 'okay');
    assert.equal(passphraseStrength('abcdefghijkl'), 'okay');
    assert.equal(passphraseStrength('abcdefghijklmnop'), 'good'); // 16
    assert.equal(passphraseStrength('cat dog sun fog'), 'good'); // 4 words
    assert.equal(passphraseStrength('catsx dogsx sunsx fog'), 'strong'); // 4 words, 21 chars
    assert.equal(passphraseStrength('x'.repeat(24)), 'strong');
  });
});

describe('texts and constants', () => {
  it('exact texts', () => {
    assert.deepEqual(PASSPHRASE_ISSUE_TEXT, {
      empty: 'Choose a passphrase.',
      too_short: 'Use at least 12 characters, or at least 3 words of 3 or more letters each.',
      too_long: 'Use at most 200 characters.',
      same_as_name: "Don't use your name as your passphrase.",
      confirm_empty: 'Type the passphrase again.',
      confirm_mismatch: "The two passphrases don't match.",
    });
    assert.deepEqual(PASSPHRASE_STRENGTH_TEXT, {
      too_short: 'Strength: too short',
      okay: 'Strength: okay. Longer is stronger: 4 or more random words is better.',
      good: 'Strength: good',
      strong: 'Strength: strong',
    });
    assert.equal(
      PASSPHRASE_RULE_HINT,
      "At least 12 characters, or 3 or more words (for example four random words). Not your name. Capitals count; extra spaces don't.",
    );
    assert.equal(PASSPHRASE_MISMATCH_MESSAGE, 'That passphrase does not match this code');
  });
  it('KDF constants', () => {
    assert.deepEqual(PASSPHRASE_KDF, {
      algorithm: 'argon2id',
      version: 19,
      memoryKiB: 32768,
      iterations: 3,
      parallelism: 1,
    });
    assert.equal(PASSPHRASE_KDF_BOUNDS.memoryKiB.min, 19456);
    assert.equal(PASSPHRASE_KDF_BOUNDS.memoryKiB.max, 65536);
    assert.equal(PASSPHRASE_KDF_BOUNDS.iterations.min, 2);
    assert.equal(PASSPHRASE_KDF_BOUNDS.iterations.max, 8);
    assert.equal(PASSPHRASE_SALT_BYTES, 16);
    assert.equal(PASSPHRASE_CHALLENGE_TTL_MS, 120_000);
    assert.equal(PASSPHRASE_MAX_FAILURES, 5);
  });
});
