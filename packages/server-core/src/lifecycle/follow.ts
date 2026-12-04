// The election follow loop (DESIGN 7; spec 10): every state and county pulls federal's public
// election list and details, verifies everything against the federal key PINNED in its own config
// (never a key from the answer), verifies the manifest fully against config, and applies new
// lifecycle records strictly in sequence and forward-only, each as its own board entry. Federal's
// unsigned fields (state, manifestHash in the summary) are only hints for "is there anything new".
// A refused record or manifest writes nothing and is logged at error on every pass while it
// persists: it is either an attack (forged, replayed or regressed record, equivocation) or a
// misconfiguration. Federal never follows anyone.
import {
  manifestExpectations,
  manifestHash as computeManifestHash,
  verifyElectionRecordChain,
  verifyElectionRecordSignature,
  verifyManifestSignature,
  verifySignedManifest,
  type ManifestCheck,
  type ManifestExpectations,
  type RecordChainHead,
  type VerifiedElectionRecord,
} from '@vs/crypto/election';
import {
  ConfigError,
  ElectionDetailSchema,
  ElectionListSchema,
  MAX_ELECTION_LIST,
  stateRequiresManifest,
  type ElectionDetail,
  type ElectionState,
  type ElectionSummary,
  type SignedElectionRecord,
  type SignedManifest,
} from '@vs/shared';
import { BackgroundLoop } from '../background-loop.js';
import { withTransaction, type PoolClient } from '../db.js';
import type { TierContext, TierExtension } from '../extension.js';
import type { PeerClient, PeerResult } from '../peer-client.js';
import { runDemoYearSync, type DemoYearSyncReport } from './demo-year.js';
import {
  applyElectionRecord,
  ELECTION_LOCK_KEY,
  listElectionRecords,
  listUnfinishedElectionIds,
  readElectionHead,
  storeElectionManifest,
  type ElectionHead,
} from './store.js';

export interface ElectionSyncReport {
  /** Phase 5a: the year records, followed first in every pass (null: that step failed). */
  demoYear: DemoYearSyncReport | null;
  reachable: boolean; // federal answered the list call
  applied: {
    electionId: string;
    records: number;
    manifest: boolean;
    state: ElectionState | null;
  }[];
  refused: {
    electionId: string;
    what: 'manifest' | 'record' | 'conflict' | 'config';
    seq: number | null;
    // ManifestRejectReason | RecordRejectReason | 'record_conflict' | 'manifest_conflict' |
    // 'config_incomplete'
    reason: string;
    detail: string;
  }[];
}

type Refusal = ElectionSyncReport['refused'][number];

/**
 * Runs inside the follow loop's apply transaction, right after each applyElectionRecord stored a
 * record (e.g. the county deleting its alias links when CLOSED is applied, THREAT_MODEL S24). A
 * throw rolls the whole apply back; the next pass tries again.
 */
export type RecordAppliedHook = (client: PoolClient, signed: SignedElectionRecord) => Promise<void>;

