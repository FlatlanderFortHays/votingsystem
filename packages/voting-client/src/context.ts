// Loading and verifying the ballot (DESIGN 8.4, 10.4): the county's view (alias, next seq, voting
// keys, its stored manifest) and federal's election detail, both checked against the keys pinned
// in config before anything is encrypted.
import {
  manifestExpectations,
  verifyElectionRecordChain,
  verifySignedManifest,
} from '@vs/crypto/election';
import {
  ballotStyleSpecFromManifest,
  ElectionDetailSchema,
  MyBallotResponseSchema,
  type BallotStyleSpec,
  type ElectionManifest,
  type ElectionState,
  type MyBallotResponse,
} from '@vs/shared';
import { tiersForCounty, type CountyTiers, type VotingClientEnv } from './env.js';
import { ManifestRefusedError, TierCallError } from './errors.js';
import { tierRequest } from './http.js';
import { fetchAliasBallots, type TierNewest } from './sync.js';

export interface BallotContest {
  contestId: string;
  title: string;
  options: { optionId: string; label: string }[];
}

export interface BallotContext {
  electionId: string;
  countyId: string;
  alias: string;
  title: string;
  opensAt: string;
  closesAt: string;
  manifest: ElectionManifest; // verified
  manifestHash: string;
  jointKey: string; // base64url, from the verified manifest
  style: BallotStyleSpec; // ballotStyleSpecFromManifest(manifest, countyId)
  contests: BallotContest[]; // style order, labels from the manifest
  nextSeq: number;
  lastBallot: { seq: number; tc: string } | null;
  votingKeys: { credentialId: string; boardSeq: number; ready: boolean }[];
  votingKeysLeft: number;
  seqLimit: number | null;
  tiers: CountyTiers;
  /** Each tier's newest (seq, tc) for the alias: the county's from GET /me/ballot, the state's
   *  and federal's from GET /ballots?alias=. See ballotSync: a new ballot is encrypted only when
   *  all three agree. */
  tierNewest: TierNewest;
}

