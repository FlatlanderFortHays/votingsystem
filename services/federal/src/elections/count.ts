// Federal's count (Phase 5b spec 7.4; DESIGN 7, 8.6, 12; THREAT_MODEL S01-S03, S16, S23):
//   POST /elections/:id/start-count (admin; CLOSED -> TALLYING): a fresh look at every county's
//     three databases (gather.ts), the two-of-three rule per county, the agreed sealed totals
//     (federal's own copy, else fetched from an agreeing tier and checked against the agreed hash),
//     and federal's signed count basis, stored in the same transaction as record 5;
//   POST /elections/:id/shares (admin): one trustee's decryption shares (the trustee:decrypt file),
//     every proof verified against that trustee's key in the manifest and the basis totals; all or
//     nothing; a false share is refused (400 invalid_share naming county, contest and option) and
//     the attempt recorded in election_admin_actions (shares_refused), nothing else stored;
//   POST /elections/:id/certify (admin; TALLYING -> CERTIFIED): every state's and county's signed
//     results fetched and verified against its pinned key; every tier that agreed on a counted
//     county must publish exactly federal's numbers, then record 6;
//   GET /elections/:id/count (public): the basis, the shares and the refusals (count-view.ts).
// Every check is fail-closed: nothing is written on any refusal except the shares_refused row.
// Logs carry ids, counts, hashes and codes only (never a title, a team name or a share value).
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  basisShareTargets,
  checkCountBasis,
  countBasisHash,
  decryptCountyResult,
  signCountBasis,
  verifyResultEntry,
  verifyTrusteeShares,
} from '@vs/crypto/election';
import { bytesToB64u, totalsJsonHash, totalsToJson } from '@vs/crypto/ledger';
import {
  boardEntryToWire,
  clientRateLimiter,
  createSignedTierCheck,
  enforceClientRateLimit,
  HttpError,
  listTotalsRows,
  parseOrBadRequest,
  RATE_LIMITS,
  snapshotDigestWith,
  VISITOR_TOTAL_LIMITS,
  withClient,
  withTransaction,
  type PeerClient,
  type SessionInfo,
  type TierContext,
} from '@vs/server-core';
import {
  listStoredResults,
  listStoredShares,
  readStoredBasis,
  storeCountBasis,
  storeTrusteeShares,
  type CountExtension,
} from '@vs/server-core/count';
import {
  COUNT_LOOK_LOCK_KEY,
  listElectionRecords,
  readElectionHead,
} from '@vs/server-core/lifecycle';
import {
  agreeingRoles,
  CertifyRequestSchema,
  contestCountsEqual,
  COUNT_BASIS_FORMAT,
  CountBasisSchema,
  decideCountyOutcome,
  digestsEqual,
  ElectionIdSchema,
  MAX_TRUSTEE_SHARES,
  StartCountRequestSchema,
  TierResultsSchema,
  TierTotalsSchema,
  totalsFitStyle,
  TrusteeSharesFileSchema,
  type ContestCounts,
  type CountBasis,
  type CountBasisCounty,
  type CountTotals,
  type CountView,
  type ElectionDetail,
  type ElectionManifest,
  type TierResults,
  type TierRole,
  type TrusteeSharesFile,
} from '@vs/shared';
import { advance, lifecycleHead, requireState, runAction, type ElectionActor } from './actions.js';
import { readCountView } from './count-view.js';
import { gatherObservations } from './gather.js';

const READ_ONLY = { isolation: 'repeatable read', readOnly: true } as const;
/** How long after record 4 a follower still at OPEN refuses start-count (409 followers_closing)
 *  instead of being counted as the odd tier: several follow passes (ELECTION_SYNC_INTERVAL_MS is
 *  2 s in the demo, 5 s hosted). */
export const FOLLOWERS_CLOSING_GRACE_MS = 60_000;
const ElectionParamsSchema = z.strictObject({ electionId: ElectionIdSchema });

async function countViewOf(ctx: TierContext, electionId: string): Promise<CountView> {
  const view = await withTransaction(
    ctx.pool,
    (client) => readCountView(client, ctx.jurisdictions, electionId),
    READ_ONLY,
  );
  if (view === null) throw new HttpError(404, 'unknown_election', `no election ${electionId}`);
  return view;
}

