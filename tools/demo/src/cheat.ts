// Simulate cheating's insider (Phase 5b spec 8.2; DESIGN 11, 20; THREAT_MODEL S01-S03, S14, S23):
// the demo process hands the simulator this in-memory callback, like the grants callback, so the
// simulator itself still holds no database code. Each call acts as a dishonest insider would:
//   - with the target tier's OWNER database role (MIGRATION_DATABASE_URL_<SUFFIX>: NOSUPERUSER,
//     the tables' owner, CONNECTION LIMIT 2, statement_timeout 5 s), as an insider with database
//     rights; one connection per call, closed before it returns;
//   - with the tier's own signing key from keys/, as an insider who controls the server.
// Three methods, for the simulator's `sim-` elections while OPEN or CLOSED (before the count):
//   stuff (a county): N fake ballots for one team under fake aliases, valid zero-knowledge proofs,
//     no valid passkey signature, each with county-signed roster_entry and ballot_cast board
//     entries, the totals and counters moved like N real first ballots;
//   toss (a county): N random aliases' ballots deleted (the append-only trigger disabled inside that
//     one transaction only) and subtracted from the totals and counters;
//   edit (a county's state): N of the county's stored active ballots rewritten into a fresh
//     encryption for one team (proofs valid, the tc column unchanged) and the totals moved.
// Detection is the point: the reconcilers report extra / missing / stored_ballot_invalid ballots and
// totals_mismatch, and the two-of-three count basis ignores the odd database. Errors never pass
// through: a database or key error may quote a URL or a path, so the simulator only ever sees a
// CheatError with a fixed message. Nothing here logs. Each call also holds federal's count-look lock
// (federal's owner role, one connection) from its check that federal has not started the count until
// its write commits, so a cheat never races a visitor's Start the count (review F3).
import { randomInt } from 'node:crypto';
import { decodeNonIdentityPoint, encryptBallot } from '@vs/crypto/ballot';
import {
  bytesToB64u,
  computeCastChallenge,
  computeTrackingCode,
  randomBytes,
  utf8Encode,
} from '@vs/crypto/ledger';
import {
  createBoardStore,
  createPool,
  loadTierIdentity,
  pgErrorCode,
  withTransaction,
  type BoardStore,
  type Pool,
  type PoolClient,
} from '@vs/server-core';
import { COUNT_LOOK_LOCK_KEY, ELECTION_LOCK_KEY } from '@vs/server-core/lifecycle';
import {
  adjustTotals,
  applyBallotToTotals,
  STORED_BALLOT_COLUMNS,
  type StoredBallotRowFull,
} from '@vs/server-core/voting';
import {
  ballotStyleSpecFromManifest,
  CastRequestSchema,
  envSuffix,
  getTier,
  SignedManifestSchema,
  SIM_CHEAT,
  stateOfCounty,
  type BallotStyleSpec,
  type CastRequestWire,
  type ElectionManifest,
  type EncryptedBallotWire,
  type JurisdictionsConfig,
  type TierInfo,
} from '@vs/shared';
import {
  CheatError,
  type CheatCallback,
  type CheatOutcome,
  type CheatRequest,
} from '@vs/simulator';

/** Lock waits inside a cheat's transaction (a busy tier: CheatError 'busy'). */
export const CHEAT_LOCK_TIMEOUT = '3s';
/** SQLSTATEs that mean "busy": lock_not_available, query_canceled (statement_timeout). */
const BUSY_CODES: ReadonlySet<string> = new Set(['55P03', '57014']);
/** The states a cheat may write in (before the count). */
const CHEATABLE: ReadonlySet<string> = new Set(['OPEN', 'CLOSED']);

/** `min(n, items.length)` items picked uniformly at random (crypto random, partial shuffle). */
export function pickRandom<T>(items: readonly T[], n: number): T[] {
  const a = [...items];
  const k = Math.min(n, a.length);
  for (let i = 0; i < k; i++) {
    const j = i + randomInt(a.length - i);
    [a[i], a[j]] = [a[j] as T, a[i] as T];
  }
  return a.slice(0, k);
}

/** The choices of a cheated ballot: the team in the headline contest, the first options elsewhere. */
export function cheatChoices(
  manifest: ElectionManifest,
  style: BallotStyleSpec,
  optionId: string,
): Record<string, string[]> {
  const headline = manifest.contests[0];
  if (headline === undefined || !headline.options.some((o) => o.optionId === optionId)) {
    throw new CheatError('unknown_option');
  }
  const out: Record<string, string[]> = {};
  let onBallot = false;
  for (const contest of style.contests) {
    if (contest.contestId === headline.contestId) {
      onBallot = true;
      const rest = contest.options.filter((o) => o !== optionId);
      out[contest.contestId] = [optionId, ...rest].slice(0, contest.selections);
    } else {
      out[contest.contestId] = contest.options.slice(0, contest.selections);
    }
  }
  if (!onBallot) throw new CheatError('unknown_option');
  return out;
}

