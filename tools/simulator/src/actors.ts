// Passkey ceremonies as separate people (DESIGN 6, 20): each actor (the federal admin, a county
// registrar, a simulated voter) has its own VirtualAuthenticator and talks to the tier exactly as
// the website does: POST /passkeys/register/options + /verify with an enrollment code (a voter's
// first asking POST /passkeys/register/passphrase-challenge and signing it with the passphrase
// key), then POST /login/options + /verify. Sessions live in memory only. Nothing here logs or
// returns a code, a token, a seed or a proof to anyone but its caller.
import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/server';
import { b64uToBytes, bytesToB64u } from '@vs/crypto/ledger';
import { signEnrollProof } from '@vs/crypto/passphrase';
import {
  LoginOptionsResponseSchema,
  LoginVerifyResponseSchema,
  parseEnrollmentCode,
  PasskeyRegisterOptionsResponseSchema,
  PasskeyRegisterVerifyResponseSchema,
  PassphraseChallengeResponseSchema,
  type LoginVerifyResponse,
  type PasskeyRegisterVerifyResponse,
  type PassphraseProof,
} from '@vs/shared';
import { VirtualAuthenticator, type PersistedCredential } from '@vs/virtual-authenticator';
import { InterruptedError } from './errors.js';
import { TierError, type TierCall, type TierClient } from './tiers.js';

export interface WebIdentity {
  origin: string; // cfg.web.dev.origin (local mode) or cfg.web.production.origin (public mode)
  rpId: string; // the matching rpId
}

export function newAuthenticator(
  web: WebIdentity,
  credentials?: readonly PersistedCredential[],
): VirtualAuthenticator {
  return new VirtualAuthenticator({
    origin: web.origin,
    rpId: web.rpId,
    ...(credentials !== undefined ? { credentials } : {}),
  });
}

/**
 * How a voter's enrollment proves the passphrase (DESIGN 5, 6, 20): `seed` is the simulated voter's
 * passphrase seed, or null for a voter whose registrations predate it (legacy: the county then
 * needs no proof; if it does, the enrollment fails with passphrase_required).
 */
export interface EnrollPassphrase {
  seed: Uint8Array | null;
}

/**
 * The passphrase proof for one code (the passkey step's challenge, as the website does it), or null
 * when the county says the code needs none. Simulation shortcut: a simulated voter has no
 * passphrase; its random seed stands in for the Argon2id output, so no KDF runs, and the signature
 * is the one the website makes. The challenge, the signature and the code are never logged.
 */
async function passphraseProof(
  client: TierClient,
  tierId: string,
  enrollmentCode: string,
  seed: Uint8Array | null,
  signal: AbortSignal,
): Promise<PassphraseProof | null> {
  const challenge = await client.call(
    tierId,
    {
      method: 'POST',
      path: '/passkeys/register/passphrase-challenge',
      body: { enrollmentCode },
      schema: PassphraseChallengeResponseSchema,
    },
    signal,
  );
  // The proof is bound to the tier that issued the challenge: an answer for another is refused.
  if (challenge.countyId !== tierId)
    throw new TierError('tier_error', tierId, 200, 'invalid_answer');
  if (!challenge.passphraseRequired) return null;
  if (seed === null) throw new TierError('tier_error', tierId, 400, 'passphrase_required');
  const canonicalCode = parseEnrollmentCode(enrollmentCode);
  if (canonicalCode === null) throw new Error('the enrollment code is not well-formed');
  const signature = signEnrollProof(seed, {
    countyId: challenge.countyId,
    challengeId: challenge.challengeId,
    challenge: b64uToBytes(challenge.challenge),
    expiresAtMs: Date.parse(challenge.expiresAt),
    canonicalCode,
  });
  return {
    challengeId: challenge.challengeId,
    challenge: challenge.challenge,
    signature: bytesToB64u(signature),
  };
}

/**
 * Enrolls a new passkey in `va` with a one-time enrollment code (the /enroll page's ceremony).
 * `passphrase` null (staff: setup, become-registrar/admin): no challenge call, exactly as the staff
 * page. Otherwise (a voter) the county is first asked whether the code needs the passphrase, and a
 * proof is sent with the options when it does.
 */
export async function enrollWithCode(
  client: TierClient,
  tierId: string,
  va: VirtualAuthenticator,
  enrollmentCode: string,
  signal: AbortSignal,
  passphrase: EnrollPassphrase | null = null,
): Promise<PasskeyRegisterVerifyResponse> {
  const askOptions = async () => {
    const proof =
      passphrase === null
        ? null
        : await passphraseProof(client, tierId, enrollmentCode, passphrase.seed, signal);
    try {
      return await client.call(
        tierId,
        {
          method: 'POST',
          path: '/passkeys/register/options',
          body: proof === null ? { enrollmentCode } : { enrollmentCode, passphraseProof: proof },
          schema: PasskeyRegisterOptionsResponseSchema,
        },
        signal,
      );
    } catch (error) {
      // A retried options request (its first answer lost) finds its challenge already spent.
      if (proof !== null && error instanceof TierError) {
        if (error.errorCode === 'passphrase_challenge_invalid') return null;
      }
      throw error;
    }
  };
  // One fresh challenge after a spent one (not a wrong passphrase: that is never retried here).
  let options = await askOptions();
  options ??= await askOptions();
  if (options === null) {
    throw new TierError('tier_error', tierId, 400, 'passphrase_challenge_invalid');
  }
  const response = va.createCredential(
    options.options as unknown as PublicKeyCredentialCreationOptionsJSON,
  );
  return client.call(
    tierId,
    {
      method: 'POST',
      path: '/passkeys/register/verify',
      body: { challengeId: options.challengeId, response },
      schema: PasskeyRegisterVerifyResponseSchema,
      // Creates the passkey: never sent twice, never cut off by the job's abort once sent.
      once: true,
    },
    signal,
  );
}

