// Ballot intake (DESIGN 10.3; spec 4.5): ONE module, used unchanged by the county, its state and
// federal, so the three tiers can never judge a ballot differently. Steps run in the DESIGN's
// order and the first failing step answers. Steps 1-5 (state, scope, roster, tracking code and
// WebAuthn assertion, style and proofs) run outside any transaction, so CPU work never holds a
// lock; steps 6-7 run in one transaction under the alias and tc locks. Refusal messages never
// name an alias, credential id, public key, tc or seq.
import { decodeNonIdentityPoint, verifyEncryptedBallot } from '@vs/crypto/ballot';
import {
  b64uToBytes,
  bytesToB64u,
  computeCastChallenge,
  computeTrackingCode,
} from '@vs/crypto/ledger';
import {
  ballotStyleSpecFromManifest,
  CastRequestSchema,
  type BallotStyleSpec,
  type CastRequestWire,
  type ElectionManifest,
  type EncryptedBallotWire,
  type SignedConfirmation,
} from '@vs/shared';
import { recordAlert } from '../alerts.js';
import { isUniqueViolation, pgErrorCode, withTransaction, type PoolClient } from '../db.js';
import type { TierContext } from '../extension.js';
import { HttpError, parseOrBadRequest } from '../http.js';
import { confirmationForRow, signConfirmation } from './confirmation.js';
import { requireOpenElection, requireStateAfterAppend, scrubbedError } from './gate.js';
import { lockAlias, lockTc } from './locks.js';
import {
  recordStoredBallotInvalid,
  STORED_BALLOT_COLUMNS,
  verifiedStoredRequest,
  type StoredBallotRowFull,
} from './stored.js';
import { applyBallotToTotals } from './totals.js';
import { requireActiveVotingKey, requireVotingKeyAssertion } from './voter-sig.js';

export type IntakeOutcome = {
  kind: 'stored' | 'replay';
  signed: SignedConfirmation;
  countyId: string;
};

/**
 * 409 equivocation. `alertCreated` says whether this request appended a new alert row (the
 * route spends a visitor budget for it, like a stored ballot).
 */
export class EquivocationError extends HttpError {
  constructor(readonly alertCreated: boolean) {
    super(409, 'equivocation', 'a different ballot with this ballot number is already stored');
  }
}

export interface Intake {
  /** Every refusal is an HttpError; anything else is a scrubbed internal error. */
  cast(body: unknown): Promise<IntakeOutcome>;
}

export type BallotCheckFailure = 'wrong_style' | 'ballot_encoding' | 'proof_invalid';

export const BALLOT_FAILURE: Readonly<Record<BallotCheckFailure, [string, string]>> = {
  wrong_style: ['wrong_style', 'the ballot does not match the ballot style of this county'],
  ballot_encoding: ['ballot_encoding', 'the encrypted ballot is not encoded correctly'],
  proof_invalid: ['proof_invalid', 'a proof of the encrypted ballot does not verify'],
};

/**
 * Step 5: the ballot has exactly the county's style from the manifest, and every 0-or-1 and
 * contest-sum proof verifies (verifyEncryptedBallot never throws; first failure wins).
 */
export function checkBallotStyleAndProofs(
  req: Pick<CastRequestWire, 'electionId' | 'countyId' | 'alias' | 'ballot'>,
  manifest: ElectionManifest,
): BallotCheckFailure | null {
  let style: BallotStyleSpec;
  try {
    style = ballotStyleSpecFromManifest(manifest, req.countyId);
  } catch {
    return 'wrong_style';
  }
  const result = verifyEncryptedBallot(req.ballot, {
    electionId: req.electionId,
    jointKey: decodeNonIdentityPoint(manifest.jointKey),
    alias: req.alias,
    style,
  });
  if (result.ok) return null;
  switch (result.reason) {
    case 'election_mismatch':
    case 'county_mismatch':
    case 'style_mismatch':
      return 'wrong_style';
    case 'encoding':
    case 'identity_alpha':
      return 'ballot_encoding';
    case 'proof01_invalid':
    case 'sum_proof_invalid':
      return 'proof_invalid';
  }
}