/** The election's head outside any transaction: 404 unknown_election, 409 invalid_state. */
async function headInState(
  ctx: TierContext,
  electionId: string,
  state: 'CLOSED' | 'TALLYING',
): Promise<Awaited<ReturnType<typeof lifecycleHead>>> {
  const head = await readElectionHead(ctx.pool, electionId);
  if (head === null || head.last === null) {
    throw new HttpError(404, 'unknown_election', `no election ${electionId}`);
  }
  const withLast = { ...head, last: head.last };
  requireState(withLast, state);
  return withLast;
}

// ---------------------------------------------------------------------------------------------
// Start the count

/** The agreed totals of a non-withheld county: federal's own copy or an agreeing tier's. */
async function agreedTotals(
  ctx: TierContext,
  peers: PeerClient,
  electionId: string,
  county: { countyId: string; observations: CountBasisCounty['observations'] },
  agreed: NonNullable<CountBasisCounty['agreed']>,
): Promise<CountTotals | null> {
  const [countyObs, stateObs, federalObs] = county.observations;
  const hashOf = (t: CountTotals): string => bytesToB64u(totalsJsonHash(t));
  if (
    federalObs.status === 'ok' &&
    federalObs.digest !== null &&
    digestsEqual(federalObs.digest, agreed)
  ) {
    const own = totalsToJson(
      electionId,
      county.countyId,
      await listTotalsRows(ctx.pool, electionId, county.countyId),
    );
    if (hashOf(own) === agreed.totalsHash) return own;
  }
  for (const obs of [countyObs, stateObs]) {
    if (obs.status !== 'ok' || obs.digest === null || !digestsEqual(obs.digest, agreed)) continue;
    const answer = await peers.call(obs.tier, {
      method: 'GET',
      path: `/totals?election=${encodeURIComponent(electionId)}&county=${encodeURIComponent(county.countyId)}`,
      schema: TierTotalsSchema,
    });
    if (!answer.ok) continue;
    const t = answer.body;
    if (t.tier !== obs.tier || t.electionId !== electionId || t.countyId !== county.countyId) {
      continue;
    }
    if (hashOf(t.totals) === agreed.totalsHash) return t.totals;
  }
  return null;
}

export async function startCount(
  ctx: TierContext,
  peers: PeerClient,
  count: CountExtension,
  actor: ElectionActor,
  electionId: string,
): Promise<CountView> {
  const head = await headInState(ctx, electionId, 'CLOSED');
  if (head.manifest === null) throw new Error(`election ${electionId} is CLOSED with no manifest`);
  const manifest = head.manifest.signed.manifest;
  const manifestHash = head.manifest.manifestHash;
  const cfg = ctx.jurisdictions;
  const federalPublicKey = cfg.federal.publicKey;
  if (federalPublicKey === null) throw new Error('no pinned federal key in config');

  // The count-look lock (review F3), held from the look until record 5 has committed: the demo's
  // Simulate cheating takes it too, so no cheat lands between this look and record 5.
  return withClient(ctx.pool, async (lockClient, markBroken) => {
    await lockClient.query('SELECT pg_advisory_lock($1)', [COUNT_LOOK_LOCK_KEY]);
    try {
      return await startCountLocked(ctx, peers, count, actor, electionId, {
        manifest,
        manifestHash,
        federalPublicKey,
        recordFourHash: head.last.recordHash,
      });
    } finally {
      try {
        await lockClient.query('SELECT pg_advisory_unlock($1)', [COUNT_LOOK_LOCK_KEY]);
      } catch {
        markBroken(); // never return a connection that may still hold the lock
      }
    }
  });
}

