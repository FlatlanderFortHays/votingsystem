// Phase 4b voting wire shapes (DESIGN 10, 14, 15): the voter's ballot view, the separate voting
// passkey, the roster, spoiled tracking codes, Check my vote, mismatch reports and the
// downloadable receipt. Browser-safe (zod only). The cast request and the signed confirmation live
// in ballot.ts and confirmation.ts.
import { z } from 'zod';
import {
  CredentialIdSchema,
  RegistrationResponseJsonSchema,
  WebAuthnCreationOptionsJsonSchema,
} from './auth.js';
import { CastRequestSchema, EncryptedBallotSchema, WebAuthnAssertionSchema } from './ballot.js';
import { RosterEntryWireSchema } from './board.js';
import { SignedConfirmationSchema } from './confirmation.js';
import { SignedManifestSchema, type ElectionManifest } from './manifest.js';
import {
  AliasSchema,
  B64u32Schema,
  b64uString,
  BoardSeqSchema,
  ElectionIdSchema,
  IsoTimestampSchema,
  SeqSchema,
  TierIdSchema,
  UuidSchema,
} from './primitives.js';

export const MY_BALLOT_FORMAT = 'vs-my-ballot/v1';
export const ROSTER_FORMAT = 'vs-roster/v1';
export const BALLOT_CHECK_FORMAT = 'vs-ballot-check/v1';
export const RECEIPT_FORMAT = 'vs-receipt/v1';
/** Voting keys one alias may ever have, revoked ones included. */
export const MAX_VOTING_KEYS_PER_ALIAS = 10;
export const VOTING_KEY_USER_NAME_PREFIX = 'Vote key · ';
/** Characters (code points) of the election title kept in the voting passkey's user.name. */
export const VOTING_KEY_TITLE_MAX = 48;

/**
 * The voting passkey's user.name and user.displayName, shown in the device's passkey dialog and
 * kept in the voter's password manager. Built only from fixed or checked data, never from text a
 * visitor typed: a version 1 manifest's title is the config template's (fixed), a version 2
 * manifest's title is the free election name chosen in the New election form, so it names only
 * the year ("Vote key · 2027 election"). Cut by code points, never inside a surrogate pair.
 */
export function votingKeyUserName(manifest: ElectionManifest): string {
  const subject =
    manifest.version === 2
      ? `${manifest.year} election`
      : [...manifest.title].slice(0, VOTING_KEY_TITLE_MAX).join('');
  return VOTING_KEY_USER_NAME_PREFIX + subject;
}
export const NextSeqSchema = z.int().min(1).max(1_000_001);
/** formatTrackingCode output: Crockford base32, 13 groups of 4. */
export const TrackingCodeDisplaySchema = z
  .string()
  .regex(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){12}$/);
/** The three tiers that hold a county's ballots, by role. */
export const TierRoleSchema = z.enum(['county', 'state', 'federal']);

// ---- GET /me/ballot?election=   (county, voter session) ----

export const MyBallotQuerySchema = z.strictObject({ election: ElectionIdSchema });
export const VotingKeyViewSchema = z.strictObject({
  credentialId: CredentialIdSchema,
  boardSeq: BoardSeqSchema, // the county's roster_entry that added it
  ready: z.boolean(), // stored at the county's state AND at federal
});
export const MyBallotResponseSchema = z.strictObject({
  format: z.literal(MY_BALLOT_FORMAT),
  electionId: ElectionIdSchema,
  countyId: TierIdSchema,
  alias: AliasSchema,
  nextSeq: NextSeqSchema, // the county's last stored seq for the alias + 1
  lastBallot: z.strictObject({ seq: SeqSchema, tc: B64u32Schema }).nullable(),
  votingKeys: z.array(VotingKeyViewSchema).max(1), // ACTIVE keys (0 or 1)
  votingKeysLeft: z.int().min(0).max(MAX_VOTING_KEYS_PER_ALIAS),
  seqLimit: SeqSchema.nullable(), // BALLOT_SEQ_LIMIT in force, null = none
  signedManifest: SignedManifestSchema, // the county's stored copy
});

