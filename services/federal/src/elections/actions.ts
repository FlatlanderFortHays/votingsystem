// Federal's election admin actions (DESIGN 7, 8.2; spec 9.3): create (with the ballot template's
// optional options this election includes), start the key ceremony, accept trustee public keys
// (config.trustees only, each with a valid proof of knowledge, THREAT_MODEL S15), finalize the
// signed manifest, open and close. Each action is one transaction under ELECTION_LOCK_KEY: the
// checks, federal's signed lifecycle record and its board entry (through the same writers the
// followers use), and one attributable election_admin_actions row (THREAT_MODEL R-1).
// Phase 5a: create takes the election's name and team names (option labels; free text bounded by
// the shared schemas, stored in election_ballot_labels); finalize signs a version 2 manifest
// carrying them and federal's current year (the election's year, DESIGN 5, 10.1); open refuses an
// election whose year has passed. The log line never carries a title or a label.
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
  readCurrentYear,
  readElectionHead,
  storeElectionManifest,
  type ElectionHead,
  type StoredElectionRecord,
} from '@vs/server-core/lifecycle';
import {
  ConfigError,
  labelledBallotContests,
  listTrustees,
  manifestYear,
  optionalOptionRefs,
  templateContests,
  TrusteePublicKeySchema,
  type CreateElectionRequest,
  type ElectionManifest,
  type FinalizeManifestRequest,
  type JurisdictionsConfig,
  type OptionLabelRef,
  type OptionRef,
  type TrusteePublicKeyWire,
} from '@vs/shared';
import { readBallotLabels, readIncludeOptional } from './views.js';

export type ElectionAdminAction =
  | 'create'
  | 'start_ceremony'
  | 'trustee_key'
  | 'finalize'
  | 'open'
  | 'close'
  // Phase 5b (0305): the count (count.ts); shares_refused records a refused (false) share upload.
  | 'start_count'
  | 'shares'
  | 'shares_refused'
  | 'certify';

/** Who acts: the admin session's principal (a row in principals, the audit trail's FK). */
export interface ElectionActor {
  principalId: string;
}

export type Detail = Record<string, string | number>;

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
export async function runAction(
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
  // Numeric detail fields only: a title is free text a visitor typed (Phase 5a), and the other
  // string fields are in the audit row anyway.
  const numeric = Object.fromEntries(
    Object.entries(result.detail).filter(([, v]) => typeof v === 'number'),
  );
  ctx.log('info', 'election admin action', {
    action,
    electionId: result.electionId,
    principalId: actor.principalId,
    ...numeric,
  });
  return result.electionId;
}

/** An election with a lifecycle (record 1) here, or 404. */
export async function lifecycleHead(
  client: PoolClient,
  electionId: string,
): Promise<ElectionHead & { last: StoredElectionRecord }> {
  const head = await readElectionHead(client, electionId);
  if (head === null || head.last === null) {
    throw new HttpError(404, 'unknown_election', `no election ${electionId}`);
  }
  return { ...head, last: head.last };
}

export function requireState(head: ElectionHead, state: ElectionHead['state']): void {
  if (head.state !== state) {
    throw new HttpError(
      409,
      'invalid_state',
      `election ${head.electionId} is ${head.state}, not ${state}`,
    );
  }
}

/** Signs the next lifecycle record and applies it (board entry, election_state, election_records). */
export async function advance(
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
  const template = ctx.jurisdictions.ballotTemplate;
  const labelled = labelledBallotContests(
    template.contests,
    includeOptional,
    body.optionLabels ?? [],
  );
  if (!labelled.ok) throw new HttpError(400, labelled.code, labelled.detail);
  const title = body.title ?? template.title;
  // Every option on this ballot with its effective label (override or template), template order.
  const optionLabels: OptionLabelRef[] = labelled.contests.flatMap((c) =>
    c.options.map((o) => ({ contestId: c.contestId, optionId: o.optionId, label: o.label })),
  );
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
    await client.query(
      `INSERT INTO election_ballot_labels (election_id, title, option_labels, created_at)
       VALUES ($1, $2, $3::jsonb, $4)`,
      [electionId, title, JSON.stringify(optionLabels), now],
    );
    return {
      electionId,
      detail: {
        includeOptional: includeOptional.map((r) => `${r.contestId}/${r.optionId}`).join(','),
        title, // the audit row is public data; runAction's log line leaves it out
        labels: optionLabels.length,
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
    // The create request's choice (none for an election created before 0303), its name and team
    // names (none before 0304: the template's), and the election's year: federal's current year.
    const includeOptional = await readIncludeOptional(client, electionId);
    const labels = await readBallotLabels(client, electionId);
    const year = await readCurrentYear(client, ctx);
    let manifest: ElectionManifest;
    try {
      manifest = buildManifest(ctx.jurisdictions, {
        electionId,
        opensAt: window.opensAt,
        closesAt: window.closesAt,
        trustees: rows.map((r) => TrusteePublicKeySchema.parse(r.trustee_key)),
        includeOptional,
        year,
        ...(labels === null ? {} : { title: labels.title, optionLabels: labels.optionLabels }),
      });
    } catch (error) {
      if (error instanceof ManifestError && error.code === 'invalid_labels') {
        throw new HttpError(
          409,
          'invalid_labels',
          `the election's team names no longer fit the config's ballot template: ${error.message}`,
        );
      }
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
      detail: { manifestHash, opensAt: window.opensAt, closesAt: window.closesAt, year },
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
    // Phase 5a: an election belongs to its manifest's year; once the demo (or the calendar) moved
    // past it, nobody could be registered for it any more. Nothing written.
    const electionYear = manifestYear(head.manifest.signed.manifest);
    const current = await readCurrentYear(client, ctx);
    if (electionYear < current) {
      throw new HttpError(
        409,
        'election_year_passed',
        `this election belongs to ${electionYear}; the demo is now in ${current}`,
      );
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