function peerFailure(result: PeerResult<unknown>): Record<string, unknown> {
  if (result.ok) return {};
  return { kind: result.kind, status: result.status, message: result.message };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * One election of one pass. Returns normally for every peer or verification problem. `summary` is
 * null for an election this tier follows that federal's bounded list no longer shows: its detail
 * is always fetched.
 */
async function syncElection(
  ctx: TierContext,
  peers: PeerClient,
  federalPublicKey: string,
  id: string,
  summary: ElectionSummary | null,
  report: ElectionSyncReport,
  onRecordApplied: RecordAppliedHook | undefined,
): Promise<void> {
  const cfg = ctx.jurisdictions;
  const federalId = cfg.federal.id;
  const refuse = (r: Omit<Refusal, 'electionId'>, message: string): void => {
    ctx.log('error', message, {
      electionId: id,
      what: r.what,
      seq: r.seq,
      reason: r.reason,
      detail: r.detail,
    });
    report.refused.push({ electionId: id, ...r });
  };

  // 3. Nothing new is claimed: skip (the summary is only a hint, never trusted beyond that).
  const local = await readElectionHead(ctx.pool, id);
  if (
    summary !== null &&
    local !== null &&
    local.state === summary.state &&
    (local.manifest?.manifestHash ?? null) === summary.manifestHash
  ) {
    return;
  }

  // 4. The detail: everything in it is verified below.
  const answer = await peers.call(federalId, {
    method: 'GET',
    path: `/elections/${encodeURIComponent(id)}`,
    schema: ElectionDetailSchema,
  });
  if (!answer.ok) {
    if (answer.kind === 'bad_response') {
      refuse(
        { what: 'record', seq: null, reason: 'malformed', detail: answer.message },
        'election sync: federal answer refused',
      );
    } else if (answer.kind === 'http' && answer.status === 404 && local?.last != null) {
      // Federal's records are append-only: an election this tier follows cannot vanish there.
      ctx.log('error', 'election sync: federal no longer serves an election followed here', {
        electionId: id,
        ...peerFailure(answer),
      });
    } else {
      ctx.log('warn', 'election sync: federal unreachable; will retry', {
        electionId: id,
        ...peerFailure(answer),
      });
    }
    return;
  }
  const detail: ElectionDetail = answer.body;
  if (detail.electionId !== id) {
    refuse(
      {
        what: 'record',
        seq: null,
        reason: 'wrong_election',
        detail: `asked for ${id}, federal answered ${detail.electionId}`,
      },
      'election sync: federal answer refused',
    );
    return;
  }

  // 5. Conflicts: federal now shows something other than what this tier already applied. Only a
  // statement that carries federal's valid signature can prove equivocation, so the signature is
  // checked first: anything that fails it is a forgery or tampering in transit (bad_signature or
  // malformed), never blamed on federal.
  const localSeq = local?.last?.seq ?? 0;
  if (localSeq > 0) {
    const stored = new Map((await listElectionRecords(ctx.pool, id)).map((r) => [r.seq, r]));
    for (const signed of detail.records) {
      if (signed.record.seq > localSeq) continue;
      const sig = verifyElectionRecordSignature(signed, federalPublicKey);
      if (!sig.ok) {
        refuse(
          { what: 'record', seq: signed.record.seq, reason: sig.reason, detail: sig.detail },
          'election sync: record refused',
        );
        return;
      }
      const applied = stored.get(signed.record.seq);
      if (applied?.recordHash !== sig.recordHash) {
        refuse(
          {
            what: 'conflict',
            seq: signed.record.seq,
            reason: 'record_conflict',
            detail: `federal signed a different record ${signed.record.seq} (${sig.recordHash}) than the one applied here (${String(applied?.recordHash ?? null)})`,
          },
          'election sync: federal record conflict',
        );
        return;
      }
    }
  }
  if (local?.manifest && detail.manifest !== null) {
    const sig = verifyManifestSignature(detail.manifest, federalPublicKey);
    if (!sig.ok) {
      refuse(
        { what: 'manifest', seq: null, reason: sig.reason, detail: sig.detail },
        'election sync: manifest refused',
      );
      return;
    }
    if (sig.manifestHash !== local.manifest.manifestHash) {
      refuse(
        {
          what: 'conflict',
          seq: null,
          reason: 'manifest_conflict',
          detail: `federal signed a different manifest (${sig.manifestHash}) than the one stored here (${local.manifest.manifestHash})`,
        },
        'election sync: federal manifest conflict',
      );
      return;
    }
  }

  // 6. The manifest, verified against config and the pinned key.
  let expected: ManifestExpectations;
  try {
    expected = manifestExpectations(cfg, id);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    refuse(
      { what: 'config', seq: null, reason: 'config_incomplete', detail: error.message },
      'election sync: config is incomplete; cannot verify the manifest',
    );
    return;
  }
  let pendingManifest: Extract<ManifestCheck, { ok: true }> | null = null;
  if (local?.manifest == null && detail.manifest !== null) {
    const check = verifySignedManifest(detail.manifest, expected);
    if (check.ok) {
      pendingManifest = check;
    } else {
      // Keep going: records that do not need the manifest may still apply.
      refuse(
        { what: 'manifest', seq: null, reason: check.reason, detail: check.detail },
        'election sync: manifest refused',
      );
    }
  }
  const manifestHash = local?.manifest?.manifestHash ?? pendingManifest?.manifestHash ?? null;

  // 7. New records, strictly in sequence from this tier's own head.
  const next = detail.records
    .filter((r) => r.record.seq > localSeq)
    .sort((a, b) => a.record.seq - b.record.seq);
  const localHead: RecordChainHead | null =
    local?.last == null
      ? null
      : {
          seq: local.last.seq,
          state: local.last.signed.record.to,
          recordHash: local.last.recordHash,
        };
  const chain = verifyElectionRecordChain(next, {
    federalPublicKey,
    electionId: id,
    head: localHead,
    manifestHash,
  });
  if (!chain.ok) {
    // The valid prefix still applies.
    refuse(
      {
        what: 'record',
        seq: next[chain.index]?.record.seq ?? null,
        reason: chain.reason,
        detail: chain.detail,
      },
      'election sync: record refused',
    );
  }

  // 8. Apply, atomically, if there is anything.
  const verified = chain.verified;
  // The state reached through federal records (an election_state row without records counts as
  // nothing applied).
  const reached: ElectionState | null =
    verified.at(-1)?.record.to ?? local?.last?.signed.record.to ?? null;
  const storeManifest =
    pendingManifest !== null &&
    (verified.some((v) => stateRequiresManifest(v.record.to)) || reached === 'KEY_CEREMONY');
  if (verified.length === 0 && !storeManifest) return;

  const applied = await applyVerified(
    ctx,
    id,
    local,
    verified,
    storeManifest ? (pendingManifest?.signed ?? null) : null,
    onRecordApplied,
  );
  if (applied === null) return; // another pass moved the head first
  ctx.log('info', 'election sync: applied', {
    electionId: id,
    records: verified.length,
    manifest: applied.manifest,
    state: reached,
  });
  report.applied.push({
    electionId: id,
    records: verified.length,
    manifest: applied.manifest,
    state: reached,
  });
}

function sameHead(a: ElectionHead | null, b: ElectionHead | null): boolean {
  return (
    (a?.last?.seq ?? 0) === (b?.last?.seq ?? 0) &&
    (a?.last?.recordHash ?? null) === (b?.last?.recordHash ?? null) &&
    (a?.manifest?.manifestHash ?? null) === (b?.manifest?.manifestHash ?? null)
  );
}

/**
 * One transaction: the manifest goes on the board right before the first record that needs it,
 * or after the last record when the follower stops at KEY_CEREMONY, so every tier's board order
 * equals federal's (DRAFT, KEY_CEREMONY, manifest, OPEN, CLOSED). null: the head moved.
 */
async function applyVerified(
  ctx: TierContext,
  electionId: string,
  seen: ElectionHead | null,
  verified: readonly VerifiedElectionRecord[],
  manifest: SignedManifest | null,
  onRecordApplied: RecordAppliedHook | undefined,
): Promise<{ manifest: boolean } | null> {
  return withTransaction(ctx.pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [ELECTION_LOCK_KEY]);
    const now = await readElectionHead(client, electionId);
    if (!sameHead(seen, now)) return null;
    let pending = manifest;
    const store = async (signed: SignedManifest): Promise<void> => {
      await storeElectionManifest(client, ctx.board, {
        signed,
        manifestHash: computeManifestHash(signed.manifest),
        storedAt: ctx.now(),
      });
    };
    for (const v of verified) {
      if (pending !== null && stateRequiresManifest(v.record.to)) {
        await store(pending);
        pending = null;
      }
      await applyElectionRecord(client, ctx.board, {
        signed: v.signed,
        recordHash: v.recordHash,
        appliedAt: ctx.now(),
      });
      if (onRecordApplied !== undefined) await onRecordApplied(client, v.signed);
    }
    if (pending !== null) {
      await store(pending);
      pending = null;
    }
    return { manifest: manifest !== null };
  });
}

