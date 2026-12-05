// The county side of the enrollment passphrase, as a stub for the simulator's tests (DESIGN 5, 6;
// passphrase spec 5.4, 5.5): a code may be bound to a passphrase public key; POST
// /passkeys/register/passphrase-challenge answers `false` for a code without one and a fresh
// single-use challenge (with the key's KDF parameters and salt) for a code with one; the options
// request then needs a proof that verifies with @vs/crypto's verifyEnrollProof against the stored
// public key. It counts what it saw so tests can check the simulator's side exactly.
import { randomUUID } from 'node:crypto';
import { b64uToBytes, bytesToB64u, randomBytes } from '@vs/crypto/ledger';
import { verifyEnrollProof } from '@vs/crypto/passphrase';
import {
  PASSPHRASE_CHALLENGE_FORMAT,
  PassphraseKeySchema,
  PassphraseProofSchema,
  parseEnrollmentCode,
  type PassphraseKey,
} from '@vs/shared';

export interface OpenChallenge {
  challengeId: string;
  challenge: string; // b64u
  expiresAt: string;
}

/** The answer the stub gives: an HTTP status and a JSON body. */
export interface StubAnswer {
  status: number;
  body: unknown;
}

export class PassphraseStub {
  /** The passphrase key a code is bound to, by canonical code (absent: a legacy code). */
  readonly keyOf = new Map<string, PassphraseKey>();
  /** The open challenge of each canonical code (at most one, as at the county). */
  readonly open = new Map<string, OpenChallenge>();
  readonly now: () => Date;
  challengeCalls = 0;
  proofsVerified = 0;
  proofsRefused = 0;
  /** Every challenge and signature handed out or received (secrets for the log scan). */
  readonly secrets: string[] = [];

  constructor(now: () => Date) {
    this.now = now;
  }

  /** Binds `code` (any form) to a passphrase key; validates it like the county's schema. */
  bind(code: string, key: unknown): void {
    const canonical = parseEnrollmentCode(code);
    if (canonical === null) throw new Error('not a code');
    this.keyOf.set(canonical, PassphraseKeySchema.parse(key));
  }

  /** POST /passkeys/register/passphrase-challenge at `tierId` (the code was found valid). */
  challenge(tierId: string, code: string): StubAnswer {
    this.challengeCalls += 1;
    const canonical = parseEnrollmentCode(code);
    if (canonical === null) return { status: 400, body: { error: 'invalid_code' } };
    const key = this.keyOf.get(canonical);
    if (key === undefined) {
      return {
        status: 200,
        body: { format: PASSPHRASE_CHALLENGE_FORMAT, countyId: tierId, passphraseRequired: false },
      };
    }
    const open: OpenChallenge = {
      challengeId: randomUUID(),
      challenge: bytesToB64u(randomBytes(32)),
      expiresAt: new Date(this.now().getTime() + 120_000).toISOString(),
    };
    this.open.set(canonical, open);
    this.secrets.push(open.challenge);
    return {
      status: 200,
      body: {
        format: PASSPHRASE_CHALLENGE_FORMAT,
        countyId: tierId,
        passphraseRequired: true,
        ...open,
        kdf: key.kdf,
      },
    };
  }

  /**
   * The proof check of POST /passkeys/register/options at `tierId`: null when the options may be
   * given, else the refusal. Spends the open challenge whatever the outcome.
   */
  check(tierId: string, code: string, proof: unknown): StubAnswer | null {
    const canonical = parseEnrollmentCode(code);
    if (canonical === null) return { status: 400, body: { error: 'invalid_code' } };
    const key = this.keyOf.get(canonical);
    if (key === undefined) return null; // a legacy code ignores any proof
    if (proof === undefined) return { status: 400, body: { error: 'passphrase_required' } };
    const parsed = PassphraseProofSchema.parse(proof);
    this.secrets.push(parsed.signature);
    const open = this.open.get(canonical);
    this.open.delete(canonical);
    if (
      open === undefined ||
      open.challengeId !== parsed.challengeId ||
      open.challenge !== parsed.challenge
    ) {
      return { status: 400, body: { error: 'passphrase_challenge_invalid' } };
    }
    const ok = verifyEnrollProof(
      b64uToBytes(key.publicKey),
      {
        countyId: tierId,
        challengeId: open.challengeId,
        challenge: b64uToBytes(open.challenge),
        expiresAtMs: Date.parse(open.expiresAt),
        canonicalCode: canonical,
      },
      b64uToBytes(parsed.signature),
    );
    if (!ok) {
      this.proofsRefused += 1;
      return {
        status: 400,
        body: {
          error: 'passphrase_mismatch',
          message: 'That passphrase does not match this code',
        },
      };
    }
    this.proofsVerified += 1;
    return null;
  }
}
