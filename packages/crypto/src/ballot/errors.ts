// Invalid input to encryptBallot (unknown option, wrong number of choices, contest mismatch).
export class BallotError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = 'BallotError';
  }
}

export type TallyErrorCode =
  | 'empty'
  | 'duplicate_trustee'
  | 'duplicate_key'
  | 'invalid_pok'
  | 'identity_key'
  | 'invalid_share'
  | 'missing_share'
  | 'extra_share'
  | 'count_not_found'
  | 'bad_max_count';

export class TallyError extends Error {
  readonly code: TallyErrorCode;

  constructor(code: TallyErrorCode, message?: string) {
    super(message ?? code);
    this.code = code;
    this.name = 'TallyError';
  }
}
