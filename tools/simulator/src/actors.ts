// Passkey ceremonies as separate people (DESIGN 6, 20): each actor (the federal admin, a county
// registrar, a simulated voter) has its own VirtualAuthenticator and talks to the tier exactly as
// the website does: POST /passkeys/register/options + /verify with an enrollment code, then
// POST /login/options + /verify. Sessions live in memory only. Nothing here logs or returns a code
// or a token to anyone but its caller.
import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/server';
import {
  LoginOptionsResponseSchema,
  LoginVerifyResponseSchema,
  PasskeyRegisterOptionsResponseSchema,
  PasskeyRegisterVerifyResponseSchema,
  type LoginVerifyResponse,
  type PasskeyRegisterVerifyResponse,
} from '@vs/shared';
import { VirtualAuthenticator, type PersistedCredential } from '@vs/virtual-authenticator';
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

/** Enrolls a new passkey in `va` with a one-time enrollment code (the /enroll page's ceremony). */
export async function enrollWithCode(
  client: TierClient,
  tierId: string,
  va: VirtualAuthenticator,
  enrollmentCode: string,
  signal: AbortSignal,
): Promise<PasskeyRegisterVerifyResponse> {
  const options = await client.call(
    tierId,
    {
      method: 'POST',
      path: '/passkeys/register/options',
      body: { enrollmentCode },
      schema: PasskeyRegisterOptionsResponseSchema,
    },
    signal,
  );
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

/**
 * One logged-in person at one tier: its authenticator (restored from sim-data) and its session
 * token (memory only). A 401 on a call triggers one re-login and one retry.
 */
export class ActorSession {
  readonly tierId: string;
  readonly va: VirtualAuthenticator;
  readonly #client: TierClient;
  readonly #expected: ExpectedSession;
  #token: string | null = null;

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

  async login(signal: AbortSignal): Promise<void> {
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

  async call<T>(request: Omit<TierCall<T>, 'token'>, signal: AbortSignal): Promise<T> {
    if (this.#token === null) await this.login(signal);
    try {
      return await this.#client.call(
        this.tierId,
        { ...request, token: this.#token as string },
        signal,
      );
    } catch (error) {
      if (!(error instanceof TierError) || error.status !== 401) throw error;
    }
    await this.login(signal);
    return this.#client.call(this.tierId, { ...request, token: this.#token as string }, signal);
  }

  forget(): void {
    this.#token = null;
  }
}