/** A discoverable login (the /login page's ceremony). */
export async function loginWith(
  client: TierClient,
  tierId: string,
  va: VirtualAuthenticator,
  signal: AbortSignal,
): Promise<LoginVerifyResponse> {
  const options = await client.call(
    tierId,
    { method: 'POST', path: '/login/options', body: {}, schema: LoginOptionsResponseSchema },
    signal,
  );
  const response = va.getAssertion(
    options.options as unknown as PublicKeyCredentialRequestOptionsJSON,
  );
  return client.call(
    tierId,
    {
      method: 'POST',
      path: '/login/verify',
      body: { challengeId: options.challengeId, response },
      schema: LoginVerifyResponseSchema,
    },
    signal,
  );
}

/** The session check after a login: the role (and county) this actor must have. */
export interface ExpectedSession {
  role: 'admin' | 'registrar' | 'voter';
  countyId?: string;
}

/** The login worked but the session is not the expected role: never use it. */
export class WrongSessionError extends Error {
  constructor(tierId: string) {
    super(`${tierId} gave the simulator's passkey a session of another role or county`);
    this.name = 'WrongSessionError';
  }
}

/** `shared`, or InterruptedError as soon as `signal` aborts (`shared` itself is not cancelled). */
function untilAborted(shared: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new InterruptedError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => reject(new InterruptedError());
    signal.addEventListener('abort', onAbort, { once: true });
    shared.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error as Error);
      },
    );
  });
}

/**
 * One logged-in person at one tier: its authenticator (restored from sim-data) and its session
 * token (memory only). A 401 on a call triggers one re-login and one retry.
 *
 * Shared by concurrent users (a job and the automatic simulated registrar use the same registrar
 * session; site restructure B6): the login is single-flight (concurrent callers share one
 * /login/options + /login/verify pair), and a 401 re-logs in only if the token that got it is still
 * the current one, since another caller may already have renewed it.
 */
export class ActorSession {
  readonly tierId: string;
  readonly va: VirtualAuthenticator;
  readonly #client: TierClient;
  readonly #expected: ExpectedSession;
  #token: string | null = null;
  #loggingIn: Promise<void> | null = null;

  constructor(
    client: TierClient,
    tierId: string,
    va: VirtualAuthenticator,
    expected: ExpectedSession,
  ) {
    this.#client = client;
    this.tierId = tierId;
    this.va = va;
    this.#expected = expected;
  }

  get loggedIn(): boolean {
    return this.#token !== null;
  }

  /**
   * Logs in, or joins the login already in flight. The shared login runs under the signal of the
   * caller that started it; a joiner whose own signal is still live starts a fresh one if that
   * login was interrupted. Every caller stops waiting as soon as its OWN signal aborts (review F3:
   * the automatic registrar's close() must not wait out a job's login); the shared login carries
   * on for its other waiters.
   */
  async login(signal: AbortSignal): Promise<void> {
    for (;;) {
      if (signal.aborted) throw new InterruptedError();
      this.#loggingIn ??= this.#doLogin(signal).finally(() => {
        this.#loggingIn = null;
      });
      try {
        await untilAborted(this.#loggingIn, signal);
        return;
      } catch (error) {
        if (!(error instanceof InterruptedError) || signal.aborted) throw error;
      }
    }
  }

  async #doLogin(signal: AbortSignal): Promise<void> {
    this.#token = null;
    const result = await loginWith(this.#client, this.tierId, this.va, signal);
    const s = result.session;
    if (
      s.role !== this.#expected.role ||
      (this.#expected.countyId !== undefined && s.countyId !== this.#expected.countyId)
    ) {
      throw new WrongSessionError(this.tierId);
    }
    this.#token = result.token;
  }

  /** The current token, logging in (or joining a login in flight) while there is none. */
  async #currentToken(signal: AbortSignal): Promise<string> {
    while (this.#token === null || this.#loggingIn !== null) await this.login(signal);
    return this.#token;
  }

  async call<T>(request: Omit<TierCall<T>, 'token'>, signal: AbortSignal): Promise<T> {
    const used = await this.#currentToken(signal);
    try {
      return await this.#client.call(this.tierId, { ...request, token: used }, signal);
    } catch (error) {
      if (!(error instanceof TierError) || error.status !== 401) throw error;
    }
    // Re-login only if nobody renewed the session since this call used it.
    if (this.#token === used) await this.login(signal);
    const token = await this.#currentToken(signal);
    return this.#client.call(this.tierId, { ...request, token }, signal);
  }

  forget(): void {
    this.#token = null;
  }
}