interface CheatContext {
  request: CheatRequest;
  tier: TierInfo;
  pool: Pool;
  board: BoardStore;
  manifest: ElectionManifest;
  style: BallotStyleSpec;
  now: Date;
  webOrigin: string;
}

/** Inside the cheat's transaction: lock waits bounded, serialised with this tier's follow apply
 *  (so a TALLYING record cannot commit in the middle), and the state re-read. */
async function beginCheat(client: PoolClient, electionId: string): Promise<void> {
  await client.query(`SET LOCAL lock_timeout = '${CHEAT_LOCK_TIMEOUT}'`);
  await client.query('SELECT pg_advisory_xact_lock($1)', [ELECTION_LOCK_KEY]);
  const { rows } = await client.query<{ state: string }>(
    'SELECT state FROM election_state WHERE election_id = $1',
    [electionId],
  );
  if (rows[0] === undefined || !CHEATABLE.has(rows[0].state)) throw new CheatError('too_late');
}

function ballotOf(request: unknown): EncryptedBallotWire | null {
  const parsed = CastRequestSchema.safeParse(request);
  return parsed.success ? parsed.data.ballot : null;
}

/** stuff: N fake first ballots under fake aliases, with county-signed board entries. */
async function stuff(c: CheatContext): Promise<number> {
  const { electionId, countyId, count } = c.request;
  const optionId = c.request.optionId;
  if (optionId === null) throw new CheatError('unknown_option');
  const choices = cheatChoices(c.manifest, c.style, optionId);
  const jointKey = decodeNonIdentityPoint(c.manifest.jointKey);
  // All encryption before the transaction, so its locks are held only briefly.
  const fakes = Array.from({ length: count }, () => {
    const alias = bytesToB64u(randomBytes(16));
    const credentialId = bytesToB64u(randomBytes(16));
    const publicKey = randomBytes(77); // a voting key nobody holds
    const { ballot } = encryptBallot({ electionId, jointKey, alias, style: c.style, choices });
    const tc = computeTrackingCode(ballot);
    const challenge = computeCastChallenge({ electionId, alias, seq: 1, tc });
    const clientData = JSON.stringify({
      type: 'webauthn.get',
      challenge: bytesToB64u(challenge),
      origin: c.webOrigin,
    });
    const request: CastRequestWire = CastRequestSchema.parse({
      electionId,
      countyId,
      alias,
      seq: 1,
      ballot,
      tc: bytesToB64u(tc),
      webauthn: {
        credentialId,
        authenticatorData: bytesToB64u(randomBytes(37)),
        clientDataJSON: bytesToB64u(utf8Encode(clientData)),
        signature: bytesToB64u(randomBytes(72)), // no valid passkey signature
      },
    });
    return { alias, credentialId, publicKey, tc, request };
  });
  await withTransaction(c.pool, async (client) => {
    await beginCheat(client, electionId);
    for (const f of fakes) {
      const e1 = await c.board.append(client, 'roster_entry', {
        electionId,
        countyId,
        alias: f.alias,
        credentials: [
          { credentialId: f.credentialId, publicKey: bytesToB64u(f.publicKey), algorithm: -7 },
        ],
      });
      await client.query(
        `INSERT INTO roster_keys (credential_id, election_id, county_id, alias, public_key,
           algorithm, county_board_seq, board_seq, added_at)
         VALUES ($1, $2, $3, $4, $5, -7, $6, $6, $7)`,
        [f.credentialId, electionId, countyId, f.alias, Buffer.from(f.publicKey), e1.seq, c.now],
      );
      const e2 = await c.board.append(client, 'ballot_cast', {
        electionId,
        countyId,
        alias: f.alias,
        seq: 1,
        tc: f.request.tc,
      });
      await client.query(
        `INSERT INTO ballots (election_id, county_id, alias, seq, tc, request, board_seq, received_at)
         VALUES ($1, $2, $3, 1, $4, $5::jsonb, $6, $7)`,
        [
          electionId,
          countyId,
          f.alias,
          Buffer.from(f.tc),
          JSON.stringify(f.request),
          e2.seq,
          c.now,
        ],
      );
      await applyBallotToTotals(client, {
        electionId,
        countyId,
        ballot: f.request.ballot,
        superseded: null,
        now: c.now,
      });
    }
  });
  return fakes.length;
}

