import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  IDENTITY_FIELDS,
  IdentityInputSchema,
  identitiesMatch,
  nameKey,
  normalizeIdentity,
  normalizeText,
  type IdentityInput,
} from '../src/index.js';

const ada: IdentityInput = {
  givenName: 'Ada',
  familyName: 'Lovelace',
  dateOfBirth: '1985-12-10',
  addressLine1: '12 Analytical Engine Rd',
  city: 'Pine Falls',
  postalCode: '12345',
  licenceNumber: 'AU01000042',
  ssn4: '0042',
};

// lp(x) = u32be(len) ‖ x, as in @vs/crypto/ledger (rebuilt here: @vs/shared has no crypto dep).
function lpUtf8Hex(s: string): string {
  const bytes = new TextEncoder().encode(s);
  return bytes.length.toString(16).padStart(8, '0') + Buffer.from(bytes).toString('hex');
}

describe('normalizeText / nameKey', () => {
  const vectors: [string, string, string][] = [
    ['Ada', 'Lovelace', 'ada lovelace'],
    ['  ADA  ', 'LOVELACE\t', 'ada lovelace'],
    ['Straße', 'Müller', 'strasse müller'],
    ['STRASSE', 'MÜLLER', 'strasse müller'],
    ['ＪＯＳＥ', 'ΟΔΟΣ', 'jose οδος'],
    ['jose', 'οδοσ', 'jose οδος'],
  ];
  for (const [given, family, key] of vectors) {
    it(`${JSON.stringify(given)} / ${JSON.stringify(family)} -> ${JSON.stringify(key)}`, () => {
      assert.equal(nameKey(given, family), key);
    });
  }

  it('collapses every whitespace run and trims', () => {
    assert.equal(normalizeText('  a \t\n b c  '), 'a b c');
    assert.equal(normalizeText(''), '');
  });

  it('is idempotent', () => {
    for (const s of ['Straße', 'ΟΔΟΣ', 'MÜLLER', 'ＪＯＳＥ  x']) {
      assert.equal(normalizeText(normalizeText(s)), normalizeText(s));
    }
  });
});

describe('normalizeIdentity / identitiesMatch', () => {
  it('normalises the text fields and keeps the coded fields as they are', () => {
    assert.deepEqual(normalizeIdentity({ ...ada, givenName: ' ADA ', city: 'PINE  falls' }), {
      givenName: 'ada',
      familyName: 'lovelace',
      nameKey: 'ada lovelace',
      dateOfBirth: '1985-12-10',
      addressLine1: '12 analytical engine rd',
      city: 'pine falls',
      postalCode: '12345',
      licenceNumber: 'AU01000042',
      ssn4: '0042',
    });
  });

  it('matches across case and spacing, and fails on any single field', () => {
    assert.ok(
      identitiesMatch(ada, {
        ...ada,
        givenName: 'ADA',
        addressLine1: '12  analytical ENGINE rd',
        city: 'pine falls',
      }),
    );
    const changed: Record<(typeof IDENTITY_FIELDS)[number], string> = {
      givenName: 'Ida',
      familyName: 'Lovelock',
      dateOfBirth: '1985-12-11',
      addressLine1: '13 Analytical Engine Rd',
      city: 'Cedar Falls',
      postalCode: '12346',
      licenceNumber: 'AU01000043',
      ssn4: '0043',
    };
    for (const field of IDENTITY_FIELDS) {
      assert.equal(identitiesMatch(ada, { ...ada, [field]: changed[field] }), false, field);
    }
  });
});

describe('fingerprint preimage', () => {
  // The state computes fp = HMAC-SHA256(K_states, lpUtf8('vs/fp/v1') ‖ lpUtf8(nameKey) ‖
  // lpUtf8(dateOfBirth) ‖ lpUtf8(ssn4)); pin the preimage bytes for two spellings of one person.
  it('is identical for two spellings of the same person', () => {
    const preimage = (i: IdentityInput): string => {
      const n = normalizeIdentity(i);
      return [
        lpUtf8Hex('vs/fp/v1'),
        lpUtf8Hex(n.nameKey),
        lpUtf8Hex(n.dateOfBirth),
        lpUtf8Hex(n.ssn4),
      ].join('');
    };
    const expected =
      '00000008' +
      Buffer.from('vs/fp/v1').toString('hex') +
      '0000000c' +
      Buffer.from('ada lovelace').toString('hex') +
      '0000000a' +
      Buffer.from('1985-12-10').toString('hex') +
      '00000004' +
      Buffer.from('0042').toString('hex');
    assert.equal(preimage(ada), expected);
    assert.equal(preimage({ ...ada, givenName: '  ADA', familyName: 'LOVELACE ' }), expected);
    // ß and its case folding produce the same multi-byte UTF-8 preimage.
    const strasse = { ...ada, givenName: 'Straße', familyName: 'MÜLLER' };
    assert.equal(
      lpUtf8Hex(normalizeIdentity(strasse).nameKey),
      '0000000f' + Buffer.from('strasse müller').toString('hex'),
    );
  });
});

describe('IdentityInputSchema', () => {
  it('accepts a valid identity and non-ASCII names', () => {
    assert.ok(IdentityInputSchema.safeParse(ada).success);
    assert.ok(
      IdentityInputSchema.safeParse({ ...ada, givenName: 'José', familyName: "O'Neil-Øster" })
        .success,
    );
  });

  const bad: [string, unknown][] = [
    ['givenName', ''],
    ['givenName', ' Ada'],
    ['givenName', 'Ada1'],
    ['givenName', 'x'.repeat(61)],
    ['familyName', '<script>'],
    ['dateOfBirth', '1899-12-31'],
    ['dateOfBirth', '2101-01-01'],
    ['dateOfBirth', '1985-02-30'],
    ['dateOfBirth', '10/12/1985'],
    ['addressLine1', ''],
    ['addressLine1', '12 Main St; DROP'],
    ['city', 'Pine 2'],
    ['postalCode', '1234'],
    ['postalCode', '1234a'],
    ['licenceNumber', 'au01000042'],
    ['licenceNumber', 'AU0100004'],
    ['ssn4', '42'],
    ['ssn4', '00421'],
  ];
  for (const [field, value] of bad) {
    it(`rejects ${field}=${JSON.stringify(value)}`, () => {
      assert.equal(IdentityInputSchema.safeParse({ ...ada, [field]: value }).success, false);
    });
  }

  it('rejects unknown and missing fields', () => {
    assert.equal(IdentityInputSchema.safeParse({ ...ada, middleName: 'X' }).success, false);
    const { ssn4: _omit, ...missing } = ada;
    assert.equal(IdentityInputSchema.safeParse(missing).success, false);
  });
});