// ---- POST /me/voting-key/options | verify   (county, voter session) ----

export const VotingKeyOptionsRequestSchema = z.strictObject({ electionId: ElectionIdSchema });
export const VotingKeyOptionsResponseSchema = z.strictObject({
  challengeId: UuidSchema,
  options: WebAuthnCreationOptionsJsonSchema,
});
export const VotingKeyVerifyRequestSchema = z.strictObject({
  challengeId: UuidSchema,
  response: RegistrationResponseJsonSchema,
});
export const VotingKeyVerifyResponseSchema = z.strictObject({
  electionId: ElectionIdSchema,
  countyId: TierIdSchema,
  credentialId: CredentialIdSchema,
  boardSeq: BoardSeqSchema,
  ready: z.literal(true),
});

// ---- POST /roster   (state, federal; tier-signed by the county) ----

export const RosterPushRequestSchema = z.strictObject({ entry: RosterEntryWireSchema });
export const RosterPushResponseSchema = z.strictObject({
  tier: TierIdSchema,
  electionId: ElectionIdSchema,
  countyId: TierIdSchema,
  alias: AliasSchema,
  countyBoardSeq: BoardSeqSchema,
  applied: z.boolean(), // false: this entry (or a newer one) was already applied
  boardSeq: BoardSeqSchema.nullable(), // this tier's own roster_entry, null when not applied now
});

// ---- GET /roster?election=&county=&after=&limit=   (every tier, public) ----

export const RosterQuerySchema = z.strictObject({
  election: ElectionIdSchema,
  county: TierIdSchema,
  after: AliasSchema.optional(),
  limit: z.coerce.number().pipe(z.int().min(1).max(1000)).default(500),
});
export const RosterKeyViewSchema = z.strictObject({
  credentialId: CredentialIdSchema,
  publicKey: b64uString(1, 2732),
  algorithm: z.int(),
  status: z.enum(['active', 'revoked']),
  countyBoardSeq: BoardSeqSchema,
});
export const RosterPageSchema = z.strictObject({
  format: z.literal(ROSTER_FORMAT),
  tier: TierIdSchema,
  electionId: ElectionIdSchema,
  countyId: TierIdSchema,
  asOf: IsoTimestampSchema,
  aliases: z
    .array(
      z.strictObject({
        alias: AliasSchema,
        keys: z.array(RosterKeyViewSchema).min(1).max(MAX_VOTING_KEYS_PER_ALIAS),
      }),
    )
    .max(1000), // ascending alias (byte order)
  next: AliasSchema.nullable(), // pass as `after` for the next page
});

// ---- POST /ballots/spoiled   (every tier; signed by the alias's ACTIVE voting passkey) ----
// The audited ballot's ciphertexts (never the revealed randomness) and a WebAuthn assertion over
// computeSpoilChallenge(electionId, alias, tc). Every tier checks tc = H(ballot), the signature
// against its roster, and the ballot's proofs under the alias (which bind it to that alias), so
// only the voter who encrypted a ballot can spoil it: nobody can spoil another voter's in-flight
// tc at a lagging tier (THREAT_MODEL S38).

export const SpoiledRequestSchema = z
  .strictObject({
    electionId: ElectionIdSchema,
    countyId: TierIdSchema,
    alias: AliasSchema,
    ballot: EncryptedBallotSchema,
    tc: B64u32Schema,
    webauthn: WebAuthnAssertionSchema,
  })
  .superRefine((req, ctx) => {
    if (req.ballot.electionId !== req.electionId) {
      ctx.addIssue({
        code: 'custom',
        path: ['ballot', 'electionId'],
        message: 'ballot.electionId must equal electionId',
      });
    }
    if (req.ballot.countyId !== req.countyId) {
      ctx.addIssue({
        code: 'custom',
        path: ['ballot', 'countyId'],
        message: 'ballot.countyId must equal countyId',
      });
    }
  });
