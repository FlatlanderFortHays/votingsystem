// Count (DESIGN 8.6, 12, 20; Phase 5b spec 8.5): the simulator, as the federal election admin and
// as the trustees, runs the whole count of a closed simulator election through the tiers' public
// APIs, checking every step the way the website does:
//   1. sign in as the federal election admin;
//   2. read federal's election and verify its manifest and records against the PINNED key;
//   3. (CLOSED) wait for the states and counties to close;
//   4. (CLOSED) start the count (record 5 and federal's signed count basis);
//   5. verify the count basis (checkCountBasis) and wait until every tier that agrees with it has
//      re-checked and accepted it;
//   6. each trustee's decryption shares, made by the trustee CLI's own `trustee:decrypt` code and
//      uploaded as the election admin. With a lying trustee, that trustee first uploads its file
//      with one share moved by k*G (its proof unchanged): federal must refuse it (invalid_share,
//      THREAT_MODEL S16), then the honest file completes the count;
//   7. wait for every tier's signed results (each entry verified against the tier's pinned key);
//   8. (TALLYING) certify (record 6), retrying while federal says results_missing;
//   9. compare the counted numbers with the simulator's own tally from its votes files: simulated
//      choices + untallied + votes by people on the site = counted.
// Pressing it again resumes from wherever the election is (CLOSED, TALLYING or CERTIFIED). Logs
// carry ids, counts and codes only: never a share, a title or a team name, and never trustee:decrypt's
// own output lines.
import { randomInt } from 'node:crypto';
import { access, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { decodePoint, encodePoint, mulBase } from '@vs/crypto/ballot';
import {
  basisShareTargets,
  checkCountBasis,
  manifestExpectations,
  verifyElectionRecordChain,
  verifyResultEntry,
  verifySignedManifest,
  type VerifiedElectionRecord,
} from '@vs/crypto/election';
import {
  agreeingTiers,
  compareWithSimulated,
  CountViewSchema,
  ElectionDetailSchema,
  headlineContest,
  listCounties,
  listTiers,
  listTrustees,
  resolveCountyResult,
  stateOfCounty,
  TierElectionStatusSchema,
  TierResultsSchema,
  type CountBasis,
  type ElectionDetail,
  type ElectionManifest,
  type ElectionState,
  type ResultBody,
  type SimCountRequest,
  type SimCountResult,
  type SimCountSummary,
  type SimShareRefusal,
  type TierInfo,
  type TierResults,
  type TierRole,
  type TrusteeSharesFile,
} from '@vs/shared';
import { readTrusteeSharesFile, SHARES_FILE_SUFFIX } from '@vs/trustee/decrypt';
import { followerClosed } from './close.js';
import type { SimContext } from './context.js';
import { SimJobError, sleep, throwIfAborted } from './errors.js';
import type { JobControl } from './jobs.js';
import { runSetup } from './setup.js';
import { SimDataError } from './store.js';
import { TierError } from './tiers.js';

export const COUNT_STEPS = 9;
/** A trustee's secret share file in its election folder (trustee:keygen --all writes these). */
export const SHARE_FILE_SUFFIX = '.share.json';

/** The trustees' share files of an election (the Count route checks they all exist). */
export function trusteeShareFiles(
  sim: Pick<SimContext, 'cfg' | 'trusteesDir'>,
  electionId: string,
): { trusteeId: string; path: string }[] {
  const dir = join(sim.trusteesDir, electionId);
  return listTrustees(sim.cfg).map((t) => ({
    trusteeId: t.id,
    path: join(dir, `${t.id}${SHARE_FILE_SUFFIX}`),
  }));
}

/** Whether every trustee's share file of the election is still there. */
export async function trusteeShareFilesPresent(
  sim: Pick<SimContext, 'cfg' | 'trusteesDir'>,
  electionId: string,
): Promise<boolean> {
  for (const f of trusteeShareFiles(sim, electionId)) {
    try {
      await access(f.path);
    } catch {
      return false;
    }
  }
  return true;
}

/** Federal's election with its manifest and records verified against the pinned key. */
export interface VerifiedElection {
  detail: ElectionDetail;
  state: ElectionState;
  manifest: ElectionManifest | null;
  manifestHash: string | null;
  records: VerifiedElectionRecord[];
}

/** Reads federal's GET /elections/:id and verifies it as the browser does. */
export async function readVerifiedElection(
  sim: SimContext,
  electionId: string,
  signal: AbortSignal,
): Promise<VerifiedElection> {
  let detail: ElectionDetail;
  try {
    detail = await sim.client.call(
      sim.cfg.federal.id,
      { method: 'GET', path: `/elections/${electionId}`, schema: ElectionDetailSchema },
      signal,
    );
  } catch (error) {
    if (error instanceof TierError && error.status === 404) {
      throw new SimJobError('tier_error', `federal does not know ${electionId}`);
    }
    throw error;
  }
  const refuse = (reason: string): SimJobError => {
    sim.log('warn', "federal's election records do not verify", { electionId, code: reason });
    return new SimJobError(
      'tier_error',
      `federal's records of ${electionId} do not verify (${reason})`,
    );
  };
  if (detail.electionId !== electionId) throw refuse('wrong_election');
  let expected;
  try {
    expected = manifestExpectations(sim.cfg, electionId);
  } catch {
    throw refuse('no_pinned_key');
  }
  let manifest: ElectionManifest | null = null;
  let manifestHash: string | null = null;
  if (detail.manifest !== null) {
    const m = verifySignedManifest(detail.manifest, expected);
    if (!m.ok) throw refuse(m.reason);
    manifest = m.manifest;
    manifestHash = m.manifestHash;
  }
  const chain = verifyElectionRecordChain(detail.records, {
    federalPublicKey: expected.federalPublicKey,
    electionId,
    manifestHash,
  });
  if (!chain.ok) throw refuse(chain.reason);
  const state = chain.head?.state;
  if (state === undefined) throw refuse('no_records');
  return { detail, state, manifest, manifestHash, records: chain.verified };
}

/** One tier's results, every entry verified (pinned key, election, basis, scope). */
export interface TierResultCheck {
  tierId: string;
  answered: boolean;
  /** Verified result bodies of this tier, by county. */
  bodies: Map<string, ResultBody>;
  /** Every county of the tier's scope has a verified result. */
  complete: boolean;
  /** The tier's own view of the basis (null: no valid answer). */
  basis: TierResults['basis'] | null;
}

export function checkTierResults(
  tier: TierInfo,
  answer: TierResults | null,
  input: { electionId: string; basisHash: string },
): TierResultCheck {
  const bodies = new Map<string, ResultBody>();
  if (answer === null || answer.tier !== tier.id || answer.electionId !== input.electionId) {
    return { tierId: tier.id, answered: false, bodies, complete: false, basis: null };
  }
  if (tier.publicKey !== null) {
    for (const entry of answer.results) {
      const check = verifyResultEntry(entry, {
        tierId: tier.id,
        tierPublicKey: tier.publicKey,
        electionId: input.electionId,
        basisHash: input.basisHash,
        countyIds: tier.scope,
      });
      if (check.ok) bodies.set(check.body.countyId, check.body);
    }
  }
  return {
    tierId: tier.id,
    answered: true,
    bodies,
    complete: tier.scope.every((c) => bodies.has(c)),
    basis: answer.basis,
  };
}

/** GET /results?election= at one tier (one try; null when it does not answer validly). */
async function fetchResults(
  sim: SimContext,
  tierId: string,
  electionId: string,
  signal: AbortSignal,
): Promise<TierResults | null> {
  try {
    return await sim.client.call(
      tierId,
      {
        method: 'GET',
        path: `/results?election=${encodeURIComponent(electionId)}`,
        schema: TierResultsSchema,
        maxTries: 1,
      },
      signal,
    );
  } catch (error) {
    if (!(error instanceof TierError)) throw error;
    return null;
  }
}

/** A trustee's shares file with one share moved by k*G (k in 1..9), its proof unchanged. */
export function falseShares(file: TrusteeSharesFile): TrusteeSharesFile {
  const shares = file.shares.map((s) => ({ ...s, proof: { ...s.proof } }));
  const i = randomInt(shares.length);
  const k = BigInt(randomInt(1, 10));
  const target = shares[i];
  if (target === undefined) throw new Error('no share to change');
  target.share = encodePoint(decodePoint(target.share).add(mulBase(k)));
  return { ...file, shares };
}

const ROLE_ORDER: readonly TierRole[] = ['county', 'state', 'federal'];

export async function runCount(
  sim: SimContext,
  control: JobControl,
  request: SimCountRequest,
): Promise<SimCountResult> {
  const signal = control.signal;
  const { electionId, lyingTrustee } = request;
  const federalId = sim.cfg.federal.id;
  const tiers = listTiers(sim.cfg);
  const followers = tiers.filter((t) => t.kind !== 'federal');
  const path = (suffix: string): string => `/elections/${electionId}${suffix}`;
  let step = 0;
  const advance = (text: string): void => {
    step = Math.min(step + 1, COUNT_STEPS);
    control.progress({ step: text, done: step - 1, total: COUNT_STEPS });
  };
  const skip = (): void => {
    step = Math.min(step + 1, COUNT_STEPS);
    control.progress({ done: step, total: COUNT_STEPS });
  };

  // 1. the federal election admin
  advance('Signing in as the federal election admin');
  await runSetup(sim, control, { admin: true, registrars: false });
  control.progress({ done: step, total: COUNT_STEPS });
  const admin = sim.admin;
  if (admin === null) throw new SimJobError('setup_failed', 'no federal admin session');

  // 2. the election, verified
  throwIfAborted(signal);
  advance('Checking the election');
  control.election(electionId);
  let election = await readVerifiedElection(sim, electionId, signal);
  if (
    election.state !== 'CLOSED' &&
    election.state !== 'TALLYING' &&
    election.state !== 'CERTIFIED'
  ) {
    throw new SimJobError('not_closed', `${electionId} is ${election.state}: close voting first`);
  }
  const federalPublicKey = manifestExpectations(sim.cfg, electionId).federalPublicKey;

  // 3. the followers close (a lagging one is not a failure: the count looks at them itself)
  if (election.state === 'CLOSED') {
    advance('Waiting for the states and counties to close');
    const closed = new Set<string>();
    const deadline = Date.now() + sim.followTimeoutMs;
    for (;;) {
      throwIfAborted(signal);
      await Promise.all(
        followers
          .filter((t) => !closed.has(t.id))
          .map(async (t) => {
            try {
              const status = await sim.client.call(
                t.id,
                {
                  method: 'GET',
                  path: `/election-status/${electionId}`,
                  schema: TierElectionStatusSchema,
                  maxTries: 1,
                },
                signal,
              );
              if (followerClosed(t.id, electionId, status, federalPublicKey)) closed.add(t.id);
            } catch (error) {
              if (!(error instanceof TierError)) throw error;
            }
          }),
      );
      control.progress({
        step: `Waiting for the states and counties to close (${closed.size} of ${followers.length})`,
      });
      if (closed.size === followers.length || Date.now() >= deadline) break;
      await sleep(sim.pollIntervalMs, signal);
    }
  } else {
    skip();
  }

  // 4. start the count: record 5 and federal's signed count basis
  if (election.state === 'CLOSED') {
    throwIfAborted(signal);
    advance('Starting the count');
    // Federal refuses (409 followers_closing) while a state or county has not applied Closed yet,
    // for a minute after Close voting: wait and try again until then (review F4).
    const closingDeadline = Date.now() + 90_000;
    for (;;) {
      try {
        await admin.call(
          {
            method: 'POST',
            path: path('/start-count'),
            body: { confirm: true },
            schema: CountViewSchema,
            once: true,
          },
          signal,
        );
        sim.log('info', 'count started', { electionId });
        break;
      } catch (error) {
        if (
          error instanceof TierError &&
          error.status === 409 &&
          error.errorCode === 'followers_closing' &&
          Date.now() < closingDeadline
        ) {
          await sleep(sim.pollIntervalMs, signal);
          continue;
        }
        // Someone else started it: carry on from where it is.
        if (
          !(error instanceof TierError) ||
          error.status !== 409 ||
          error.errorCode !== 'invalid_state'
        ) {
          throw error;
        }
        break;
      }
    }
    election = await readVerifiedElection(sim, electionId, signal);
  } else {
    skip();
  }
  const recordFive = election.records.find((r) => r.record.seq === 5);
  if (recordFive === undefined || election.manifest === null || election.manifestHash === null) {
    throw new SimJobError('not_closed', `federal's records of ${electionId} show no count started`);
  }
  const manifest = election.manifest;

  // 5. the count basis, verified, and re-checked by every tier that agrees with it
  throwIfAborted(signal);
  advance('Checking the count basis');
  const firstView = await sim.client.call(
    federalId,
    { method: 'GET', path: path('/count'), schema: CountViewSchema },
    signal,
  );
  const basisCheck = checkCountBasis(firstView.basis, {
    cfg: sim.cfg,
    federalPublicKey,
    electionId,
    manifest,
    manifestHash: election.manifestHash,
    tallyingRecord: { record: recordFive.record, recordHash: recordFive.recordHash },
  });
  if (!basisCheck.ok) {
    throw new SimJobError(
      'basis_refused',
      `federal's count basis does not verify (${basisCheck.reason}${basisCheck.countyId !== null ? `, ${basisCheck.countyId}` : ''})`,
    );
  }
  const basis: CountBasis = basisCheck.basis;
  const basisHash = basisCheck.basisHash;
  const agreeing = agreeingTiers(basis);
  const mustConfirm = followers.filter((t) => agreeing.has(t.id));
  {
    const accepted = new Set<string>();
    const warned = new Set<string>();
    const deadline = Date.now() + sim.followTimeoutMs;
    for (;;) {
      throwIfAborted(signal);
      const answers = await Promise.all(
        followers.map(async (t) => ({ t, r: await fetchResults(sim, t.id, electionId, signal) })),
      );
      for (const { t, r } of answers) {
        if (r === null || r.tier !== t.id || r.electionId !== electionId) continue;
        const b = r.basis;
        if (b.status === 'accepted' && b.basisHash !== basisHash) {
          throw new SimJobError(
            'basis_equivocation',
            `${t.id} holds another count basis than the one federal serves`,
          );
        }
        if (b.status === 'refused') {
          if (agreeing.has(t.id)) {
            throw new SimJobError(
              'basis_refused',
              `${t.id} refused the count basis: ${b.reason ?? 'refused'}`,
            );
          }
          if (!warned.has(t.id)) {
            warned.add(t.id);
            sim.log('warn', 'an odd tier refused the count basis', {
              electionId,
              tierId: t.id,
              reason: b.reason ?? 'refused',
            });
          }
        }
        if (b.status === 'accepted' && agreeing.has(t.id)) accepted.add(t.id);
      }
      control.progress({
        step: `Checking the count basis (${accepted.size} of ${mustConfirm.length} states and counties re-checked it)`,
      });
      if (accepted.size === mustConfirm.length) break;
      if (Date.now() >= deadline) {
        const missing = mustConfirm.filter((t) => !accepted.has(t.id)).map((t) => t.id);
        throw new SimJobError(
          'count_unconfirmed',
          `not every tier that agrees with the count basis re-checked it in time (missing: ${missing.join(', ')})`,
        );
      }
      await sleep(sim.pollIntervalMs, signal);
    }
  }

  // 6. the trustees' decryption shares
  const targets = basisShareTargets(basis);
  if (targets.length > 0 && election.state !== 'CERTIFIED') {
    throwIfAborted(signal);
    advance("The trustees' decryption shares");
    const view = await sim.client.call(
      federalId,
      { method: 'GET', path: path('/count'), schema: CountViewSchema },
      signal,
    );
    const dir = join(sim.trusteesDir, electionId);
    const trustees = listTrustees(sim.cfg);
    for (const [i, trustee] of trustees.entries()) {
      throwIfAborted(signal);
      const T = trustee.id;
      control.progress({
        step: `The trustees' decryption shares (${i + 1} of ${trustees.length}: ${T})`,
      });
      if (view.trustees.find((x) => x.trusteeId === T)?.shares != null) continue; // already there
      const file = await trusteeSharesFile(sim, dir, T, electionId, basisHash, signal);
      if (T === lyingTrustee) {
        let accepted = false;
        try {
          await admin.call(
            {
              method: 'POST',
              path: path('/shares'),
              body: falseShares(file),
              schema: CountViewSchema,
              once: true,
            },
            signal,
          );
          accepted = true;
        } catch (error) {
          if (
            !(error instanceof TierError) ||
            error.status !== 400 ||
            error.errorCode !== 'invalid_share'
          ) {
            throw error;
          }
          sim.log('info', 'false share refused', { electionId, trusteeId: T });
        }
        if (accepted) {
          throw new SimJobError('lie_accepted', 'federal accepted a false decryption share');
        }
      }
      try {
        await admin.call(
          {
            method: 'POST',
            path: path('/shares'),
            body: file,
            schema: CountViewSchema,
            once: true,
          },
          signal,
        );
        sim.log('info', 'decryption shares uploaded', { electionId, trusteeId: T });
      } catch (error) {
        if (
          !(error instanceof TierError) ||
          error.status !== 409 ||
          error.errorCode !== 'shares_exist'
        ) {
          throw error;
        }
      }
    }
  } else {
    skip();
  }

  // 7. every tier's signed results
  throwIfAborted(signal);
  advance("Waiting for every tier's results");
  {
    const done = new Set<string>();
    const deadline = Date.now() + sim.followTimeoutMs;
    for (;;) {
      throwIfAborted(signal);
      await Promise.all(
        tiers
          .filter((t) => !done.has(t.id))
          .map(async (t) => {
            const check = checkTierResults(t, await fetchResults(sim, t.id, electionId, signal), {
              electionId,
              basisHash,
            });
            if (check.complete) done.add(t.id);
          }),
      );
      control.progress({
        step: `Waiting for every tier's results (${done.size} of ${tiers.length} tiers)`,
      });
      if (done.size === tiers.length || Date.now() >= deadline) break;
      await sleep(sim.pollIntervalMs, signal);
    }
  }

  // 8. certify (record 6)
  election = await readVerifiedElection(sim, electionId, signal);
  if (election.state === 'TALLYING') {
    throwIfAborted(signal);
    advance('Certifying');
    const deadline = Date.now() + sim.followTimeoutMs;
    for (;;) {
      throwIfAborted(signal);
      try {
        await admin.call(
          {
            method: 'POST',
            path: path('/certify'),
            body: { confirm: true },
            schema: ElectionDetailSchema,
            once: true,
          },
          signal,
        );
        sim.log('info', 'election certified', { electionId });
        break;
      } catch (error) {
        if (!(error instanceof TierError) || error.status !== 409) throw error;
        const code = error.errorCode;
        if (code === 'invalid_state') break; // certified meanwhile
        if (code === 'results_missing') {
          if (Date.now() >= deadline) {
            throw new SimJobError(
              'results_missing',
              'federal still misses a tier result it needs to certify (results_missing)',
            );
          }
          await sleep(sim.pollIntervalMs, signal);
          continue;
        }
        if (code === 'results_mismatch') {
          throw new SimJobError(
            'results_mismatch',
            "federal refuses to certify: a tier's result differs from its count (results_mismatch)",
          );
        }
        if (code === 'basis_refused') {
          throw new SimJobError(
            'basis_refused',
            'federal refuses to certify: a tier refused the count basis (basis_refused)',
          );
        }
        if (code === 'shares_missing') {
          throw new SimJobError(
            'shares_missing',
            "federal refuses to certify: a trustee's decryption shares are missing (shares_missing)",
          );
        }
        throw error;
      }
    }
    election = await readVerifiedElection(sim, electionId, signal);
  } else {
    skip();
  }
  const certified = election.records.some((r) => r.record.seq === 6 && r.record.to === 'CERTIFIED');
  if (!certified) {
    throw new SimJobError('tier_error', `federal's records of ${electionId} show no certification`);
  }

  // 9. the simulator's own tally next to the counted numbers
  throwIfAborted(signal);
  advance("Comparing with the simulator's own tally");
  const checks = new Map<string, TierResultCheck>();
  await Promise.all(
    tiers.map(async (t) => {
      checks.set(
        t.id,
        checkTierResults(t, await fetchResults(sim, t.id, electionId, signal), {
          electionId,
          basisHash,
        }),
      );
    }),
  );
  const published = tiers.filter((t) => checks.get(t.id)?.complete === true).length;
  const counted: { countyId: string; contests: NonNullable<ResultBody['contests']> }[] = [];
  for (const county of basis.counties) {
    const roleTier: Record<TierRole, string> = {
      county: county.countyId,
      state: stateOfCounty(sim.cfg, county.countyId),
      federal: federalId,
    };
    const results = {} as Record<TierRole, ResultBody | null>;
    for (const role of ROLE_ORDER) {
      results[role] = checks.get(roleTier[role])?.bodies.get(county.countyId) ?? null;
    }
    const resolved = resolveCountyResult({ county, results });
    if (resolved.status === 'counted' && resolved.contests !== null) {
      counted.push({ countyId: county.countyId, contests: resolved.contests });
    }
  }
  const headlineId = headlineContest(sim.cfg).contestId;
  const headline =
    manifest.contests.find((c) => c.contestId === headlineId) ?? manifest.contests[0];
  const simulated: SimCountSummary['simulated'] = [];
  for (const c of listCounties(sim.cfg)) {
    // Aggregates only (review F2): the per-team split stays in the local votes file.
    let chosen = 0;
    let untallied = 0;
    try {
      const file = await sim.store.readVotes(electionId, c.id);
      if (file !== null && headline !== undefined) {
        for (const n of Object.values(file.tally[headline.contestId] ?? {})) chosen += n;
        untallied = file.untallied;
      }
    } catch (error) {
      if (!(error instanceof SimDataError)) throw error;
      sim.log('warn', 'votes file not read', { electionId, countyId: c.id, code: error.code });
    }
    simulated.push({ countyId: c.id, simulated: chosen, untallied });
  }
  const comparison = compareWithSimulated({
    headline: { contestId: headline?.contestId ?? headlineId },
    counted,
    simulated,
  });
  const finalView = await sim.client.call(
    federalId,
    { method: 'GET', path: path('/count'), schema: CountViewSchema },
    signal,
  );
  const refusals: SimShareRefusal[] = finalView.refusals.map((r) => ({
    trusteeId: r.trusteeId,
    countyId: r.countyId,
    contestId: r.contestId,
    optionId: r.optionId,
    at: r.at,
  }));
  const summary: SimCountSummary = {
    finishedAt: sim.now().toISOString(),
    basisHash,
    certified,
    refusals,
    simulated,
  };
  await sim.store.writeCount(electionId, summary);
  sim.counts.set(electionId, summary);
  control.progress({ done: COUNT_STEPS, total: COUNT_STEPS });
  sim.log('info', 'count finished', {
    electionId,
    counted: counted.length,
    refusals: refusals.length,
    published,
    tiers: tiers.length,
  });
  return {
    kind: 'count',
    electionId,
    basisHash,
    counties: basis.counties.map((c) => ({
      countyId: c.countyId,
      outcome: c.outcome,
      oddTier: c.oddTier,
      reason: c.reason,
    })),
    refusals,
    results: { published, total: tiers.length },
    certified,
    comparison: {
      counted: comparison.counted,
      simulated: comparison.simulated,
      untallied: comparison.untallied,
      people: comparison.people,
    },
  };
}

/**
 * The trustee's `<trustee>.shares.json` for this basis: made by the trustee CLI's own
 * `trustee:decrypt` when it is not there yet, then read and checked with its reader. A file left
 * unreadable (a stop or a full disk mid-write by an older version) or made for another basis is
 * derivable, so it is deleted and made again once (review F6). Its output lines are never logged.
 */
async function trusteeSharesFile(
  sim: SimContext,
  dir: string,
  trusteeId: string,
  electionId: string,
  basisHash: string,
  signal: AbortSignal,
): Promise<TrusteeSharesFile> {
  const file = join(dir, `${trusteeId}${SHARES_FILE_SUFFIX}`);
  const failed = (): SimJobError =>
    new SimJobError('trustee_decrypt_failed', `trustee:decrypt for ${trusteeId} failed`);
  const runCli = async (): Promise<void> => {
    const argv = [
      '--share',
      join(dir, `${trusteeId}${SHARE_FILE_SUFFIX}`),
      '--federal',
      sim.tierUrl(sim.cfg.federal.id),
      '--out',
      dir,
      '--config',
      sim.configPath,
    ];
    for (const t of listTiers(sim.cfg)) {
      if (t.kind !== 'federal') argv.push('--tier-url', `${t.id}=${sim.tierUrl(t.id)}`);
    }
    const lines: string[] = [];
    let exit: number;
    try {
      exit = await sim.runDecrypt(
        argv,
        (l) => lines.push(l),
        (l) => lines.push(l),
        { fetch: sim.fetch },
      );
    } catch {
      throw failed();
    }
    throwIfAborted(signal);
    if (exit === 2) {
      throw new SimJobError(
        'basis_refused',
        `trustee ${trusteeId} refuses the count basis (trustee:decrypt)`,
      );
    }
    if (exit !== 0) throw failed();
  };
  for (let attempt = 0; ; attempt++) {
    let exists = true;
    try {
      await access(file);
    } catch {
      exists = false;
    }
    if (!exists) await runCli();
    let shares: TrusteeSharesFile | null = null;
    try {
      shares = await readTrusteeSharesFile(file);
    } catch {
      shares = null;
    }
    if (
      shares !== null &&
      shares.electionId === electionId &&
      shares.trusteeId === trusteeId &&
      shares.basisHash === basisHash
    ) {
      return shares;
    }
    if (attempt > 0 || !exists) {
      throw shares === null
        ? failed()
        : new SimJobError(
            'trustee_decrypt_failed',
            `the decryption shares of ${trusteeId} are for another count basis`,
          );
    }
    // A stale or broken file from an earlier run: the path is the election's own trustee folder.
    sim.log('warn', 'trustee shares file replaced', { electionId, trusteeId });
    try {
      await rm(file, { force: true });
    } catch {
      throw failed();
    }
  }
}
