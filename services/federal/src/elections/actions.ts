// Federal's election admin actions (DESIGN 7, 8.2; spec 9.3): create (with the ballot template's
// optional options this election includes), start the key ceremony, accept trustee public keys
// (config.trustees only, each with a valid proof of knowledge, THREAT_MODEL S15), finalize the
// signed manifest, open and close. Each action is one transaction under ELECTION_LOCK_KEY: the
// checks, federal's signed lifecycle record and its board entry (through the same writers the
// followers use), and one attributable election_admin_actions row (THREAT_MODEL R-1).
import { verifyTrusteePublicKey } from '@vs/crypto/ballot';
import {
  buildElectionRecord,
  buildManifest,
  electionRecordHash,
  manifestHash as computeManifestHash,
  ManifestError,
  signElectionRecord,
  signManifest,
} from '@vs/crypto/election';
import {
  HttpError,
  isUniqueViolation,
  withTransaction,
  type PoolClient,
  type TierContext,
} from '@vs/server-core';
import {
  applyElectionRecord,
  ELECTION_LOCK_KEY,
  readElectionHead,
  storeElectionManifest,
  type ElectionHead,
  type StoredElectionRecord,
} from '@vs/server-core/lifecycle';
import {
  ConfigError,
  listTrustees,
  optionalOptionRefs,
  templateContests,
  TrusteePublicKeySchema,
  type CreateElectionRequest,
  type ElectionManifest,
  type FinalizeManifestRequest,
  type JurisdictionsConfig,
  type OptionRef,
  type TrusteePublicKeyWire,
} from '@vs/shared';
import { readIncludeOptional } from './views.js';

export type ElectionAdminAction =
  'create' | 'start_ceremony' | 'trustee_key' | 'finalize' | 'open' | 'close';

/** Who acts: the admin session's principal (a row in principals, the audit trail's FK). */
export interface ElectionActor {
  principalId: string;
}

type Detail = Record<string, string | number>;

// Constraint names PostgreSQL gives 0003 / 0301's keys.
const UNIQUE_ERRORS: readonly [string, HttpError][] = [
  ['election_state_pkey', new HttpError(409, 'election_exists', 'this election id is taken')],
  [
    'election_trustee_keys_pkey',
    new HttpError(409, 'trustee_exists', 'this trustee already has a key'),
  ],
  [
    'election_trustee_keys_election_id_public_key_key',
    new HttpError(409, 'duplicate_key', 'another trustee already uploaded this public key'),
  ],
];

/** The one shape of every action: lock, act, audit row; log after commit. */
async function runAction(
  ctx: TierContext,
  actor: ElectionActor,
  action: ElectionAdminAction,
  fn: (client: PoolClient, now: Date) => Promise<{ electionId: string; detail: Detail }>,
): Promise<string> {
  let result: { electionId: string; detail: Detail };
  try {
    result = await withTransaction(ctx.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [ELECTION_LOCK_KEY]);
      const now = ctx.now();
      const done = await fn(client, now);
      await client.query(
        `INSERT INTO election_admin_actions (election_id, action, principal_id, detail, created_at)
         VALUES ($1, $2, $3, $4::jsonb, $5)`,
        [done.electionId, action, actor.principalId, JSON.stringify(done.detail), now],
      );
      return done;
    });
  } catch (error) {
    for (const [constraint, mapped] of UNIQUE_ERRORS) {
      if (isUniqueViolation(error, constraint)) throw mapped;
    }
    throw error;
  }
  ctx.log('info', 'election admin action', {
    action,
    electionId: result.electionId,
    principalId: actor.principalId,
    ...result.detail,
  });
  return result.electionId;
}

/** An election with a lifecycle (record 1) here, or 404. */
async function lifecycleHead(
  client: PoolClient,
  electionId: string,
): Promise<ElectionHead & { last: StoredElectionRecord }> {
  const head = await readElectionHead(client, electionId);
  if (head === null || head.last === null) {
    throw new HttpError(404, 'unknown_election', `no election ${electionId}`);
  }
  return { ...head, last: head.last };
}