export const SpoiledResponseSchema = z.strictObject({
  tier: TierIdSchema,
  electionId: ElectionIdSchema,
  countyId: TierIdSchema,
  tc: B64u32Schema,
  boardSeq: BoardSeqSchema,
  spoiledAt: IsoTimestampSchema,
});

// ---- GET /ballots/:tc   (every tier, public: Check my vote) ----

export const BallotCheckParamsSchema = z.strictObject({ tc: B64u32Schema });
export const BallotCheckSchema = z
  .strictObject({
    format: z.literal(BALLOT_CHECK_FORMAT),
    tier: TierIdSchema,
    tc: B64u32Schema,
    electionId: ElectionIdSchema,
    countyId: TierIdSchema,
    status: z.enum(['active', 'superseded', 'spoiled']),
    confirmation: SignedConfirmationSchema.nullable(), // null exactly when spoiled
    boardSeq: BoardSeqSchema, // the ballot_cast or ballot_spoiled entry
  })
  .superRefine((b, ctx) => {
    const issue = (path: PropertyKey[], message: string): void => {
      ctx.addIssue({ code: 'custom', path, message });
    };
    if ((b.confirmation === null) !== (b.status === 'spoiled')) {
      issue(['confirmation'], 'confirmation must be null exactly when the status is spoiled');
    }
    if (b.confirmation !== null) {
      const c = b.confirmation.confirmation;
      if (c.tc !== b.tc) issue(['confirmation', 'confirmation', 'tc'], 'tc must equal tc');
      if (c.tier !== b.tier)
        issue(['confirmation', 'confirmation', 'tier'], 'tier must equal tier');
      if (c.electionId !== b.electionId) {
        issue(['confirmation', 'confirmation', 'electionId'], 'electionId must equal electionId');
      }
      if (c.countyId !== b.countyId) {
        issue(['confirmation', 'confirmation', 'countyId'], 'countyId must equal countyId');
      }
      if (c.boardSeq !== b.boardSeq) {
        issue(['confirmation', 'confirmation', 'boardSeq'], 'boardSeq must equal boardSeq');
      }
    }
  });

// ---- GET /ballots?election=&county=&alias=[&seq=]   (every tier, public) ----
// An alias's newest ballot number here and one stored cast request word for word (the newest, or
// `seq`). Lets a browser see every tier's newest (seq, tc) before it encrypts a new ballot, and
// re-send a ballot one tier stored to a tier that missed it (the cast is signed by the voter, so
// the receiving tier's full intake judges it: no trust is added). Public: the boards and
// /reconcile/tcs already publish every (alias, seq, tc).

export const ALIAS_BALLOTS_FORMAT = 'vs-alias-ballots/v1';
export const AliasBallotsQuerySchema = z.strictObject({
  election: ElectionIdSchema,
  county: TierIdSchema,
  alias: AliasSchema,
  seq: z.coerce.number().pipe(SeqSchema).optional(),
});
export const AliasBallotsSchema = z
  .strictObject({
    format: z.literal(ALIAS_BALLOTS_FORMAT),
    tier: TierIdSchema,
    electionId: ElectionIdSchema,
    countyId: TierIdSchema,
    alias: AliasSchema,
    newest: z.strictObject({ seq: SeqSchema, tc: B64u32Schema }).nullable(),
    // The requested ballot (default: the newest); null when this tier holds no such ballot.
    ballot: z
      .strictObject({
        seq: SeqSchema,
        tc: B64u32Schema,
        boardSeq: BoardSeqSchema,
        request: CastRequestSchema,
      })
      .nullable(),
  })
  .superRefine((r, ctx) => {
    const b = r.ballot;
    if (b === null) return;
    const req = b.request;
    if (
      req.electionId !== r.electionId ||
      req.countyId !== r.countyId ||
      req.alias !== r.alias ||
      req.seq !== b.seq ||
      req.tc !== b.tc
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['ballot', 'request'],
        message: 'the request must be for this election, county, alias, seq and tc',
      });
    }
    if (r.newest === null || b.seq > r.newest.seq) {
      ctx.addIssue({ code: 'custom', path: ['ballot', 'seq'], message: 'seq above newest' });
    }
  });