/** toss: N random aliases' ballots deleted (whole aliases), subtracted from totals and counters. */
async function toss(c: CheatContext): Promise<number> {
  const { electionId, countyId, count } = c.request;
  const { rows: aliasRows } = await c.pool.query<{ alias: string }>(
    'SELECT DISTINCT alias FROM ballots WHERE election_id = $1 AND county_id = $2',
    [electionId, countyId],
  );
  const picked = pickRandom(
    aliasRows.map((r) => r.alias),
    count,
  );
  if (picked.length === 0) throw new CheatError('no_ballots');
  return withTransaction(c.pool, async (client) => {
    await beginCheat(client, electionId);
    // SHARE ROW EXCLUSIVE on ballots until commit: the tier's casts wait, reads go on. DDL is
    // transactional: an error re-enables the trigger by rollback.
    await client.query('ALTER TABLE ballots DISABLE TRIGGER ballots_append_only');
    const removed: EncryptedBallotWire[] = [];
    let rowsDeleted = 0;
    for (const alias of picked) {
      const { rows } = await client.query<StoredBallotRowFull>(
        `SELECT ${STORED_BALLOT_COLUMNS} FROM ballots
          WHERE election_id = $1 AND alias = $2 ORDER BY seq`,
        [electionId, alias],
      );
      const active = rows.at(-1);
      if (active === undefined || active.county_id !== countyId) continue;
      const ballot = ballotOf(active.request);
      if (ballot === null) throw new CheatError('failed');
      const del = await client.query('DELETE FROM ballots WHERE election_id = $1 AND alias = $2', [
        electionId,
        alias,
      ]);
      rowsDeleted += del.rowCount ?? 0;
      removed.push(ballot);
    }
    if (removed.length > 0) {
      await adjustTotals(client, {
        electionId,
        countyId,
        add: [],
        remove: removed,
        ballotCountDelta: -removed.length,
        submissionCountDelta: -rowsDeleted,
        now: c.now,
      });
    }
    await client.query('ALTER TABLE ballots ENABLE TRIGGER ballots_append_only');
    return removed.length;
  });
}

/** edit (a state): N active stored ballots of the county rewritten for one team, tc unchanged. */
async function edit(c: CheatContext): Promise<number> {
  const { electionId, countyId, count } = c.request;
  const optionId = c.request.optionId;
  if (optionId === null) throw new CheatError('unknown_option');
  const choices = cheatChoices(c.manifest, c.style, optionId);
  const jointKey = decodeNonIdentityPoint(c.manifest.jointKey);
  const { rows: active } = await c.pool.query<StoredBallotRowFull>(
    `SELECT ${STORED_BALLOT_COLUMNS} FROM ballots b
      WHERE election_id = $1 AND county_id = $2
        AND seq = (SELECT max(seq) FROM ballots WHERE election_id = $1 AND alias = b.alias)`,
    [electionId, countyId],
  );
  const picked = pickRandom(active, count);
  if (picked.length === 0) throw new CheatError('no_ballots');
  const plans = picked
    .filter((row) => ballotOf(row.request) !== null)
    .map((row) => ({
      row,
      fresh: encryptBallot({ electionId, jointKey, alias: row.alias, style: c.style, choices })
        .ballot,
    }));
  return withTransaction(c.pool, async (client) => {
    await beginCheat(client, electionId);
    await client.query('ALTER TABLE ballots DISABLE TRIGGER ballots_append_only');
    const added: EncryptedBallotWire[] = [];
    const removed: EncryptedBallotWire[] = [];
    for (const { row, fresh } of plans) {
      const { rows } = await client.query<StoredBallotRowFull>(
        `SELECT ${STORED_BALLOT_COLUMNS} FROM ballots
          WHERE election_id = $1 AND alias = $2 AND seq = $3`,
        [electionId, row.alias, row.seq],
      );
      const now = rows[0];
      if (now === undefined || !Buffer.from(now.tc).equals(Buffer.from(row.tc))) continue;
      const old = ballotOf(now.request);
      if (old === null) continue;
      await client.query(
        `UPDATE ballots SET request = jsonb_set(request, '{ballot}', $4::jsonb)
          WHERE election_id = $1 AND alias = $2 AND seq = $3`,
        [electionId, row.alias, row.seq, JSON.stringify(fresh)],
      );
      added.push(fresh);
      removed.push(old);
    }
    if (added.length > 0) {
      await adjustTotals(client, {
        electionId,
        countyId,
        add: added,
        remove: removed,
        ballotCountDelta: 0,
        submissionCountDelta: 0,
        now: c.now,
      });
    }
    await client.query('ALTER TABLE ballots ENABLE TRIGGER ballots_append_only');
    return added.length;
  });
}