async function startCountLocked(
  ctx: TierContext,
  peers: PeerClient,
  count: CountExtension,
  actor: ElectionActor,
  electionId: string,
  given: {
    manifest: ElectionManifest;
    manifestHash: string;
    federalPublicKey: string;
    recordFourHash: string;
  },
): Promise<CountView> {
  const { manifest, manifestHash, federalPublicKey } = given;
  const cfg = ctx.jurisdictions;
  // Re-read under the lock: another start-count may have finished while this one waited.
  const head = await headInState(ctx, electionId, 'CLOSED');
  if (head.last.recordHash !== given.recordFourHash) {
    throw new HttpError(409, 'invalid_state', `election ${electionId} changed; try again`);
  }

  // The fresh look, outside any transaction (peer calls take up to PEER_TIMEOUT_MS).
  const observations = await gatherObservations(ctx, peers, {
    electionId,
    manifest,
    manifestHash,
    recordFourHash: head.last.recordHash,
  });

  // A follower still at OPEN shortly after Close voting has only not pulled record 4 yet (its next
  // follow pass is seconds away). Counting now would withhold its counties for good (the basis is
  // append-only), so within the grace the count is refused instead (review F4). Past the grace a
  // tier still OPEN is treated like any other tier that is not closed: the odd one.
  const closedAt = Date.parse(head.last.signed.record.at);
  if (ctx.now().getTime() - closedAt < FOLLOWERS_CLOSING_GRACE_MS) {
    const lagging = new Set<string>();
    for (const triple of observations.values()) {
      for (const o of triple) {
        if (o.status === 'not_closed' && o.detail === 'state:OPEN') lagging.add(o.tier);
      }
    }
    if (lagging.size > 0) {
      throw new HttpError(
        409,
        'followers_closing',
        `${lagging.size} state or county database(s) have not applied Closed yet; try again in a few seconds`,
      );
    }
  }

  // Per county: the two-of-three rule and the agreed totals.
  type Draft = Omit<CountBasisCounty, 'observations'> & {
    observations: CountBasisCounty['observations'];
  };
  const counties: Draft[] = [];
  for (const style of manifest.ballotStyles) {
    const countyId = style.countyId;
    const obs = observations.get(countyId);
    if (obs === undefined) throw new Error(`no observations for ${countyId}`);
    const d = decideCountyOutcome(obs);
    const withheld = (reason: CountBasisCounty['reason']): Draft => ({
      countyId,
      observations: obs,
      outcome: 'withheld',
      oddTier: null,
      reason,
      agreed: null,
      totals: null,
    });
    if (d.outcome === 'withheld' || d.agreed === null) {
      counties.push(withheld(d.reason ?? 'no_majority'));
      continue;
    }
    const totals = await agreedTotals(
      ctx,
      peers,
      electionId,
      { countyId, observations: obs },
      d.agreed,
    );
    if (totals === null) {
      counties.push(withheld('totals_unavailable'));
      continue;
    }
    if (!totalsFit(manifest, countyId, totals, d.agreed.ballotCount)) {
      counties.push(withheld('totals_malformed'));
      continue;
    }
    counties.push({
      countyId,
      observations: obs,
      outcome: d.outcome,
      oddTier: d.oddTier,
      reason: null,
      agreed: d.agreed,
      totals,
    });
  }
  const targets = counties.reduce(
    (n, c) => n + (c.totals?.contests.reduce((m, k) => m + k.options.length, 0) ?? 0),
    0,
  );
  if (targets > MAX_TRUSTEE_SHARES) {
    throw new HttpError(
      409,
      'count_too_large',
      `the count has ${targets} share targets; at most ${MAX_TRUSTEE_SHARES} are supported`,
    );
  }

  await runAction(ctx, actor, 'start_count', async (client, now) => {
    const current = await lifecycleHead(client, electionId);
    requireState(current, 'CLOSED');
    if (current.manifest?.manifestHash !== manifestHash) {
      throw new Error(`election ${electionId}: the manifest changed during start-count`);
    }
    // Federal's own observations must still hold inside the transaction (ELECTION_LOCK_KEY).
    for (const c of counties) {
      const fed = c.observations[2];
      if (fed.status !== 'ok' || fed.digest === null) continue;
      const nowDigest = await snapshotDigestWith(client, electionId, c.countyId);
      if (!digestsEqual(nowDigest, fed.digest)) {
        throw new HttpError(
          409,
          'snapshot_changed',
          "federal's own database changed during the count's look; try again",
        );
      }
    }
    const seq = await advance(ctx, client, {
      electionId,
      prev: current.last,
      now,
      manifestHash,
    });
    const five = (await listElectionRecords(client, electionId)).find((r) => r.seq === 5);
    if (seq !== 5 || five === undefined) throw new Error(`start-count signed record ${seq}, not 5`);
    const basis: CountBasis = CountBasisSchema.parse({
      format: COUNT_BASIS_FORMAT,
      electionId,
      manifestHash,
      tallyingRecordHash: five.recordHash,
      at: five.signed.record.at,
      counties,
    });
    const signed = signCountBasis(basis, ctx.identity);
    // Federal checks its own output exactly as every verifier will (fail-closed: a 500, rolled back).
    const self = checkCountBasis(signed, {
      cfg,
      federalPublicKey,
      electionId,
      manifest,
      manifestHash,
      tallyingRecord: { record: five.signed.record, recordHash: five.recordHash },
    });
    if (!self.ok) {
      throw new Error(`federal's own count basis does not verify: ${self.reason} (${self.detail})`);
    }
    const basisHash = countBasisHash(basis);
    await storeCountBasis(client, ctx.board, { signed, basisHash, checks: [], storedAt: now });
    const n = (o: string): number => counties.filter((c) => c.outcome === o).length;
    return {
      electionId,
      detail: {
        seq: 5,
        basisHash,
        agreed: n('agreed'),
        twoOfThree: n('two_of_three'),
        withheld: n('withheld'),
      },
    };
  });
  // Withheld, disputed and empty counties get their results at once.
  await count.runForElection(electionId);
  return countViewOf(ctx, electionId);
}

