// The voting passkey (DESIGN 10.1 item 2; spec 4.8): a SEPARATE passkey per voter per election,
// created with a fresh random user handle (never stored) and the section 6 rules (same RP ID, UV
// required, discoverable, EdDSA/ES256/RS256, no attestation). Its public key is stored ONLY in the
// roster under the alias, never in the login passkeys table; a new key revokes the alias's old one.
// The roster entry is pushed to the state and federal before the call answers: 200 once both
// stored it, else 503 roster_not_stored (the key stays stored; the retry loop pushes it). Phase 5a:
// only a voter registered for the election's year (its manifest's year) gets one.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { bytesToB64u } from '@vs/crypto/ledger';
import {
  HttpError,
  isUniqueViolation,
  parseOrBadRequest,
  withTransaction,
  type PoolClient,
} from '@vs/server-core';
import {
  consumeChallenge,
  deleteOpenVotingKeyChallenges,
  deleteStaleChallenges,
  insertChallenge,
  newUserHandle,
  passkeyExists,
  registrationOptions,
  sessionStillValid,
  verifyRegistration,
} from '@vs/server-core/auth';
import { readElectionYear } from '@vs/server-core/lifecycle';
import {
  applyRosterChange,
  lockAlias,
  requireOpenElection,
  scrubbedError,
  stateRefusal,
} from '@vs/server-core/voting';
import {
  manifestYear,
  MAX_VOTING_KEYS_PER_ALIAS,
  votingKeyUserName,
  VotingKeyOptionsRequestSchema,
  VotingKeyVerifyRequestSchema,
  type VotingKeyOptionsResponse,
  type VotingKeyVerifyResponse,
} from '@vs/shared';
import { aliasOf, requireRegisteredFor } from './aliases.js';
import type { CountyVotingDeps } from './extension.js';
import { pushRosterEntry } from './roster-push.js';

const noAlias = (): HttpError =>
  new HttpError(409, 'no_alias', 'open your ballot first (GET /me/ballot) to get an alias');
const keyLimit = (): HttpError =>
  new HttpError(
    409,
    'voting_key_limit',
    `at most ${MAX_VOTING_KEYS_PER_ALIAS} voting passkeys per voter and election`,
  );
const credentialExists = (): HttpError =>
  new HttpError(409, 'credential_exists', 'this passkey is already registered');

async function keysEver(
  q: PoolClient | CountyVotingDeps['ctx']['pool'],
  electionId: string,
  alias: string,
): Promise<number> {
  const { rows } = await q.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM roster_keys WHERE election_id = $1 AND alias = $2',
    [electionId, alias],
  );
  return rows[0]?.n ?? 0;
}

async function credentialKnown(
  q: CountyVotingDeps['ctx']['pool'],
  credentialId: string,
): Promise<boolean> {
  if (await passkeyExists(q, credentialId)) return true;
  const { rows } = await q.query('SELECT 1 FROM roster_keys WHERE credential_id = $1', [
    credentialId,
  ]);
  return rows.length > 0;
}

