// Bad base64url/hex/base32, wrong length, or a non-canonical spelling.
export class EncodingError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = 'EncodingError';
  }
}

// A value outside the JCS subset we hash and sign; the message names a JSON path.
export class JcsError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = 'JcsError';
  }
}
