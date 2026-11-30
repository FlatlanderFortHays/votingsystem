import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BallotSecretsSchema, EncryptedBallotSchema } from '@vs/shared';
import type {
  BallotSecretsWire,
  BallotStyleSpecWire,
  CiphertextWire,
  DecryptionShareWire,
  EncryptedBallotWire,
  TrusteePublicKeyWire,
} from '@vs/shared';
import type {
  BallotSecretsJson,
  BallotStyleSpec,
  CiphertextJson,
  DecryptionShareJson,
  EncryptedBallotJson,
  TrusteePublicKeyJson,
} from '../../src/ballot/types.js';
import { encryptBallot, mulBase, randomScalar } from '../../src/ballot/index.js';

// Compile-time: each crypto JSON type and its shared wire type are mutually assignable.
type Assert<T extends true> = T;
type Same<A, B> = A extends B ? (B extends A ? true : false) : false;
export type _wire = [
  Assert<Same<EncryptedBallotJson, EncryptedBallotWire>>,
  Assert<Same<BallotSecretsJson, BallotSecretsWire>>,
  Assert<Same<TrusteePublicKeyJson, TrusteePublicKeyWire>>,
  Assert<Same<DecryptionShareJson, DecryptionShareWire>>,
  Assert<Same<CiphertextJson, CiphertextWire>>,
  Assert<Same<BallotStyleSpec, BallotStyleSpecWire>>,
];

test('shared schemas accept encryptBallot output and its secrets', () => {
  const style: BallotStyleSpec = {
    styleId: 'pine',
    countyId: 'pine',
    contests: [
      { contestId: 'president', selections: 1, options: ['rivers', 'summit', 'meadow', 'skip'] },
      { contestId: 'governor-aurora', selections: 1, options: ['frost', 'glacier', 'skip'] },
      { contestId: 'sheriff-pine', selections: 1, options: ['spruce', 'bark', 'needle', 'skip'] },
    ],
  };
  const { ballot, secrets } = encryptBallot({
    electionId: 'demo-2026',
    jointKey: mulBase(randomScalar()),
    alias: 'AAECAwQFBgcICQoLDA0ODw',
    style,
    choices: { president: ['meadow'], 'governor-aurora': ['skip'], 'sheriff-pine': ['bark'] },
  });
  assert.deepEqual(EncryptedBallotSchema.parse(ballot), ballot);
  assert.deepEqual(BallotSecretsSchema.parse(secrets), secrets);
});