function requireState(head: ElectionHead, state: ElectionHead['state']): void {
  if (head.state !== state) {
    throw new HttpError(
      409,
      'invalid_state',
      `election ${head.electionId} is ${head.state}, not ${state}`,
    );
  }
}

/** Signs the next lifecycle record and applies it (board entry, election_state, election_records). */
async function advance(
  ctx: TierContext,
  client: PoolClient,
  input: {
    electionId: string;
    prev: StoredElectionRecord | null;
    now: Date;
    manifestHash: string | null;
  },
): Promise<number> {
  const record = buildElectionRecord({
    electionId: input.electionId,
    prev: input.prev?.signed.record ?? null,
    at: input.now.toISOString(),
    manifestHash: input.manifestHash,
  });
  const signed = signElectionRecord(record, ctx.identity);
  await applyElectionRecord(client, ctx.board, {
    signed,
    recordHash: electionRecordHash(record),
    appliedAt: input.now,
  });
  return record.seq;
}

/**
 * The create request's optional options, checked against config.ballotTemplate and put in template
 * order (the order federal stores and reports). 400 unknown_optional_option for a ref the template
 * cannot include: an unknown contest or option, an option that is not optional, or a duplicate.
 */
export function normalizeIncludeOptional(
  cfg: JurisdictionsConfig,
  refs: readonly OptionRef[],
): OptionRef[] {
  try {
    templateContests(cfg.ballotTemplate.contests, refs);
  } catch (error) {
    if (error instanceof ConfigError) {
      throw new HttpError(400, 'unknown_optional_option', error.message);
    }
    throw error;
  }
  const wanted = new Set(refs.map((r) => `${r.contestId}/${r.optionId}`));
  return optionalOptionRefs(cfg.ballotTemplate.contests).filter((r) =>
    wanted.has(`${r.contestId}/${r.optionId}`),
  );
}

/** Election ids the simulator's Randomize uses ('sim-YYYYMMDD-HHMMSS'); visitors may not. */
export const SIM_ELECTION_ID_PREFIX = 'sim-';

/**
 * POST /elections: record 1 (DRAFT), and the election's choice of optional ballot options.
 * `visitor`: a request from a visitor of the public site (production web mode, through the front
 * proxy). When VISITOR_ELECTION_LIMIT is set, such a request may not use the simulator's 'sim-' ids
 * and is refused once that many other elections exist, so visitors (who can all become the
 * election admin there) never use up the room Randomize election needs.
 */