/** The route's parse (400 bad_request); `cast` parses again, so it can be called with anything. */
export function parseCastRequest(body: unknown): CastRequestWire {
  return parseOrBadRequest(CastRequestSchema, body);
}

/**
 * Refusals of steps 1 and 3 that a retry of an already stored ballot can meet once time moved on
 * (the window ended, CLOSED was applied, the key was replaced): answered from the stored row.
 */
const REPLAYABLE_REFUSALS: ReadonlySet<string> = new Set([
  'election_closed',
  'outside_window',
  'election_not_open_yet',
  'not_in_roster',
  'credential_not_active',
]);

interface StoredBallotRow {
  county_id: string;
  seq: number;
  tc: Buffer;
  board_seq: string;
  received_at: Date;
}

export function createIntake(ctx: TierContext, o: { seqLimit: number | null }): Intake {
  const confirmationOf = (
    req: CastRequestWire,
    row: { countyId: string; seq: number; tc: Uint8Array; boardSeq: number; receivedAt: Date },
  ): SignedConfirmation =>
    signConfirmation(
      ctx.identity,
      confirmationForRow(ctx.tier.id, {
        electionId: req.electionId,
        countyId: row.countyId,
        alias: req.alias,
        seq: row.seq,
        tc: row.tc,
        boardSeq: row.boardSeq,
        receivedAt: row.receivedAt,
      }),
    );

  async function precheck(req: CastRequestWire): Promise<Uint8Array> {
    // 1. OPEN here, inside the manifest window.
    const open = await requireOpenElection(ctx.pool, req.electionId, ctx.now());
    // 2. The county is one this tier holds.
    if (!ctx.tier.scope.includes(req.countyId)) {
      throw new HttpError(404, 'county_not_in_scope', `${ctx.tier.id} does not hold this county`);
    }
    // 3. The alias is in the roster, and the credential is its ACTIVE voting key.
    const key = await requireActiveVotingKey(ctx, {
      electionId: req.electionId,
      countyId: req.countyId,
      alias: req.alias,
      credentialId: req.webauthn.credentialId,
    });
    // 4. The tracking code, then the voter's signature over the section 10.2 challenge.
    const tc = computeTrackingCode(req.ballot);
    if (bytesToB64u(tc) !== req.tc) {
      throw new HttpError(400, 'tc_mismatch', 'tc is not the hash of the ballot');
    }
    const challenge = computeCastChallenge({
      electionId: req.electionId,
      alias: req.alias,
      seq: req.seq,
      tc,
    });
    await requireVotingKeyAssertion(ctx, key, req.webauthn, challenge);
    // 5. Exactly the county's ballot style, and every proof.
    const failure = checkBallotStyleAndProofs(req, open.manifest);
    if (failure !== null) {
      const [code, message] = BALLOT_FAILURE[failure];
      throw new HttpError(400, code, message);
    }
    return tc;
  }

  async function store(
    client: PoolClient,
    req: CastRequestWire,
    tc: Uint8Array,
  ): Promise<
    | IntakeOutcome
    | { kind: 'equivocation'; tcStored: string }
    | { kind: 'stored_invalid'; row: StoredBallotRowFull }
  > {
    await lockAlias(client, req.electionId, req.alias);
    await lockTc(client, tc);
    // 6. Replay and order rules.
    const { rows } = await client.query<StoredBallotRow>(
      `SELECT county_id, seq, tc, board_seq, received_at FROM ballots
        WHERE election_id = $1 AND alias = $2 ORDER BY seq`,
      [req.electionId, req.alias],
    );
    const same = rows.find((r) => r.seq === req.seq);
    if (same !== undefined) {
      const stored = Uint8Array.from(same.tc);
      if (bytesToB64u(stored) === req.tc) {
        return {
          kind: 'replay',
          countyId: same.county_id,
          signed: confirmationOf(req, {
            countyId: same.county_id,
            seq: same.seq,
            tc: stored,
            boardSeq: Number(same.board_seq),
            receivedAt: same.received_at,
          }),
        };
      }
      return { kind: 'equivocation', tcStored: bytesToB64u(stored) };
    }
    const spoiled = await client.query('SELECT 1 FROM spoiled_ballots WHERE tc = $1', [
      Buffer.from(tc),
    ]);
    if ((spoiled.rowCount ?? 0) > 0) {
      throw new HttpError(409, 'spoiled', 'this ballot was audited (spoiled) and cannot be cast');
    }
    const dup = await client.query('SELECT 1 FROM ballots WHERE tc = $1', [Buffer.from(tc)]);
    if ((dup.rowCount ?? 0) > 0) {
      throw new HttpError(
        409,
        'duplicate_tc',
        'a ballot with this tracking code is already stored',
      );
    }
    const last = rows.at(-1)?.seq ?? 0;
    if (req.seq !== last + 1) {
      throw new HttpError(409, 'out_of_order', 'this is not the next ballot number for the alias');
    }
    if (o.seqLimit !== null && req.seq > o.seqLimit) {
      throw new HttpError(409, 'revote_limit', 'no more re-votes are allowed for this alias');
    }
    const active = await client.query(
      `SELECT 1 FROM roster_keys WHERE credential_id = $1 AND election_id = $2 AND county_id = $3
          AND alias = $4 AND status = 'active'`,
      [req.webauthn.credentialId, req.electionId, req.countyId, req.alias],
    );
    if ((active.rowCount ?? 0) === 0) {
      throw new HttpError(403, 'credential_not_active', 'this voting passkey is not active');
    }
    // A re-vote subtracts the superseded ballot from the sealed totals: only if the stored row is
    // still the ballot that was cast (its request hashes to its tc; THREAT_MODEL S03).
    let superseded: EncryptedBallotWire | null = null;
    if (req.seq > 1) {
      const prior = await client.query<StoredBallotRowFull>(
        `SELECT ${STORED_BALLOT_COLUMNS} FROM ballots
          WHERE election_id = $1 AND alias = $2 AND seq = $3`,
        [req.electionId, req.alias, req.seq - 1],
      );
      const row = prior.rows[0];
      if (row === undefined) throw new Error('voting: the superseded ballot row is missing');
      const verified = verifiedStoredRequest(row);
      if (verified === null) return { kind: 'stored_invalid', row };
      superseded = verified.ballot;
    }
    // 7. Board entry first (queues on board_head behind any lifecycle apply), then the state
    // re-read, the ballot row, the sealed totals and the counters.
    const entry = await ctx.board.append(client, 'ballot_cast', {
      electionId: req.electionId,
      countyId: req.countyId,
      alias: req.alias,
      seq: req.seq,
      tc: req.tc,
    });
    await requireStateAfterAppend(client, req.electionId);
    // Milliseconds, never DEFAULT now(): the stored row must regenerate this confirmation.
    const receivedAt = new Date(ctx.now().getTime());
    await client.query(
      `INSERT INTO ballots (election_id, county_id, alias, seq, tc, request, board_seq, received_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
      [
        req.electionId,
        req.countyId,
        req.alias,
        req.seq,
        Buffer.from(tc),
        JSON.stringify(req),
        entry.seq,
        receivedAt,
      ],
    );
    await applyBallotToTotals(client, {
      electionId: req.electionId,
      countyId: req.countyId,
      ballot: req.ballot,
      superseded,
      now: receivedAt,
    });
    return {
      kind: 'stored',
      countyId: req.countyId,
      signed: confirmationOf(req, {
        countyId: req.countyId,
        seq: req.seq,
        tc,
        boardSeq: entry.seq,
        receivedAt,
      }),
    };
  }

  async function equivocation(req: CastRequestWire, tcStored: string): Promise<never> {
    let created = false;
    try {
      const recorded = await recordAlert(ctx.pool, ctx.board, {
        kind: 'equivocation',
        electionId: req.electionId,
        countyId: req.countyId,
        observer: ctx.tier.id,
        detectedAt: ctx.now().toISOString(),
        alias: req.alias,
        seq: req.seq,
        tcStored,
        tcSubmitted: req.tc,
      });
      created = recorded.created;
    } catch (error) {
      ctx.log('error', 'intake: recording an equivocation alert failed', {
        electionId: req.electionId,
        countyId: req.countyId,
        sqlstate: pgErrorCode(error),
      });
    }
    throw new EquivocationError(created);
  }

  async function storedInvalid(row: StoredBallotRowFull): Promise<never> {
    try {
      await recordStoredBallotInvalid(ctx.pool, ctx.board, ctx.tier.id, ctx.now(), row);
    } catch (error) {
      ctx.log('error', 'intake: recording a stored_ballot_invalid alert failed', {
        electionId: row.election_id,
        countyId: row.county_id,
        sqlstate: pgErrorCode(error),
      });
    }
    throw new HttpError(
      409,
      'stored_ballot_invalid',
      "this database's stored copy of the previous ballot does not match its tracking code; " +
        'this was recorded as an alert',
    );
  }

  /**
   * The step-6 replay answer for a request this tier already STORED word for word, looked up
   * read-only: (election, alias, seq, tc) all equal. Used when steps 1 or 3 refuse a retry whose
   * first answer was lost: after closesAt, after CLOSED was applied, or after the key was replaced
   * (DESIGN 10.3: "idempotent, so retries are safe"). It reveals nothing new: GET /ballots/:tc
   * answers the same signed confirmation to anyone, and nothing is stored.
   */
  async function storedReplay(req: CastRequestWire): Promise<IntakeOutcome | null> {
    const { rows } = await ctx.pool.query<StoredBallotRow>(
      `SELECT county_id, seq, tc, board_seq, received_at FROM ballots
        WHERE election_id = $1 AND alias = $2 AND seq = $3 AND tc = $4`,
      [req.electionId, req.alias, req.seq, Buffer.from(b64uToBytes(req.tc, 32))],
    );
    const row = rows[0];
    if (row === undefined) return null;
    return {
      kind: 'replay',
      countyId: row.county_id,
      signed: confirmationOf(req, {
        countyId: row.county_id,
        seq: row.seq,
        tc: Uint8Array.from(row.tc),
        boardSeq: Number(row.board_seq),
        receivedAt: row.received_at,
      }),
    };
  }

  return {
    async cast(body: unknown): Promise<IntakeOutcome> {
      const req = parseCastRequest(body);
      let tc: Uint8Array;
      try {
        tc = await precheck(req);
      } catch (error) {
        if (error instanceof HttpError && REPLAYABLE_REFUSALS.has(error.code)) {
          let replay: IntakeOutcome | null = null;
          try {
            replay = await storedReplay(req);
          } catch (lookupError) {
            throw scrubbedError(lookupError);
          }
          if (replay !== null) return replay;
        }
        throw scrubbedError(error); // HttpErrors pass through unchanged
      }
      let result: Awaited<ReturnType<typeof store>>;
      try {
        result = await withTransaction(ctx.pool, (client) => store(client, req, tc));
      } catch (error) {
        if (error instanceof HttpError) throw error;
        // A concurrent writer won a unique race the locks did not cover (the same tc under
        // another alias): the same answers as the checks above.
        if (isUniqueViolation(error, 'ballots_tc_key')) {
          throw new HttpError(
            409,
            'duplicate_tc',
            'a ballot with this tracking code is already stored',
          );
        }
        throw scrubbedError(error);
      }
      if (result.kind === 'equivocation') return equivocation(req, result.tcStored);
      if (result.kind === 'stored_invalid') return storedInvalid(result.row);
      return result;
    },
  };
}

/** The stored tc for (election, county, alias, seq) at this tier, b64u; null if none. */
export async function storedTcFor(
  ctx: TierContext,
  key: { electionId: string; countyId: string; alias: string; seq: number },
): Promise<string | null> {
  const { rows } = await ctx.pool.query<{ tc: Buffer }>(
    `SELECT tc FROM ballots WHERE election_id = $1 AND county_id = $2 AND alias = $3 AND seq = $4`,
    [key.electionId, key.countyId, key.alias, key.seq],
  );
  const row = rows[0];
  return row === undefined ? null : bytesToB64u(Uint8Array.from(row.tc));
}
