// Wire JSON shapes for ballot cryptography. Plain mutable aliases so they match the zod-inferred
// `...Wire` types in @vs/shared both ways (test/ballot/wire-compat.test.ts checks this).
export type B64u = string;
export type CiphertextJson = { alpha: B64u; beta: B64u };
export type ZeroOneProofJson = {
  a0: B64u;
  b0: B64u;
  a1: B64u;
  b1: B64u;
  c0: B64u;
  c1: B64u;
  z0: B64u;
  z1: B64u;
};
export type SumProofJson = { a: B64u; b: B64u; z: B64u };
export type EncryptedSelectionJson = {
  optionId: string;
  alpha: B64u;
  beta: B64u;
  proof01: ZeroOneProofJson;
};
export type EncryptedContestJson = {
  contestId: string;
  selections: EncryptedSelectionJson[];
  sumProof: SumProofJson;
};
export type EncryptedBallotJson = {
  electionId: string;
  countyId: string;
  styleId: string;
  contests: EncryptedContestJson[];
};
export type SchnorrProofJson = { a: B64u; z: B64u };
export type TrusteePublicKeyJson = { trusteeId: string; publicKey: B64u; pok: SchnorrProofJson };
export type DecryptionProofJson = { a: B64u; b: B64u; z: B64u };
export type DecryptionShareJson = {
  trusteeId: string;
  countyId: string;
  contestId: string;
  optionId: string;
  share: B64u;
  proof: DecryptionProofJson;
};
export type SelectionSecretJson = { optionId: string; m: 0 | 1; r: B64u };
export type ContestSecretJson = { contestId: string; selections: SelectionSecretJson[] };
export type BallotSecretsJson = {
  electionId: string;
  countyId: string;
  styleId: string;
  contests: ContestSecretJson[];
};
export type ContestStyleSpec = { contestId: string; selections: number; options: string[] };
export type BallotStyleSpec = { styleId: string; countyId: string; contests: ContestStyleSpec[] };
export type Rng = (length: number) => Uint8Array;
