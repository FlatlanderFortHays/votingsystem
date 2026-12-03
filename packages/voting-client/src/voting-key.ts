// The separate voting passkey (DESIGN 10.1): one per voter and election, created at the county,
// which stores its public key only in the roster and pushes it to the state and federal.
import {
  VotingKeyOptionsResponseSchema,
  VotingKeyVerifyResponseSchema,
  type MyBallotResponse,
  type RegistrationResponseJson,
  type WebAuthnCreationOptionsJson,
} from '@vs/shared';
import { fetchMyBallot } from './context.js';
import { envNow, envSleep, type VotingClientEnv } from './env.js';
import { TierCallError } from './errors.js';
import { tierRequest } from './http.js';

/** Creates a passkey from the county's options (the browser: navigator.credentials.create). */
export type CredentialCreator = (
  options: WebAuthnCreationOptionsJson,
) => Promise<RegistrationResponseJson>;

export interface CreatedVotingKey {
  credentialId: string;
  boardSeq: number | null; // null when the county answered 503 roster_not_stored
  ready: boolean; // stored at the county's state and at federal
}

/**
 * POST /me/voting-key/options -> create(options) -> POST /me/voting-key/verify. 200 -> ready.
 * 503 roster_not_stored -> the key is stored at the county but not yet at the state or federal:
 * { credentialId: response.id, boardSeq: null, ready: false } (the county keeps pushing it).
 * Every other error -> TierCallError.
 */
export async function createVotingKey(
  env: VotingClientEnv,
  i: {
    countyId: string;
    electionId: string;
    token: string;
    create: CredentialCreator;
    signal?: AbortSignal;
  },
): Promise<CreatedVotingKey> {
  const signal = i.signal !== undefined ? { signal: i.signal } : {};
  const options = await tierRequest(env, i.countyId, {
    method: 'POST',
    path: '/me/voting-key/options',
    body: { electionId: i.electionId },
    token: i.token,
    schema: VotingKeyOptionsResponseSchema,
    ...signal,
  });
  const response = await i.create(options.options);
  try {
    const verified = await tierRequest(env, i.countyId, {
      method: 'POST',
      path: '/me/voting-key/verify',
      body: { challengeId: options.challengeId, response },
      token: i.token,
      schema: VotingKeyVerifyResponseSchema,
      ...signal,
    });
    return { credentialId: verified.credentialId, boardSeq: verified.boardSeq, ready: true };
  } catch (error) {
    if (
      error instanceof TierCallError &&
      error.status === 503 &&
      error.code === 'roster_not_stored'
    ) {
      return { credentialId: response.id, boardSeq: null, ready: false };
    }
    throw error;
  }
}

/**
 * Polls GET /me/ballot every `pollMs` until the voting key `credentialId` is listed as ready.
 * Throws TierCallError(kind 'timeout', code 'voting_key_not_ready') after `maxWaitMs`
 * (null: until aborted).
 */
export async function waitForVotingKeyReady(
  env: VotingClientEnv,
  i: {
    countyId: string;
    electionId: string;
    token: string;
    credentialId: string;
    pollMs: number;
    maxWaitMs: number | null;
    signal?: AbortSignal;
  },
): Promise<MyBallotResponse> {
  const start = envNow(env);
  for (;;) {
    const my = await fetchMyBallot(env, i);
    if (my.votingKeys.some((k) => k.credentialId === i.credentialId && k.ready)) return my;
    const waited = envNow(env) - start;
    if (i.maxWaitMs !== null && waited >= i.maxWaitMs) {
      throw new TierCallError(i.countyId, 'timeout', null, 'voting_key_not_ready');
    }
    const wait = i.maxWaitMs === null ? i.pollMs : Math.min(i.pollMs, i.maxWaitMs - waited);
    await envSleep(env, Math.max(0, wait), i.signal);
  }
}