export interface MyBallotInput {
  countyId: string;
  electionId: string;
  token: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** GET /me/ballot?election= at the county (issues the alias on the first call). */
export async function fetchMyBallot(
  env: VotingClientEnv,
  i: MyBallotInput,
): Promise<MyBallotResponse> {
  const my = await tierRequest(env, i.countyId, {
    method: 'GET',
    path: `/me/ballot?election=${encodeURIComponent(i.electionId)}`,
    token: i.token,
    schema: MyBallotResponseSchema,
    ...(i.timeoutMs !== undefined ? { timeoutMs: i.timeoutMs } : {}),
    ...(i.signal !== undefined ? { signal: i.signal } : {}),
  });
  if (my.electionId !== i.electionId || my.countyId !== i.countyId) {
    throw new TierCallError(i.countyId, 'bad_response', 200, 'bad_response');
  }
  return my;
}

/**
 * The election's state from federal's lifecycle records (public, no session), verified as a chain
 * against the pinned federal key; null when federal has no manifest yet or the records do not
 * verify. The ballot page uses it to tell a signed-out voter that voting has closed (a county ends
 * every voter session when it applies CLOSED) instead of asking them to sign in.
 */
export async function federalElectionState(
  env: VotingClientEnv,
  electionId: string,
  signal?: AbortSignal,
): Promise<ElectionState | null> {
  const detail = await tierRequest(env, env.cfg.federal.id, {
    method: 'GET',
    path: `/elections/${encodeURIComponent(electionId)}`,
    schema: ElectionDetailSchema,
    ...(signal !== undefined ? { signal } : {}),
  });
  if (detail.electionId !== electionId || detail.manifest === null) return null;
  const expected = manifestExpectations(env.cfg, electionId);
  const federal = verifySignedManifest(detail.manifest, expected);
  if (!federal.ok) return null;
  const chain = verifyElectionRecordChain(detail.records, {
    federalPublicKey: expected.federalPublicKey,
    electionId,
    manifestHash: federal.manifestHash,
  });
  return chain.ok ? (chain.head?.state ?? null) : null;
}

/** The contests of a verified manifest's style, in style order, with the manifest's labels. */
export function ballotContests(
  manifest: ElectionManifest,
  style: BallotStyleSpec,
): BallotContest[] {
  return style.contests.map((spec) => {
    const contest = manifest.contests.find((c) => c.contestId === spec.contestId);
    if (contest === undefined) throw new Error(`manifest has no contest ${spec.contestId}`);
    return {
      contestId: contest.contestId,
      title: contest.title,
      options: spec.options.map((optionId) => {
        const option = contest.options.find((o) => o.optionId === optionId);
        return { optionId, label: option?.label ?? optionId };
      }),
    };
  });
}

/**
 * GET /me/ballot at the county and GET /elections/:id at federal, in parallel; then:
 * 1. the county's signedManifest verifies (verifySignedManifest with manifestExpectations(cfg,
 *    electionId)) else ManifestRefusedError('county_manifest_refused');
 * 2. federal's detail: its manifest verifies the same way and its lifecycle records verify as a
 *    chain against the pinned federal key, else 'federal_manifest_refused';
 * 3. the two manifest hashes are equal, else 'manifest_differs';
 * 4. federal's verified records end in OPEN, else 'not_open';
 * 5. the state's and federal's newest ballot for the alias (GET /ballots?alias=), so the caller
 *    can tell with ballotSync whether all three tiers agree before it encrypts anything.
 * TierCallErrors pass through unchanged.
 */
export async function loadBallotContext(
  env: VotingClientEnv,
  i: { countyId: string; electionId: string; token: string; signal?: AbortSignal },
): Promise<BallotContext> {
  const { cfg } = env;
  const { countyId, electionId } = i;
  const tiers = tiersForCounty(cfg, countyId);
  const [my, detail] = await Promise.all([
    fetchMyBallot(env, i),
    tierRequest(env, tiers.federal, {
      method: 'GET',
      path: `/elections/${encodeURIComponent(electionId)}`,
      schema: ElectionDetailSchema,
      ...(i.signal !== undefined ? { signal: i.signal } : {}),
    }),
  ]);

  const expected = manifestExpectations(cfg, electionId);

  const county = verifySignedManifest(my.signedManifest, expected);
  if (!county.ok) {
    throw new ManifestRefusedError('county_manifest_refused', `${county.reason}: ${county.detail}`);
  }

  if (detail.electionId !== electionId || detail.manifest === null) {
    throw new ManifestRefusedError(
      'federal_manifest_refused',
      'federal has no published manifest for this election',
    );
  }
  const federal = verifySignedManifest(detail.manifest, expected);
  if (!federal.ok) {
    throw new ManifestRefusedError(
      'federal_manifest_refused',
      `${federal.reason}: ${federal.detail}`,
    );
  }
  const chain = verifyElectionRecordChain(detail.records, {
    federalPublicKey: expected.federalPublicKey,
    electionId,
    manifestHash: federal.manifestHash,
  });
  if (!chain.ok) {
    throw new ManifestRefusedError(
      'federal_manifest_refused',
      `lifecycle record ${chain.index + 1}: ${chain.reason}: ${chain.detail}`,
    );
  }

  if (county.manifestHash !== federal.manifestHash) {
    throw new ManifestRefusedError(
      'manifest_differs',
      "the county's manifest is not the one federal published",
    );
  }

  const state = chain.head?.state ?? null;
  if (state !== 'OPEN') {
    throw new ManifestRefusedError('not_open', `federal's records say ${String(state)}, not OPEN`);
  }

  // Every tier's newest ballot for the alias (the county's is in its GET /me/ballot answer).
  const alias = {
    electionId,
    countyId,
    alias: my.alias,
    ...(i.signal ? { signal: i.signal } : {}),
  };
  const [stateView, federalView] = await Promise.all([
    fetchAliasBallots(env, tiers.state, alias),
    fetchAliasBallots(env, tiers.federal, alias),
  ]);
  const tierNewest: TierNewest = {
    county: my.lastBallot === null ? null : { seq: my.lastBallot.seq, tc: my.lastBallot.tc },
    state: stateView.newest,
    federal: federalView.newest,
  };

  const manifest = county.manifest;
  const style = ballotStyleSpecFromManifest(manifest, countyId);
  return {
    electionId,
    countyId,
    alias: my.alias,
    title: manifest.title,
    opensAt: manifest.opensAt,
    closesAt: manifest.closesAt,
    manifest,
    manifestHash: county.manifestHash,
    jointKey: manifest.jointKey,
    style,
    contests: ballotContests(manifest, style),
    nextSeq: my.nextSeq,
    lastBallot: my.lastBallot === null ? null : { seq: my.lastBallot.seq, tc: my.lastBallot.tc },
    votingKeys: my.votingKeys.map((k) => ({
      credentialId: k.credentialId,
      boardSeq: k.boardSeq,
      ready: k.ready,
    })),
    votingKeysLeft: my.votingKeysLeft,
    seqLimit: my.seqLimit,
    tiers,
    tierNewest,
  };
}