export async function createElection(
  ctx: TierContext,
  actor: ElectionActor,
  body: CreateElectionRequest,
  o: { visitor?: boolean } = {},
): Promise<string> {
  const electionId = body.electionId;
  const visitorLimit = o.visitor === true ? ctx.env.visitorElectionLimit : null;
  if (visitorLimit !== null && electionId.startsWith(SIM_ELECTION_ID_PREFIX)) {
    throw new HttpError(
      400,
      'reserved_election_id',
      `election ids starting with ${SIM_ELECTION_ID_PREFIX} are reserved for the simulator`,
    );
  }
  // Checked before the transaction: a bad request takes no lock and writes nothing.
  const includeOptional = normalizeIncludeOptional(ctx.jurisdictions, body.includeOptional);
  return runAction(ctx, actor, 'create', async (client, now) => {
    if ((await readElectionHead(client, electionId)) !== null) {
      throw new HttpError(409, 'election_exists', `election ${electionId} already exists`);
    }
    // Bounded storage for the open public demo (hosting spec 3.5): hosted mode sets 90, below
    // MAX_ELECTION_LIST, so every election stays in federal's list. Nothing is written.
    const limit = ctx.env.electionLimit;
    if (limit !== null) {
      const { rows } = await client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM election_state',
      );
      if ((rows[0]?.n ?? 0) >= limit) {
        throw new HttpError(
          409,
          'election_limit',
          `this demo holds at most ${limit} elections; the operator can reset it`,
        );
      }
    }
    if (visitorLimit !== null) {
      const { rows } = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM election_state WHERE NOT starts_with(election_id, $1)`,
        [SIM_ELECTION_ID_PREFIX],
      );
      if ((rows[0]?.n ?? 0) >= visitorLimit) {
        throw new HttpError(
          409,
          'election_limit',
          `visitors of this demo may create at most ${visitorLimit} elections; Randomize election still works, and the operator can reset the demo`,
        );
      }
    }
    await advance(ctx, client, { electionId, prev: null, now, manifestHash: null });
    await client.query(
      `INSERT INTO election_ballot_options (election_id, include_optional, created_at)
       VALUES ($1, $2::jsonb, $3)`,
      [electionId, JSON.stringify(includeOptional), now],
    );
    return {
      electionId,
      detail: {
        includeOptional: includeOptional.map((r) => `${r.contestId}/${r.optionId}`).join(','),
      },
    };
  });
}

/** POST /elections/:id/start-ceremony: record 2 (DRAFT -> KEY_CEREMONY). */
export function startKeyCeremony(
  ctx: TierContext,
  actor: ElectionActor,
  electionId: string,
): Promise<string> {
  return runAction(ctx, actor, 'start_ceremony', async (client, now) => {
    const head = await lifecycleHead(client, electionId);
    requireState(head, 'DRAFT');
    const seq = await advance(ctx, client, {
      electionId,
      prev: head.last,
      now,
      manifestHash: null,
    });
    return { electionId, detail: { seq } };
  });
}

/** POST /elections/:id/trustees: one trustee's public key with its proof of knowledge (S15). */
export function uploadTrusteeKey(
  ctx: TierContext,
  actor: ElectionActor,
  electionId: string,
  key: TrusteePublicKeyWire,
): Promise<string> {
  return runAction(ctx, actor, 'trustee_key', async (client, now) => {
    const head = await lifecycleHead(client, electionId);
    // Only config.trustees (their own list, DESIGN 8.2): a tier id that is not one is refused.
    if (!listTrustees(ctx.jurisdictions).some((t) => t.id === key.trusteeId)) {
      throw new HttpError(400, 'unknown_trustee', `${key.trusteeId} is not a configured trustee`);
    }
    // Canonical non-identity point and a Schnorr proof bound to this election and trustee id: a
    // rogue key K' - sum(K_j), an identity key, or a key proven for another election or trustee is
    // refused here, before it can reach the joint key.
    if (!verifyTrusteePublicKey(electionId, key)) {
      throw new HttpError(
        400,
        'invalid_trustee_key',
        `the key for ${key.trusteeId} has no valid proof of knowledge for election ${electionId}`,
      );
    }
    requireState(head, 'KEY_CEREMONY');
    if (head.manifest !== null) {
      throw new HttpError(409, 'manifest_finalized', 'the manifest is already finalized');
    }
    const { rows } = await client.query<{ trustee_id: string; public_key: string }>(
      'SELECT trustee_id, public_key FROM election_trustee_keys WHERE election_id = $1',
      [electionId],
    );
    if (rows.some((r) => r.trustee_id === key.trusteeId)) {
      throw new HttpError(409, 'trustee_exists', `${key.trusteeId} already has a key`);
    }
    if (rows.some((r) => r.public_key === key.publicKey)) {
      throw new HttpError(409, 'duplicate_key', 'another trustee already uploaded this public key');
    }
    const stored = TrusteePublicKeySchema.parse({
      trusteeId: key.trusteeId,
      publicKey: key.publicKey,
      pok: { a: key.pok.a, z: key.pok.z },
    });
    await client.query(
      `INSERT INTO election_trustee_keys (election_id, trustee_id, public_key, trustee_key, uploaded_at)
       VALUES ($1, $2, $3, $4::jsonb, $5)`,
      [electionId, key.trusteeId, key.publicKey, JSON.stringify(stored), now],
    );
    return { electionId, detail: { trusteeId: key.trusteeId, publicKey: key.publicKey } };
  });
}

/** POST /elections/:id/finalize: the federal-signed manifest (no state change). */
export function finalizeManifest(
  ctx: TierContext,
  actor: ElectionActor,
  electionId: string,
  window: FinalizeManifestRequest,
): Promise<string> {
  return runAction(ctx, actor, 'finalize', async (client, now) => {
    const head = await lifecycleHead(client, electionId);
    requireState(head, 'KEY_CEREMONY');
    if (head.manifest !== null) {
      throw new HttpError(409, 'manifest_exists', 'the manifest is already finalized');
    }
    const { rows } = await client.query<{ trustee_id: string; trustee_key: unknown }>(
      'SELECT trustee_id, trustee_key FROM election_trustee_keys WHERE election_id = $1',
      [electionId],
    );
    const have = new Set(rows.map((r) => r.trustee_id));
    const missing = listTrustees(ctx.jurisdictions)
      .map((t) => t.id)
      .filter((id) => !have.has(id));
    if (missing.length > 0) {
      throw new HttpError(409, 'trustees_missing', `missing trustee keys: ${missing.join(', ')}`);
    }
    if (Date.parse(window.closesAt) <= now.getTime()) {
      throw new HttpError(400, 'bad_window', 'closesAt must be in the future');
    }
    // The create request's choice (none for an election created before 0303).
    const includeOptional = await readIncludeOptional(client, electionId);
    let manifest: ElectionManifest;
    try {
      manifest = buildManifest(ctx.jurisdictions, {
        electionId,
        opensAt: window.opensAt,
        closesAt: window.closesAt,
        trustees: rows.map((r) => TrusteePublicKeySchema.parse(r.trustee_key)),
        includeOptional,
      });
    } catch (error) {
      if (error instanceof ManifestError && error.code === 'config_incomplete') {
        throw new HttpError(409, 'config_incomplete', error.message);
      }
      if (error instanceof ManifestError && error.code === 'unknown_optional_option') {
        // The config's template changed since create: never sign a ballot it no longer allows.
        throw new HttpError(
          409,
          'unknown_optional_option',
          `the election's optional options no longer fit the config's ballot template: ${error.message}`,
        );
      }
      throw error; // every key was verified on upload: anything else is a bug (500)
    }
    const signed = signManifest(manifest, ctx.identity);
    const manifestHash = computeManifestHash(manifest);
    await storeElectionManifest(client, ctx.board, { signed, manifestHash, storedAt: now });
    return {
      electionId,
      detail: { manifestHash, opensAt: window.opensAt, closesAt: window.closesAt },
    };
  });
}

/** POST /elections/:id/open: record 3 (KEY_CEREMONY -> OPEN) under the manifest's hash. */
export function openElection(
  ctx: TierContext,
  actor: ElectionActor,
  electionId: string,
): Promise<string> {
  return runAction(ctx, actor, 'open', async (client, now) => {
    const head = await lifecycleHead(client, electionId);
    requireState(head, 'KEY_CEREMONY');
    if (head.manifest === null) {
      throw new HttpError(409, 'manifest_missing', 'finalize the manifest before opening');
    }
    // The window is enforced by intake (Phase 4), not here.
    const manifestHash = head.manifest.manifestHash;
    const seq = await advance(ctx, client, { electionId, prev: head.last, now, manifestHash });
    return { electionId, detail: { seq, manifestHash } };
  });
}

/** POST /elections/:id/close: record 4 (OPEN -> CLOSED). Final. */
export function closeElection(
  ctx: TierContext,
  actor: ElectionActor,
  electionId: string,
): Promise<string> {
  return runAction(ctx, actor, 'close', async (client, now) => {
    const head = await lifecycleHead(client, electionId);
    requireState(head, 'OPEN');
    if (head.manifest === null) throw new Error(`election ${electionId} is OPEN with no manifest`);
    const seq = await advance(ctx, client, {
      electionId,
      prev: head.last,
      now,
      manifestHash: head.manifest.manifestHash,
    });
    return { electionId, detail: { seq } };
  });
}
