import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { layoutOfCounty, regularIdentity, simulatedVoterIdentity } from '@vs/identities';
import { IdentityInputSchema, listCountyIds, SIM_VOTER_IDENTITY_OFFSET } from '@vs/shared';
import {
  availableSampleKinds,
  pickSampleIdentity,
  randomSampleIndex,
  SAMPLE_KINDS,
  sampleIndexFor,
} from '../src/lib/samples.js';
import { reasonHint } from '../src/lib/messages.js';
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

  it('regular samples use DMV indexes 0..69 only, never a simulated voter', () => {
    assert.equal(SIM_VOTER_IDENTITY_OFFSET, 70);
    for (const index of [0, 69, 70, 199, 200, 123_456_789]) {
      const i = sampleIndexFor('regular', index);
      assert.ok(i >= 0 && i < SIM_VOTER_IDENTITY_OFFSET, String(index));
    }
    assert.equal(sampleIndexFor('namesake', 123), 123);
    assert.equal(sampleIndexFor('mover', 5), 5);
    const countyId = listCountyIds(cfg)[0] as string;
    const layout = layoutOfCounty(cfg, countyId);
    const simulated = new Set(
      Array.from(
        { length: 5 },
        (_, k) => simulatedVoterIdentity(layout, countyId, k).licenceNumber,
      ),
    );
    for (const index of [70, 71, 72, 73, 74, 270]) {
      const sample = pickSampleIdentity(cfg, countyId, 'regular', index);
      assert.ok(sample !== null);
      assert.ok(!simulated.has(sample.licenceNumber), String(index));
      assert.equal(
        sample.licenceNumber,
        regularIdentity(layout, countyId, index % SIM_VOTER_IDENTITY_OFFSET).licenceNumber,
      );
    }
  });

  it('randomSampleIndex is a non-negative safe integer', () => {
    for (let i = 0; i < 20; i++) {
      const n = randomSampleIndex();
      assert.ok(Number.isSafeInteger(n) && n >= 0);
    }
  });
});

describe('already_registered on the shared demo (review F3)', () => {
  it('tells the applicant that a sample may have been used by someone else', () => {
    const hint = reasonHint('already_registered');
    assert.ok(hint !== null);
    assert.match(hint, /shares the same samples/);
    assert.match(hint, /Pick another sample/);
    for (const other of [null, 'dmv_no_match', 'same_name_and_dob', 'other'] as const) {
      assert.equal(reasonHint(other), null, String(other));
    }
  });
});