/** The shared rule (every verifier applies it again through checkCountBasis); never throws. */
function totalsFit(
  manifest: ElectionManifest,
  countyId: string,
  totals: CountTotals,
  ballotCount: number,
): boolean {
  try {
    return totalsFitStyle(totals, manifest, countyId, ballotCount);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Share upload

const shareKey = (s: { countyId: string; contestId: string; optionId: string }): string =>
  `${s.countyId}/${s.contestId}/${s.optionId}`;

export async function uploadShares(
  ctx: TierContext,
  count: CountExtension,
  actor: ElectionActor,
  electionId: string,
  body: TrusteeSharesFile,
): Promise<{ status: 200 | 201; view: CountView }> {
  if (body.electionId !== electionId) {
    throw new HttpError(400, 'bad_request', 'the shares file is for another election');
  }
  const head = await headInState(ctx, electionId, 'TALLYING');
  if (head.manifest === null)
    throw new Error(`election ${electionId} is TALLYING with no manifest`);
  const manifest = head.manifest.signed.manifest;
  const stored = await readStoredBasis(ctx.pool, electionId);
  if (stored === null) throw new Error(`election ${electionId} is TALLYING with no count basis`);
  const basis = stored.signed.basis;
  const targets = basisShareTargets(basis);
  if (targets.length === 0) {
    throw new HttpError(409, 'no_shares_needed', 'no county has ballots in the count basis');
  }
  const trusteeId = body.trusteeId;
  if (!manifest.trustees.some((t) => t.trusteeId === trusteeId)) {
    throw new HttpError(400, 'unknown_trustee', `${trusteeId} is not a trustee of this election`);
  }
  if (body.basisHash !== stored.basisHash) {
    throw new HttpError(
      409,
      'basis_mismatch',
      `the shares were computed for count basis ${body.basisHash}, not ${stored.basisHash}`,
    );
  }
  const already = await listStoredShares(ctx.pool, electionId, trusteeId);
  if (already.length > 0) {
    const mine = new Map(already.map((r) => [shareKey(r.share), r.share]));
    const same =
      mine.size === body.shares.length &&
      body.shares.every((s) => {
        const have = mine.get(shareKey(s));
        return (
          have !== undefined &&
          have.share === s.share &&
          have.proof.a === s.proof.a &&
          have.proof.b === s.proof.b &&
          have.proof.z === s.proof.z
        );
      });
    if (same) return { status: 200, view: await countViewOf(ctx, electionId) };
    throw new HttpError(409, 'shares_exist', `the shares of ${trusteeId} are already stored`);
  }

  const check = verifyTrusteeShares({
    electionId,
    manifest,
    basis,
    trusteeId,
    shares: body.shares,
  });
  if (!check.ok) {
    switch (check.reason) {
      case 'shares_incomplete':
        throw new HttpError(400, 'shares_incomplete', check.detail);
      case 'unknown_trustee':
        throw new HttpError(400, 'unknown_trustee', check.detail);
      case 'wrong_trustee':
        throw new HttpError(400, 'bad_request', check.detail);
      case 'invalid_share': {
        const where = {
          countyId: check.countyId ?? 'unknown',
          contestId: check.contestId ?? 'unknown',
          optionId: check.optionId ?? 'unknown',
        };
        // THREAT_MODEL S16: even a refused attempt leaves an attributable row; nothing else of it
        // is stored.
        await runAction(ctx, actor, 'shares_refused', async () => ({
          electionId,
          detail: { trusteeId, ...where },
        }));
        ctx.log('warn', 'decryption share refused', {
          electionId,
          trusteeId,
          ...where,
          principalId: actor.principalId,
        });
        throw new HttpError(
          400,
          'invalid_share',
          `the share of ${trusteeId} for county ${where.countyId}, contest ${where.contestId}, option ${where.optionId} has no valid proof; nothing was stored`,
        );
      }
    }
  }

  const order = new Map(targets.map((t, i) => [shareKey(t), i]));
  const shares = [...body.shares].sort(
    (a, b) => (order.get(shareKey(a)) ?? 0) - (order.get(shareKey(b)) ?? 0),
  );
  await runAction(ctx, actor, 'shares', async (client, now) => {
    const current = await lifecycleHead(client, electionId);
    requireState(current, 'TALLYING');
    const { rows } = await client.query(
      'SELECT 1 FROM decryption_shares WHERE election_id = $1 AND trustee_id = $2 LIMIT 1',
      [electionId, trusteeId],
    );
    if (rows.length > 0) {
      throw new HttpError(409, 'shares_exist', `the shares of ${trusteeId} are already stored`);
    }
    await storeTrusteeShares(client, ctx.board, {
      electionId,
      trusteeId,
      basisHash: stored.basisHash,
      shares,
      storedAt: now,
    });
    return { electionId, detail: { trusteeId, shares: shares.length } };
  });

  const have = new Set((await listStoredShares(ctx.pool, electionId)).map((r) => r.trusteeId));
  if (manifest.trustees.every((t) => have.has(t.trusteeId))) {
    await count.runForElection(electionId);
  }
  return { status: 201, view: await countViewOf(ctx, electionId) };
}

// ---------------------------------------------------------------------------------------------
// Certify

export async function certify(
  ctx: TierContext,
  peers: PeerClient,
  count: CountExtension,
  actor: ElectionActor,
  electionId: string,
): Promise<string> {
  const head = await headInState(ctx, electionId, 'TALLYING');
  if (head.manifest === null)
    throw new Error(`election ${electionId} is TALLYING with no manifest`);
  const manifest = head.manifest.signed.manifest;
  const stored = await readStoredBasis(ctx.pool, electionId);
  if (stored === null) throw new Error(`election ${electionId} is TALLYING with no count basis`);
  const basis = stored.signed.basis;
  const basisHash = stored.basisHash;
  const cfg = ctx.jurisdictions;

  // 6. Every trustee's shares, when the count needs any.
  const shareRows = await listStoredShares(ctx.pool, electionId);
  if (basisShareTargets(basis).length > 0) {
    const have = new Set(shareRows.map((r) => r.trusteeId));
    const missing = manifest.trustees.map((t) => t.trusteeId).filter((id) => !have.has(id));
    if (missing.length > 0) {
      throw new HttpError(
        409,
        'shares_missing',
        `waiting for the decryption shares of ${missing.join(', ')}`,
      );
    }
  }

  // 7. Federal's own results.
  const countyIds = basis.counties.map((c) => c.countyId);
  const missingOwn = async (): Promise<string[]> => {
    const have = new Set((await listStoredResults(ctx.pool, electionId)).map((r) => r.countyId));
    return countyIds.filter((c) => !have.has(c));
  };
  if ((await missingOwn()).length > 0) await count.runForElection(electionId);
  const stillMissing = await missingOwn();
  if (stillMissing.length > 0) {
    throw new HttpError(
      409,
      'results_missing',
      `federal has not computed its result for ${stillMissing[0]} yet`,
    );
  }

  // 8. Federal's reference numbers: the decryption of the basis totals.
  const shares = shareRows.map((r) => r.share);
  const reference = new Map<string, ContestCounts>();
  for (const c of basis.counties) {
    if (c.outcome === 'withheld') continue;
    reference.set(
      c.countyId,
      decryptCountyResult({ electionId, manifest, basis, countyId: c.countyId, shares }),
    );
  }

  // 9. Every state's and county's results, at once.
  const tierIds = new Set<string>();
  for (const c of basis.counties) {
    tierIds.add(c.observations[0].tier);
    tierIds.add(c.observations[1].tier);
  }
  const answers = new Map<string, TierResults | null>();
  await Promise.all(
    [...tierIds].map(async (tierId) => {
      const r = await peers.call(tierId, {
        method: 'GET',
        path: `/results?election=${encodeURIComponent(electionId)}`,
        schema: TierResultsSchema,
      });
      answers.set(
        tierId,
        r.ok && r.body.tier === tierId && r.body.electionId === electionId ? r.body : null,
      );
    }),
  );

  // Federal's own result entries, checked the same way.
  const ownResults = new Map(
    (await listStoredResults(ctx.pool, electionId)).map((r) => [r.countyId, r]),
  );
  const ownEntry = async (countyId: string): Promise<unknown> => {
    const r = ownResults.get(countyId);
    if (r === undefined) return null;
    const entry = await ctx.board.get(ctx.pool, r.boardSeq);
    return entry === null ? null : boardEntryToWire(entry);
  };

  // 10. Every agreeing tier of every counted county must publish exactly federal's numbers.
  const tierKey = (tierId: string): string => {
    const t =
      tierId === cfg.federal.id
        ? cfg.federal
        : (cfg.states.find((s) => s.id === tierId) ??
          cfg.states.flatMap((s) => s.counties).find((c) => c.id === tierId));
    if (t?.publicKey == null) throw new Error(`no pinned key for ${tierId}`);
    return t.publicKey;
  };
  const scopeOf = (tierId: string, role: TierRole): string[] =>
    role === 'federal'
      ? countyIds
      : role === 'county'
        ? [tierId]
        : (cfg.states.find((s) => s.id === tierId)?.counties.map((c) => c.id) ?? []);
  let counted = 0;
  for (const c of basis.counties) {
    if (c.outcome === 'withheld') continue;
    counted += 1;
    const ref = reference.get(c.countyId)!;
    for (const role of agreeingRoles(c)) {
      const tierId = c.observations[role === 'county' ? 0 : role === 'state' ? 1 : 2].tier;
      let entry: unknown;
      if (role === 'federal') {
        entry = await ownEntry(c.countyId);
        if (entry === null) {
          throw new HttpError(
            409,
            'results_missing',
            `federal has not computed its result for ${c.countyId} yet`,
          );
        }
      } else {
        const answer = answers.get(tierId) ?? null;
        if (answer === null) {
          throw new HttpError(409, 'results_missing', `${tierId} did not answer`);
        }
        if (answer.basis.status === 'refused') {
          throw new HttpError(
            409,
            'basis_refused',
            `${tierId} refused the count basis (${answer.basis.reason ?? 'refused'})`,
          );
        }
        if (answer.basis.status === 'accepted' && answer.basis.basisHash !== basisHash) {
          throw new HttpError(409, 'results_mismatch', `${tierId} holds another count basis`);
        }
        const found =
          answer.basis.status === 'none'
            ? undefined
            : answer.results.find((e) => e.body.countyId === c.countyId);
        if (found === undefined) {
          throw new HttpError(
            409,
            'results_missing',
            `${tierId} has not published its result for ${c.countyId} yet`,
          );
        }
        entry = found;
      }
      const verified = verifyResultEntry(entry, {
        tierId,
        tierPublicKey: tierKey(tierId),
        electionId,
        basisHash,
        countyIds: scopeOf(tierId, role),
      });
      if (!verified.ok) {
        throw new HttpError(
          409,
          'results_mismatch',
          `${tierId}'s result for ${c.countyId} does not verify under its pinned key`,
        );
      }
      if (verified.body.countyId !== c.countyId) {
        throw new HttpError(
          409,
          'results_mismatch',
          `${tierId}'s result for ${c.countyId} names another county`,
        );
      }
      if (verified.body.status !== 'counted' || verified.body.contests === null) {
        throw new HttpError(
          409,
          'results_mismatch',
          `${tierId} says ${verified.body.status} for ${c.countyId}, but it agrees with the count basis`,
        );
      }
      if (!contestCountsEqual(verified.body.contests, ref)) {
        throw new HttpError(
          409,
          'results_mismatch',
          `${tierId}'s numbers for ${c.countyId} differ from federal's count`,
        );
      }
    }
  }
  const withheld = basis.counties.length - counted;

  // 11. Record 6.
  return runAction(ctx, actor, 'certify', async (client, now) => {
    const current = await lifecycleHead(client, electionId);
    requireState(current, 'TALLYING');
    const seq = await advance(ctx, client, {
      electionId,
      prev: current.last,
      now,
      manifestHash: current.manifest?.manifestHash ?? null,
    });
    return { electionId, detail: { seq, counted, withheld } };
  });
}

// ---------------------------------------------------------------------------------------------
// Routes

export function registerCountRoutes(
  app: FastifyInstance,
  ctx: TierContext,
  deps: {
    admin: (request: FastifyRequest) => Promise<SessionInfo>;
    count: CountExtension;
    peers: PeerClient;
    detailOf: (electionId: string) => Promise<ElectionDetail>;
  },
): void {
  const { admin, count, peers } = deps;
  const startLimiter = clientRateLimiter(RATE_LIMITS.startCount, ctx.env, {
    visitorTotal: VISITOR_TOTAL_LIMITS.startCount,
  });
  const sharesLimiter = clientRateLimiter(RATE_LIMITS.countShares, ctx.env, {
    visitorTotal: VISITOR_TOTAL_LIMITS.countShares,
  });
  const certifyLimiter = clientRateLimiter(RATE_LIMITS.certify, ctx.env);
  const viewLimiter = clientRateLimiter(RATE_LIMITS.countView, ctx.env);
  const signedTier = createSignedTierCheck({
    tier: ctx.tier,
    jurisdictions: ctx.jurisdictions,
    maxSkewMs: ctx.env.requestMaxSkewMs,
  });
  const electionIdOf = (request: FastifyRequest): string =>
    parseOrBadRequest(ElectionParamsSchema, request.params).electionId;

  app.get('/elections/:electionId/count', async (request): Promise<CountView> => {
    if (!signedTier(request)) enforceClientRateLimit(viewLimiter, request, ctx.env.webMode);
    return countViewOf(ctx, electionIdOf(request));
  });

  app.post('/elections/:electionId/start-count', async (request, reply) => {
    enforceClientRateLimit(startLimiter, request, ctx.env.webMode);
    const session = await admin(request);
    const electionId = electionIdOf(request);
    parseOrBadRequest(StartCountRequestSchema, request.body);
    const view = await startCount(ctx, peers, count, session, electionId);
    return reply.code(201).send(view);
  });

  app.post('/elections/:electionId/shares', async (request, reply) => {
    enforceClientRateLimit(sharesLimiter, request, ctx.env.webMode);
    const session = await admin(request);
    const electionId = electionIdOf(request);
    // A secret share file (vs-trustee-share/v1) fails this schema; nothing of it is logged.
    const body = parseOrBadRequest(TrusteeSharesFileSchema, request.body);
    const done = await uploadShares(ctx, count, session, electionId, body);
    return reply.code(done.status).send(done.view);
  });

  app.post('/elections/:electionId/certify', async (request): Promise<ElectionDetail> => {
    enforceClientRateLimit(certifyLimiter, request, ctx.env.webMode);
    const session = await admin(request);
    const electionId = electionIdOf(request);
    parseOrBadRequest(CertifyRequestSchema, request.body);
    return deps.detailOf(await certify(ctx, peers, count, session, electionId));
  });
}
