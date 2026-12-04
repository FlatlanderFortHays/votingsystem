// Simulate voting (DESIGN 10, 20; Phase 4b spec 6.2): every selected simulated voter of the chosen
// simulator election (Phase 5a: the one the request names, else the newest OPEN one) signs in with
// its own login passkey, gets its alias, creates a separate voting passkey and casts one ballot to
// its county, state and federal, checking all three signed confirmations. The ballot flow itself is
// @vs/voting-client's runVote: the very functions the website's ballot page calls, in the same
// order, so the simulator literally runs the website's logic (load and verify the ballot, voting
// key, encrypt in memory, sign the cast challenge, cast to all three in parallel, verify each
// confirmation against the PINNED tier key).
//
// Only voters registered for the election's year (Phase 5a: manifestYear of the verified manifest)
// with a login passkey are eligible: the county gives no one else an alias or a voting key.
//
// Turnout per county is drawn once per election (55-85%, sim.random) and kept in
// sim-data/votes/<electionId>/<countyId>.json, with which voters were selected and how far each
// got. Pressing the button again tops up the selection after new registrations and skips every
// voter who already voted. Each choice is drawn from the county's popularity in sim-data: it is
// never sent to any tier except encrypted, and is dropped after the cast (only the ground-truth
// tally counts are kept). Ballot randomness always comes from @vs/crypto randomBytes (the env
// passes no rng), never from sim.random.
//
// Logs carry county ids, counts and error codes only: never an alias, a credential id, a tracking
// code, a choice, a token or a key.
import type { PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/server';
import {
  manifestExpectations,
  verifyElectionRecordChain,
  verifySignedManifest,
} from '@vs/crypto/election';
import {
  ElectionDetailSchema,
  listCounties,
  manifestYear,
  SIM_VOTE,
  type CountyInfo,
  type ElectionState,
  type RegistrationResponseJson,
  type SimVoteCounty,
  type SimVoteResult,
} from '@vs/shared';
import type { PersistedCredential, VirtualAuthenticator } from '@vs/virtual-authenticator';
import {
  AbortedError,
  BallotSyncError,
  ManifestRefusedError,
  TierCallError,
  TIER_ROLES,
  type AssertionSigner,
  type BallotContext,
  type Choices,
  type CredentialCreator,
  type VoteDriver,
  type VoteRunResult,
  type VotingClientEnv,
  type WebAuthnAssertion,
} from '@vs/voting-client';
import { loginWith, newAuthenticator, WrongSessionError } from './actors.js';
import { forEachLimited, type SimContext } from './context.js';
import { InterruptedError, SimJobError, throwIfAborted } from './errors.js';
import type { JobControl } from './jobs.js';
import { drawChoice, uniform, type Random } from './popularity.js';
import { loadVoters } from './register.js';
import {
  registrationFor,
  SIM_VOTES_FORMAT,
  type SimElectionFile,
  type SimVoteEntry,
  type SimVoter,
  type SimVotesFile,
} from './store.js';
import { TierError } from './tiers.js';

const FAILURE_RE = /^[a-z0-9_]{1,64}$/;

/** A tier or client code as a votes-file failure code ([a-z0-9_]{1,64}). */
/** The failure code of a simulated voter whose ballot two of the three databases confirmed. */
export const PARTIAL_CAST = 'partial_cast';

export function failureCode(code: string): string {
  const c = code
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .slice(0, 64);
  return FAILURE_RE.test(c) ? c : 'failed';
}

/**
 * What federal's signed records say about an election: they must verify as a chain against the
 * PINNED federal key and, from KEY_CEREMONY on, be bound to the manifest federal publishes, which
 * must verify too. null when federal does not know the election or its records do not verify
 * (logged with the reason code). Other tier failures pass up.
 */
export async function federalElectionState(
  sim: SimContext,
  electionId: string,
  signal: AbortSignal,
): Promise<ElectionState | null> {
  return (await federalElection(sim, electionId, signal))?.state ?? null;
}

/**
 * federalElectionState plus the election's year from the verified manifest (null before
 * finalize). null when federal does not know the election or its records do not verify.
 */
export async function federalElection(
  sim: SimContext,
  electionId: string,
  signal: AbortSignal,
): Promise<{ state: ElectionState; year: number | null } | null> {
  let detail;
  try {
    detail = await sim.client.call(
      sim.cfg.federal.id,
      { method: 'GET', path: `/elections/${electionId}`, schema: ElectionDetailSchema },
      signal,
    );
  } catch (error) {
    if (error instanceof TierError && error.status === 404) return null;
    throw error;
  }
  const refused = (code: string): null => {
    sim.log('warn', "federal's election records do not verify", { electionId, code });
    return null;
  };
  if (detail.electionId !== electionId) return refused('wrong_election');
  let expected;
  try {
    expected = manifestExpectations(sim.cfg, electionId);
  } catch {
    return refused('no_pinned_key');
  }
  let manifestHash: string | null = null;
  let year: number | null = null;
  if (detail.manifest !== null) {
    const m = verifySignedManifest(detail.manifest, expected);
    if (!m.ok) return refused(m.reason);
    manifestHash = m.manifestHash;
    year = manifestYear(m.manifest);
  }
  const chain = verifyElectionRecordChain(detail.records, {
    federalPublicKey: expected.federalPublicKey,
    electionId,
    manifestHash,
  });
  if (!chain.ok) return refused(chain.reason);
  const state = chain.head?.state ?? null;
  return state === null ? null : { state, year };
}

/** The election Simulate voting and Close voting act on, with its year (the manifest's). */
export interface OpenElection {
  file: SimElectionFile;
  year: number;
}

/**
 * The election Simulate voting and Close voting act on (Phase 5a spec 7.3): `electionId` when
 * given (it must be in the simulator's elections index, its popularity file must still exist, and
 * its federal records must verify and end in OPEN), else the newest election of the index whose
 * records verify and end in OPEN. SimJobError no_open_election otherwise.
 */
export async function findOpenElection(
  sim: SimContext,
  signal: AbortSignal,
  electionId?: string,
): Promise<OpenElection> {
  const candidates =
    electionId === undefined
      ? sim.elections.map((e) => e.electionId)
      : sim.elections.some((e) => e.electionId === electionId)
        ? [electionId]
        : [];
  for (const id of candidates) {
    throwIfAborted(signal);
    const file = await sim.store.readElection(id);
    if (file === null) continue; // pruned (public mode): not one the simulator can vote in
    const federal = await federalElection(sim, id, signal);
    if (federal?.state === 'OPEN') return { file, year: federal.year ?? file.year };
  }
  throw new SimJobError(
    'no_open_election',
    electionId === undefined
      ? 'no simulator election is open: create a new election first'
      : `${electionId} is not an open simulator election`,
  );
}

/** The choice for every contest of the ballot, drawn from the county's popularity. */
export function chooseFromPopularity(
  election: SimElectionFile,
  ctx: Pick<BallotContext, 'countyId' | 'contests'>,
  random: Random,
): Choices {
  const out: Record<string, string> = {};
  for (const contest of ctx.contests) {
    const pop = election.contests.find((c) => c.contestId === contest.contestId);
    const shares = pop?.counties[ctx.countyId] ?? pop?.national ?? {};
    out[contest.contestId] = drawChoice(
      contest.options.map((o) => ({ optionId: o.optionId, share: shares[o.optionId] ?? 0 })),
      random,
    );
  }
  return out;
}

/** Copies a confirmation-checked assertion out of the virtual authenticator's JSON. */
function assertionOf(
  va: VirtualAuthenticator,
  challenge: Uint8Array,
  rpId: string,
  credentialId: string,
): WebAuthnAssertion {
  const r = va.signChallenge(challenge, { rpId, credentialId });
  return {
    credentialId: r.id,
    authenticatorData: r.response.authenticatorData,
    clientDataJSON: r.response.clientDataJSON,
    signature: r.response.signature,
  };
}

interface Plan {
  county: CountyInfo;
  file: SimVotesFile;
  eligible: number; // simulated voters with a login passkey, registered for the election year
  target: number;
}

type VoterOutcome = 'cast' | 'skipped' | 'failed';

/** Selects random unselected eligible voters (sim.random) until `target` are selected. */
function topUp(
  file: SimVotesFile,
  eligible: readonly SimVoter[],
  target: number,
  sim: SimContext,
): boolean {
  const selected = new Set(file.voters.map((v) => v.k));
  const pool = eligible.filter((v) => !selected.has(v.k)).map((v) => v.k);
  let changed = false;
  while (file.voters.length < target && pool.length > 0) {
    const i = Math.min(pool.length - 1, Math.floor(sim.random() * pool.length));
    const [k] = pool.splice(i, 1);
    file.voters.push({
      k: k as number,
      state: 'selected',
      votingKey: null,
      seq: null,
      tc: null,
      failure: null,
      updatedAt: sim.now().toISOString(),
    });
    changed = true;
  }
  return changed;
}

export async function runSimulateVoting(
  sim: SimContext,
  control: JobControl,
  request: { electionId?: string } = {},
): Promise<SimVoteResult> {
  const signal = control.signal;
  // Simulated voters sign in with their own passkeys: no simulator account is needed, but the
  // sim-data must belong to this demo database (sim_data_mismatch otherwise).
  control.progress({ step: 'Checking the simulator data', done: 0, total: 0 });
  await sim.store.openState(sim.instanceId, sim.now());

  control.progress({ step: 'Finding the open election' });
  const found = await findOpenElection(sim, signal, request.electionId);
  const election = found.file;
  const electionId = election.electionId;
  control.election(electionId);
  await sim.store.ensureDirs();
  await loadVoters(sim);

  // ---- per county: turnout (drawn once) and the selection (topped up to the target) ----
  const plans: Plan[] = [];
  for (const county of listCounties(sim.cfg)) {
    throwIfAborted(signal);
    const eligible = (sim.voters.get(county.id) ?? []).filter(
      (v) => v.credential !== null && registrationFor(v, found.year)?.status === 'registered',
    );
    let file = await sim.store.readVotes(electionId, county.id);
    let changed = false;
    if (file === null) {
      file = {
        format: SIM_VOTES_FORMAT,
        electionId,
        countyId: county.id,
        turnoutPct: uniform(sim.random, SIM_VOTE.turnoutMinPct, SIM_VOTE.turnoutMaxPct),
        voters: [],
        tally: {},
        untallied: 0,
      };
      changed = true;
    }
    const target = Math.round((eligible.length * file.turnoutPct) / 100);
    if (topUp(file, eligible, target, sim)) changed = true;
    if (changed) await sim.store.writeVotes(file);
    plans.push({ county, file, eligible: eligible.length, target });
  }
  // The status reads the live files (counts only); kept for every election a vote job ran on.
  sim.votes.set(electionId, new Map(plans.map((p) => [p.county.id, p.file])));

  const credentialOf = (countyId: string, k: number): PersistedCredential | null =>
    sim.voters.get(countyId)?.find((v) => v.k === k)?.credential ?? null;
  const tasks = plans.flatMap((plan) =>
    plan.file.voters.filter((v) => v.state !== 'voted').map((entry) => ({ plan, entry })),
  );

  const env: VotingClientEnv = {
    cfg: sim.cfg,
    tierUrl: sim.tierUrl,
    fetch: sim.fetch,
    headers: { origin: sim.web.origin },
    // No rng: ballot randomness is @vs/crypto randomBytes, as in the browser.
  };
  const save = (plan: Plan): Promise<void> => sim.store.writeVotes(plan.file);
  const mark = (entry: SimVoteEntry, patch: Partial<SimVoteEntry>): void => {
    Object.assign(entry, patch, { updatedAt: sim.now().toISOString() });
  };

  /** One voter's whole flow. Throws only what must stop the job. */
  const voteOne = async (plan: Plan, entry: SimVoteEntry): Promise<VoterOutcome> => {
    const countyId = plan.county.id;
    const fail = async (code: string): Promise<VoterOutcome> => {
      // A voter whose ballot already sits in two databases stays marked partial until it votes, so
      // it is counted in `untallied` exactly once (review F3).
      const failure = entry.failure === PARTIAL_CAST ? PARTIAL_CAST : failureCode(code);
      mark(entry, { state: 'failed', failure, seq: null, tc: null });
      await save(plan);
      sim.log('warn', 'simulated voter could not vote', { county: countyId, code: failure });
      return 'failed';
    };
    const loginCredential = credentialOf(countyId, entry.k);
    if (loginCredential === null) return fail('not_enrolled');

    // The voting key lives in its OWN authenticator, never the login one (whose discoverable
    // pick would choose the wrong key). A new key is made in a fresh authenticator each time.
    const holders = new Map<string, VirtualAuthenticator>();
    if (entry.votingKey !== null) {
      try {
        holders.set(entry.votingKey.credentialId, newAuthenticator(sim.web, [entry.votingKey]));
      } catch {
        // An unusable stored key: a new one is created.
      }
    }
    let created: PersistedCredential | null = null;
    const create: CredentialCreator = async (options) => {
      const va = newAuthenticator(sim.web);
      const response = va.createCredential(
        options as unknown as PublicKeyCredentialCreationOptionsJSON,
      );
      const [credential] = va.exportCredentials();
      if (credential === undefined) throw new Error('the authenticator holds no credential');
      holders.set(credential.credentialId, va);
      created = credential;
      return response as unknown as RegistrationResponseJson;
    };
    const sign: AssertionSigner = async ({ challenge, rpId, allowCredentialIds }) => {
      for (const id of allowCredentialIds) {
        const va = holders.get(id);
        if (va !== undefined) return assertionOf(va, challenge, rpId, id);
      }
      throw new Error('no voting key for this cast');
    };

    let result: VoteRunResult;
    try {
      const login = await loginWith(
        sim.client,
        countyId,
        newAuthenticator(sim.web, [loginCredential]),
        signal,
      );
      if (login.session.role !== 'voter' || login.session.countyId !== countyId) {
        throw new WrongSessionError(countyId);
      }
      const driver: VoteDriver = {
        countyId,
        electionId,
        token: login.token,
        create,
        sign,
        rpId: sim.web.rpId,
        heldKey: (active) => {
          const id = entry.votingKey?.credentialId;
          return id !== undefined && holders.has(id) && active.includes(id) ? id : null;
        },
        // Saved BEFORE anything is cast: a key the county holds is never lost.
        onKeyCreated: async (credentialId) => {
          const key: PersistedCredential | null = created;
          if (key === null || key.credentialId !== credentialId) {
            throw new Error('the created voting key is not the one the county stored');
          }
          mark(entry, { state: 'key_created', votingKey: key, failure: null, seq: null, tc: null });
          await save(plan);
        },
        choose: (ctx) => chooseFromPopularity(election, ctx, sim.random),
        schedule: sim.vote.retry,
        keyReadyPollMs: sim.vote.keyReadyPollMs,
        keyReadyTimeoutMs: sim.vote.keyReadyTimeoutMs,
        signal,
      };
      result = await sim.vote.runVote(env, driver);
    } catch (error) {
      if (signal.aborted || error instanceof InterruptedError || error instanceof AbortedError) {
        throw new InterruptedError();
      }
      if (error instanceof ManifestRefusedError) {
        throw new SimJobError(
          'manifest_refused',
          `the ballot of ${electionId} at ${countyId} does not verify (${error.reason})`,
        );
      }
      if (error instanceof TierCallError) return fail(error.code);
      if (error instanceof BallotSyncError) return fail(error.code);
      if (error instanceof TierError) return fail(error.errorCode ?? error.code);
      if (error instanceof WrongSessionError) return fail('wrong_session');
      sim.log('warn', 'simulated voter flow failed unexpectedly', {
        county: countyId,
        error: error instanceof Error ? error.name : typeof error,
      });
      return fail('client_error');
    }

    if (result.kind === 'cast') {
      if (!result.outcome.allConfirmed) {
        const bad = TIER_ROLES.map((r) => result.outcome.lines[r]).find(
          (l) => l.state !== 'confirmed',
        );
        // Confirmed by two of the three databases: the two-of-three count will count it, so it is
        // ground truth the simulator cannot attribute to a choice (untallied), never "a person on
        // the site" (review F3).
        const confirmed = TIER_ROLES.filter(
          (r) => result.outcome.lines[r].state === 'confirmed',
        ).length;
        if (confirmed >= 2) {
          if (entry.failure !== PARTIAL_CAST) plan.file.untallied += 1;
          sim.log('warn', 'simulated ballot reached only some databases', {
            county: countyId,
            code: failureCode(bad?.problem?.code ?? bad?.state ?? 'not_confirmed'),
          });
          return fail(PARTIAL_CAST);
        }
        return fail(bad?.problem?.code ?? bad?.state ?? 'not_confirmed');
      }
      // A re-cast supersedes the partial ballot: it is counted once, with its choice now.
      if (entry.failure === PARTIAL_CAST && plan.file.untallied > 0) plan.file.untallied -= 1;
      for (const [contestId, optionId] of Object.entries(result.choices)) {
        const counts = (plan.file.tally[contestId] ??= {});
        counts[optionId] = (counts[optionId] ?? 0) + 1;
      }
      mark(entry, { state: 'voted', seq: result.seq, tc: result.tc, failure: null });
      await save(plan);
      return 'cast';
    }
    // Already voted (an earlier run cast but stopped before saving, or another flow): it counts
    // only if all three tiers hold that ballot as the active one. Its choice was never added to
    // the tally (only a saved 'voted' entry has it), so it is counted as untallied: the ground
    // truth stays exact (sum(tally) + untallied = voted) instead of silently short.
    const bad = TIER_ROLES.map((r) => result.check[r]).find((l) => l.state !== 'active');
    if (bad !== undefined) return fail(bad.problem ?? `already_voted_${bad.state}`);
    const wasPartial = entry.failure === PARTIAL_CAST; // already counted in untallied
    mark(entry, { state: 'voted', seq: result.last.seq, tc: result.last.tc, failure: null });
    if (!wasPartial) plan.file.untallied += 1;
    await save(plan);
    return 'skipped';
  };

  // ---- vote, at most sim.vote.concurrency flows in flight ----
  let processed = 0;
  let castThisRun = 0;
  // `skipped` = selected voters who had already voted: those an earlier run recorded as voted
  // (not processed again) plus those this run finds already voted at all three tiers.
  let skipped = plans.reduce(
    (n, plan) => n + plan.file.voters.filter((v) => v.state === 'voted').length,
    0,
  );
  let failedThisRun = 0;
  control.progress({
    step: tasks.length === 0 ? 'Nobody left to vote' : `Voting (${tasks.length} voters)`,
    done: 0,
    total: tasks.length,
  });
  await forEachLimited(tasks, Math.max(1, sim.vote.concurrency), async ({ plan, entry }) => {
    throwIfAborted(signal);
    const outcome = await voteOne(plan, entry);
    if (outcome === 'cast') castThisRun += 1;
    else if (outcome === 'skipped') skipped += 1;
    else failedThisRun += 1;
    processed += 1;
    control.progress({
      step: `Voting in ${plan.county.name} (${processed} of ${tasks.length})`,
      done: processed,
      total: tasks.length,
    });
  });
  await sim.store.flush();

  const counties = plans.map((plan): SimVoteCounty => ({
    countyId: plan.county.id,
    enrolled: plan.eligible,
    turnoutPct: plan.file.turnoutPct,
    target: plan.target,
    voted: plan.file.voters.filter((v) => v.state === 'voted').length,
    failed: plan.file.voters.filter((v) => v.state === 'failed').length,
  }));
  sim.log('info', 'simulated voting finished', {
    electionId,
    counties: counties.length,
    cast: castThisRun,
    skipped,
    failed: failedThisRun,
  });
  if (processed > 0 && failedThisRun === processed) {
    throw new SimJobError(
      'voting_failed',
      `every simulated voter failed to vote in ${electionId} (${failedThisRun}); see the simulator log`,
    );
  }
  control.progress({ step: 'Voting done', done: processed, total: tasks.length });
  return { kind: 'vote', electionId, counties, castThisRun, skipped };
}