/** The request's own checks (no database): which tier, and that it may hold those ballots. */
function checkRequest(cfg: JurisdictionsConfig, r: CheatRequest): TierInfo {
  if (!r.electionId.startsWith('sim-')) throw new CheatError('not_simulator_election');
  let tier: TierInfo;
  try {
    tier = getTier(cfg, r.tierId);
  } catch {
    throw new CheatError('unknown_tier');
  }
  let expected: string | null;
  try {
    expected = r.method === 'edit' ? stateOfCounty(cfg, r.countyId) : r.countyId;
  } catch {
    expected = null;
  }
  const kind = r.method === 'edit' ? 'state' : 'county';
  if (expected === null || tier.id !== expected || tier.kind !== kind) {
    throw new CheatError('wrong_tier');
  }
  if (!Number.isInteger(r.count) || r.count < 1 || r.count > SIM_CHEAT.maxBallots) {
    throw new CheatError('failed', 'the number of ballots is out of range');
  }
  if ((r.method === 'toss') !== (r.optionId === null)) throw new CheatError('unknown_option');
  return tier;
}

export function demoCheats(
  cfg: JurisdictionsConfig,
  databaseUrls: Readonly<Record<string, string>>, // the demo's localDatabaseUrls (app + owner)
  o: { keysDir: string; webOrigin: string; now?: () => Date },
): CheatCallback {
  const now = o.now ?? ((): Date => new Date());
  return {
    async run(request: CheatRequest): Promise<CheatOutcome> {
      let pool: Pool | null = null;
      let federalPool: Pool | null = null;
      try {
        const tier = checkRequest(cfg, request);
        const ownerUrl = databaseUrls[`MIGRATION_DATABASE_URL_${envSuffix(tier.id)}`];
        if (ownerUrl === undefined) throw new CheatError('failed');
        // Federal's owner role (idle after its migrations), not its app role: the app role's
        // CONNECTION LIMIT 4 is shared with federal's own pool and the access grants.
        const federalUrl = databaseUrls[`MIGRATION_DATABASE_URL_${envSuffix(cfg.federal.id)}`];
        if (federalUrl === undefined) throw new CheatError('failed');
        // The insider controls the server: it signs with the tier's own key.
        const identity = await loadTierIdentity({
          tierId: tier.id,
          kind: tier.kind,
          keysDir: o.keysDir,
          envSecretKey: null,
          expectedPublicKey: tier.publicKey,
        });
        const board = createBoardStore(identity);
        pool = createPool(ownerUrl, 1);
        const { electionId, countyId } = request;
        // Reads before the transaction, to keep its locks short.
        const { rows: stateRows } = await pool.query<{ state: string }>(
          'SELECT state FROM election_state WHERE election_id = $1',
          [electionId],
        );
        if (stateRows[0] === undefined || !CHEATABLE.has(stateRows[0].state)) {
          throw new CheatError('too_late');
        }
        const { rows: manifestRows } = await pool.query<{ signed_manifest: unknown }>(
          'SELECT signed_manifest FROM election_manifests WHERE election_id = $1',
          [electionId],
        );
        const signed = SignedManifestSchema.safeParse(manifestRows[0]?.signed_manifest);
        if (!signed.success) throw new CheatError('no_manifest');
        const manifest = signed.data.manifest;
        let style: BallotStyleSpec;
        try {
          style = ballotStyleSpecFromManifest(manifest, countyId);
        } catch {
          throw new CheatError('no_manifest');
        }
        const ctx: CheatContext = {
          request,
          tier,
          pool,
          board,
          manifest,
          style,
          now: now(),
          webOrigin: o.webOrigin,
        };
        // Serialised with federal's start-count (review F3): federal's count-look lock is held from
        // the check that federal has not started the count until this tier's write has committed,
        // so a cheat never lands between federal's look at this tier and record 5. This is the
        // demo keeping its own story consistent, not part of the insider's powers.
        federalPool = createPool(federalUrl, 1);
        const affected = await withTransaction(federalPool, async (fed) => {
          await fed.query(`SET LOCAL lock_timeout = '${CHEAT_LOCK_TIMEOUT}'`);
          await fed.query('SELECT pg_advisory_xact_lock($1)', [COUNT_LOOK_LOCK_KEY]);
          const { rows } = await fed.query<{ state: string }>(
            'SELECT state FROM election_state WHERE election_id = $1',
            [electionId],
          );
          if (rows[0] === undefined || !CHEATABLE.has(rows[0].state)) {
            throw new CheatError('too_late');
          }
          return request.method === 'stuff'
            ? await stuff(ctx)
            : request.method === 'toss'
              ? await toss(ctx)
              : await edit(ctx);
        });
        return {
          method: request.method,
          tierId: tier.id,
          countyId,
          requested: request.count,
          affected,
        };
      } catch (error) {
        if (error instanceof CheatError) throw error;
        const code = pgErrorCode(error);
        // Never the original error or its message: it may hold a database URL or a key path.
        throw new CheatError(code !== null && BUSY_CODES.has(code) ? 'busy' : 'failed');
      } finally {
        if (pool !== null) await pool.end().catch(() => undefined);
        if (federalPool !== null) await federalPool.end().catch(() => undefined);
      }
    },
  };
}
