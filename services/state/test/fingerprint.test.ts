// The cross-state fingerprint: known-answer vectors (spec 11.5, cross-checked with Python) and the
// normalisation it inherits (THREAT_MODEL S10: the same person must give the same fp in every state).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bytesToB64u, bytesToHex } from '@vs/crypto/ledger';
import { computeFingerprint, fingerprintPreimage, newStatewideId } from '../src/extension.js';
import { StatewideIdSchema } from '@vs/shared';
import { STATES_KEY } from './helpers.js';

const ADA = { givenName: 'Ada', familyName: 'Lovelace', dateOfBirth: '1990-12-10', ssn4: '1234' };

describe('computeFingerprint', () => {
  it('matches the known-answer preimage and fp', () => {
    assert.equal(
      bytesToHex(fingerprintPreimage(ADA)),
      '0000000876732f66702f76310000000c616461206c6f76656c6163650000000a313939302d31322d31300000000431323334',
    );
    const fp = computeFingerprint(STATES_KEY, ADA);
    assert.equal(
      bytesToHex(fp),
      'b6cfe001124b13883cc841012cdf29fc313975aea3dd3e9cd804df8d09efc3e4',
    );
    assert.equal(bytesToB64u(fp), 'ts_gARJLE4g8yEEBLN8p_DE5da6j3T6c2ATfjQnvw-Q');
  });

  it('matches the known answer for a name that needs case folding', () => {
    const fp = computeFingerprint(STATES_KEY, {
      givenName: 'Straße',
      familyName: 'Müller',
      dateOfBirth: '1985-01-31',
      ssn4: '0042',
    });
    assert.equal(
      bytesToHex(fp),
      '4abf52ceabde420db281aa5d3eb6d47f201513c0356442ffaf03c18a3ff7a807',
    );
  });

  it('is the same for spellings that normalise alike', () => {
    const a = computeFingerprint(STATES_KEY, {
      givenName: 'Straße',
      familyName: 'Müller',
      dateOfBirth: '1985-01-31',
      ssn4: '0042',
    });
    const b = computeFingerprint(STATES_KEY, {
      givenName: '  STRASSE ',
      familyName: 'MÜLLER',
      dateOfBirth: '1985-01-31',
      ssn4: '0042',
    });
    assert.deepEqual(a, b);
  });

  it('depends on the key, the date of birth and ssn4', () => {
    const base = computeFingerprint(STATES_KEY, ADA);
    const otherKey = Uint8Array.from(STATES_KEY, (b) => b ^ 0xff);
    assert.notDeepEqual(computeFingerprint(otherKey, ADA), base);
    assert.notDeepEqual(
      computeFingerprint(STATES_KEY, { ...ADA, dateOfBirth: '1990-12-11' }),
      base,
    );
    assert.notDeepEqual(computeFingerprint(STATES_KEY, { ...ADA, ssn4: '1235' }), base);
    // Address-like fields are not part of it (movers keep their fp across states).
    assert.deepEqual(
      computeFingerprint(STATES_KEY, { ...ADA, addressLine1: '1 Elm St' } as typeof ADA),
      base,
    );
  });

  it('refuses a key that is not 32 bytes', () => {
    assert.throws(() => computeFingerprint(new Uint8Array(16), ADA), /32 bytes/);
  });
});

describe('newStatewideId', () => {
  it('is 16 Crockford characters in four groups, random each time', () => {
    const ids = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const id = newStatewideId();
      assert.ok(StatewideIdSchema.safeParse(id).success, id);
      ids.add(id);
    }
    assert.equal(ids.size, 50);
  });
});
