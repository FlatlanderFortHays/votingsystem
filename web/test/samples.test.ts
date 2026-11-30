import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { IdentityInputSchema, listCountyIds } from '@vs/shared';
import {
  availableSampleKinds,
  pickSampleIdentity,
  randomSampleIndex,
  SAMPLE_KINDS,
} from '../src/lib/samples.js';
import { cfg } from './helpers.js';

describe('sample identities', () => {
  it('returns schema-valid identities with exactly the eight form fields', () => {
    for (const countyId of listCountyIds(cfg)) {
      const kinds = availableSampleKinds(cfg, countyId);
      assert.ok(kinds.includes('regular'));
      assert.ok(kinds.includes('namesake'));
      for (const kind of kinds) {
        for (const index of [0, 1, 2, 7, 199, 200, 123_456_789, randomSampleIndex()]) {
          const identity = pickSampleIdentity(cfg, countyId, kind, index);
          assert.ok(identity !== null, `${countyId}/${kind}/${index}`);
          // strictObject: extra keys (stateId, countyId) would fail here.
          assert.ok(
            IdentityInputSchema.safeParse(identity).success,
            `${countyId}/${kind}/${index}`,
          );
        }
      }
    }
  });

  it('hides kinds that have no identity in the county', () => {
    for (const countyId of listCountyIds(cfg)) {
      const kinds = availableSampleKinds(cfg, countyId);
      for (const { kind } of SAMPLE_KINDS) {
        const has = pickSampleIdentity(cfg, countyId, kind, 0) !== null;
        assert.equal(kinds.includes(kind), has, `${countyId}/${kind}`);
      }
    }
  });

  it('a namesake shares name and birth date with a regular voter of the county', () => {
    const countyId = listCountyIds(cfg)[0] as string;
    const regular = pickSampleIdentity(cfg, countyId, 'regular', 0);
    const namesake = pickSampleIdentity(cfg, countyId, 'namesake', 0);
    assert.ok(regular !== null && namesake !== null);
    assert.equal(namesake.givenName, regular.givenName);
    assert.equal(namesake.familyName, regular.familyName);
    assert.equal(namesake.dateOfBirth, regular.dateOfBirth);
    assert.notEqual(namesake.licenceNumber, regular.licenceNumber);
  });

  it('randomSampleIndex is a non-negative safe integer', () => {
    for (let i = 0; i < 20; i++) {
      const n = randomSampleIndex();
      assert.ok(Number.isSafeInteger(n) && n >= 0);
    }
  });
});