// ---- POST /alerts/mismatch   (every tier, public) ----

export const MismatchClaimSchema = z.strictObject({
  electionId: ElectionIdSchema,
  countyId: TierIdSchema,
  alias: AliasSchema,
  seq: SeqSchema,
  tc: B64u32Schema, // the tc the browser computed and cast
});
export const MismatchReportRequestSchema = z.strictObject({
  claim: MismatchClaimSchema,
  reported: SignedConfirmationSchema,
});
export const MismatchReportResponseSchema = z.strictObject({
  tier: TierIdSchema,
  recorded: z.boolean(), // false: the same alert already existed
  alertId: z.int().min(1).nullable(),
  boardSeq: BoardSeqSchema.nullable(),
});

// ---- the downloadable receipt: never the choice (strict: no other field can exist) ----

export const ReceiptSchema = z
  .strictObject({
    format: z.literal(RECEIPT_FORMAT),
    electionId: ElectionIdSchema,
    countyId: TierIdSchema,
    alias: AliasSchema,
    seq: SeqSchema,
    tc: B64u32Schema,
    trackingCode: TrackingCodeDisplaySchema,
    issuedAt: IsoTimestampSchema,
    confirmations: z.strictObject({
      county: SignedConfirmationSchema,
      state: SignedConfirmationSchema,
      federal: SignedConfirmationSchema,
    }),
  })
  .superRefine((r, ctx) => {
    const tiers = new Set<string>();
    for (const role of TierRoleSchema.options) {
      const c = r.confirmations[role].confirmation;
      const path = ['confirmations', role, 'confirmation'];
      for (const key of ['electionId', 'countyId', 'alias', 'seq', 'tc'] as const) {
        if (c[key] !== r[key]) {
          ctx.addIssue({
            code: 'custom',
            path: [...path, key],
            message: `${key} must equal ${key}`,
          });
        }
      }
      if (tiers.has(c.tier)) {
        ctx.addIssue({
          code: 'custom',
          path: [...path, 'tier'],
          message: 'the three confirmations must come from three different tiers',
        });
      }
      tiers.add(c.tier);
    }
  });

export type TierRole = z.infer<typeof TierRoleSchema>;
export type MyBallotQuery = z.infer<typeof MyBallotQuerySchema>;
export type VotingKeyView = z.infer<typeof VotingKeyViewSchema>;
export type MyBallotResponse = z.infer<typeof MyBallotResponseSchema>;
export type VotingKeyOptionsRequest = z.infer<typeof VotingKeyOptionsRequestSchema>;
export type VotingKeyOptionsResponse = z.infer<typeof VotingKeyOptionsResponseSchema>;
export type VotingKeyVerifyRequest = z.infer<typeof VotingKeyVerifyRequestSchema>;
export type VotingKeyVerifyResponse = z.infer<typeof VotingKeyVerifyResponseSchema>;
export type RosterPushRequest = z.infer<typeof RosterPushRequestSchema>;
export type RosterPushResponse = z.infer<typeof RosterPushResponseSchema>;
export type RosterQuery = z.infer<typeof RosterQuerySchema>;
export type RosterKeyView = z.infer<typeof RosterKeyViewSchema>;
export type RosterPage = z.infer<typeof RosterPageSchema>;
export type SpoiledRequest = z.infer<typeof SpoiledRequestSchema>;
export type SpoiledResponse = z.infer<typeof SpoiledResponseSchema>;
export type BallotCheckParams = z.infer<typeof BallotCheckParamsSchema>;
export type AliasBallotsQuery = z.infer<typeof AliasBallotsQuerySchema>;
export type AliasBallots = z.infer<typeof AliasBallotsSchema>;
export type BallotCheck = z.infer<typeof BallotCheckSchema>;
export type MismatchClaim = z.infer<typeof MismatchClaimSchema>;
export type MismatchReportRequest = z.infer<typeof MismatchReportRequestSchema>;
export type MismatchReportResponse = z.infer<typeof MismatchReportResponseSchema>;
export type Receipt = z.infer<typeof ReceiptSchema>;