/** One follow pass (section 10). Peer and verification problems never throw; DB errors do. */
export async function runElectionSync(deps: {
  ctx: TierContext;
  peers: PeerClient;
  onRecordApplied?: RecordAppliedHook;
}): Promise<ElectionSyncReport> {
  const { ctx, peers, onRecordApplied } = deps;
  const cfg = ctx.jurisdictions;
  const report: ElectionSyncReport = {
    demoYear: null,
    reachable: false,
    applied: [],
    refused: [],
  };

  // 0. Federal's signed year records first (Phase 5a), so a pass never applies an election before
  // the year it belongs to. A failure here never stops the election part.
  try {
    report.demoYear = await runDemoYearSync({ ctx, peers });
  } catch (error) {
    ctx.log('error', 'demo year sync: apply failed', { error: describe(error) });
  }

  // 1. Everything is verified against the key in this tier's config, or nothing is accepted.
  const federalPublicKey = cfg.federal.publicKey;
  if (federalPublicKey === null) {
    ctx.log('error', 'election sync: no pinned federal key in config');
    return report;
  }

  // 2. The list.
  const list = await peers.call(cfg.federal.id, {
    method: 'GET',
    path: '/elections',
    schema: ElectionListSchema,
  });
  if (!list.ok) {
    if (list.kind === 'bad_response') {
      ctx.log('error', 'election sync: federal answer refused', peerFailure(list));
    } else {
      ctx.log('warn', 'election sync: federal unreachable; will retry', peerFailure(list));
    }
    return report;
  }
  report.reachable = true;

  // Federal lists only the newest MAX_ELECTION_LIST elections. Every election this tier already
  // follows and that is not final is fetched as well, listed or not, so an older election keeps
  // propagating (e.g. its close) however many elections were created after it.
  const listed = new Set(list.body.elections.map((e) => e.electionId));
  if (list.body.elections.length >= MAX_ELECTION_LIST) {
    ctx.log(
      'warn',
      'election sync: federal list is full; older elections are followed only if known here',
      {
        listed: list.body.elections.length,
      },
    );
  }
  const work: { id: string; summary: ElectionSummary | null }[] = list.body.elections.map(
    (summary) => ({ id: summary.electionId, summary }),
  );
  for (const id of await listUnfinishedElectionIds(ctx.pool)) {
    if (!listed.has(id)) work.push({ id, summary: null });
  }

  // 3-9. Each election independently: a failure in one never stops the others.
  // A database error is rethrown after the other elections had their turn.
  const errors: unknown[] = [];
  for (const { id, summary } of work) {
    try {
      await syncElection(ctx, peers, federalPublicKey, id, summary, report, onRecordApplied);
    } catch (error) {
      ctx.log('error', 'election sync: apply failed', {
        electionId: id,
        error: describe(error),
      });
      errors.push(error);
    }
  }
  if (errors.length > 0) throw errors[0];
  return report;
}

/** The follow loop for a state or county tier. Throws if ctx.tier.kind === 'federal'. */
export function createElectionFollowExtension(
  ctx: TierContext,
  deps: { peers?: PeerClient; onRecordApplied?: RecordAppliedHook } = {},
): TierExtension {
  if (ctx.tier.kind === 'federal') {
    throw new Error('federal does not follow anyone: it signs the election lifecycle');
  }
  const peers = deps.peers ?? ctx.peers;
  const loop = new BackgroundLoop({
    name: 'election follow',
    enabled: ctx.env.electionSyncEnabled,
    intervalMs: ctx.env.electionSyncIntervalMs,
    run: () =>
      runElectionSync({
        ctx,
        peers,
        ...(deps.onRecordApplied !== undefined ? { onRecordApplied: deps.onRecordApplied } : {}),
      }).then(() => undefined),
    log: ctx.log,
  });
  return {
    name: 'election-follow',
    register(): void {
      // No routes: GET /election-status is a core route (spec 11).
    },
    start: () => loop.start(),
    stop: () => loop.stop(),
    runOnce: () => loop.runOnce(),
  };
}