export function registerVotingKeyRoutes(app: FastifyInstance, d: CountyVotingDeps): void {
  const { ctx, auth } = d;
  const rp = { origin: ctx.web.origin, rpId: ctx.web.rpId };

  async function options(request: FastifyRequest): Promise<VotingKeyOptionsResponse> {
    d.limit.votingKey(request);
    const session = await auth.requireSession(request, ['voter']);
    d.limit.votingKeyAccount(request, session.principalId);
    const { electionId } = parseOrBadRequest(VotingKeyOptionsRequestSchema, request.body);
    const open = await requireOpenElection(ctx.pool, electionId, ctx.now());
    await requireRegisteredFor(ctx.pool, session.principalId, manifestYear(open.manifest));
    const alias = await aliasOf(ctx.pool, session.principalId, electionId);
    if (alias === null) throw noAlias();
    if ((await keysEver(ctx.pool, electionId, alias)) >= MAX_VOTING_KEYS_PER_ALIAS) {
      throw keyLimit();
    }
    d.budget.votingKey.check(request, ctx.tier.id);
    const now = ctx.now();
    const challenge = await withTransaction(ctx.pool, async (client) => {
      await deleteStaleChallenges(client, now);
      await deleteOpenVotingKeyChallenges(client, session.sessionId);
      return insertChallenge(client, {
        flow: 'voting_key',
        principalId: session.principalId,
        sessionId: session.sessionId,
        electionId,
        now,
        ttlMs: ctx.env.webauthnChallengeTtlMs,
      });
    });
    const name = votingKeyUserName(open.manifest);
    const generated = await registrationOptions({
      rpId: rp.rpId,
      userName: name,
      userDisplayName: name,
      // Fresh and never stored: the voting passkey can never be matched to the login passkey.
      userHandle: newUserHandle(),
      challenge: challenge.challenge,
      exclude: [],
    });
    return {
      challengeId: challenge.id,
      options: generated as unknown as VotingKeyOptionsResponse['options'],
    };
  }

  async function verify(request: FastifyRequest): Promise<VotingKeyVerifyResponse> {
    const body = parseOrBadRequest(VotingKeyVerifyRequestSchema, request.body);
    const now = ctx.now();
    // 1. The challenge is spent whatever happens next (autocommit).
    const challenge = await consumeChallenge(ctx.pool, body.challengeId, 'voting_key', now);
    if (challenge === null || challenge.electionId === null || challenge.principalId === null) {
      throw new HttpError(400, 'challenge_invalid', 'the challenge is unknown, used or expired');
    }
    const electionId = challenge.electionId;
    // 2. Only the session that started the ceremony may finish it.
    const session = await auth.requireSession(request, ['voter']);
    if (
      challenge.sessionId !== session.sessionId ||
      challenge.principalId !== session.principalId
    ) {
      throw new HttpError(401, 'unauthenticated', 'the ceremony belongs to another session');
    }
    // 3. Verify (outside any transaction).
    const credential = await verifyRegistration({
      response: body.response,
      challenge: challenge.challenge,
      rp,
    });
    if (credential === null) {
      throw new HttpError(400, 'registration_failed', 'the passkey response did not verify');
    }
    // 4. A login passkey or another election's voting key can never become this voting key.
    if (await credentialKnown(ctx.pool, credential.credentialId)) throw credentialExists();
    // 5. Store it in the roster under the alias, with its board entry, atomically.
    let stored: { countyBoardSeq: number };
    try {
      stored = await withTransaction(ctx.pool, async (client) => {
        // Lock order as everywhere in authn: the principal first (recovery revokes sessions under
        // this lock), so the session check below cannot miss a recovery or a logout.
        await client.query('SELECT 1 FROM principals WHERE id = $1 FOR NO KEY UPDATE', [
          session.principalId,
        ]);
        const live = await sessionStillValid(client, {
          sessionId: session.sessionId,
          principalId: session.principalId,
          now,
          idleMs: ctx.env.sessionIdleMs,
        });
        if (!live)
          throw new HttpError(401, 'session_expired', 'the session has ended; log in again');
        const year = await readElectionYear(client, electionId);
        if (year === null) throw stateRefusal(null);
        await requireRegisteredFor(client, session.principalId, year);
        const alias = await aliasOf(client, session.principalId, electionId);
        if (alias === null) throw noAlias();
        await lockAlias(client, electionId, alias);
        if ((await keysEver(client, electionId, alias)) >= MAX_VOTING_KEYS_PER_ALIAS) {
          throw keyLimit();
        }
        const applied = await applyRosterChange(
          client,
          ctx.board,
          {
            body: {
              electionId,
              countyId: ctx.tier.id,
              alias,
              credentials: [
                {
                  credentialId: credential.credentialId,
                  publicKey: bytesToB64u(credential.publicKey),
                  algorithm: credential.algorithm,
                },
              ],
            },
            countyBoardSeq: null,
            accepted: ['OPEN'],
          },
          now,
        );
        await client.query(
          'INSERT INTO roster_pushes (county_board_seq, election_id, created_at) VALUES ($1, $2, $3)',
          [applied.countyBoardSeq, electionId, now],
        );
        // The finished ceremony row tied this session to the election: gone with the commit.
        await client.query('DELETE FROM webauthn_challenges WHERE id = $1', [challenge.id]);
        return { countyBoardSeq: applied.countyBoardSeq };
      });
    } catch (error) {
      if (isUniqueViolation(error, 'roster_keys_pkey')) throw credentialExists();
      throw scrubbedError(error);
    }
    d.budget.votingKey.spend(request, ctx.tier.id);
    // 6. Both receivers must store it before the voter may cast.
    const acks = await pushRosterEntry(ctx, d.peers, stored.countyBoardSeq);
    if (!acks.state || !acks.federal) {
      throw new HttpError(
        503,
        'roster_not_stored',
        'Your voting passkey is stored at your county; the state or federal database has not ' +
          'stored it yet. It is retried automatically.',
      );
    }
    return {
      electionId,
      countyId: ctx.tier.id,
      credentialId: credential.credentialId,
      boardSeq: stored.countyBoardSeq,
      ready: true,
    };
  }

  app.post('/me/voting-key/options', async (request) => options(request));
  app.post('/me/voting-key/verify', async (request) => verify(request));
}
