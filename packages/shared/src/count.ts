// Phase 5b (DESIGN 8.6, 12): the count. Federal's signed count basis (two of three per county), the
// trustees' decryption shares, each tier's per-county results, the public totals and reconcile
// summary, and the pure rules every reader (federal, followers, the trustee CLI, the simulator and
// the browser) applies to them. Browser-safe (zod only). Never imports board.ts (board.ts imports
// this file for the decryption_share, result and count_basis bodies).
import { z } from 'zod';
import { SnapshotDigestSchema, type SnapshotDigest } from './alerts.js';
import { DecryptionShareSchema } from './ballot.js';
import type { ElectionManifest } from './manifest.js';
import {
  B64u32Schema,
  B64u64Schema,
  BoardSeqSchema,
  ContestIdSchema,
  CountSchema,
  ElectionIdSchema,
  ElectionStateSchema,
  IsoTimestampSchema,
  OptionIdSchema,
  TierIdSchema,
  TierKindSchema,
  TrusteeIdSchema,
} from './primitives.js';
import { ReconcileSnapshotSchema } from './reconcile.js';

// ---- constants ----

export const COUNT_BASIS_FORMAT = 'vs-count-basis/v1';
export const COUNT_VIEW_FORMAT = 'vs-count/v1';
export const TRUSTEE_SHARES_FORMAT = 'vs-trustee-shares/v1';
export const DECRYPTION_SHARES_ENTRY_FORMAT = 'vs-decryption-shares/v1';
export const RESULT_FORMAT = 'vs-result/v1';
export const RESULTS_FORMAT = 'vs-results/v1';
export const TOTALS_FORMAT = 'vs-totals/v1';
export const RECONCILE_SUMMARY_FORMAT = 'vs-reconcile-summary/v1';
/** Most share targets a count may have (one trustee's upload); bounds bodies and answers. */
export const MAX_TRUSTEE_SHARES = 512;
/** Refused share uploads listed in the count view (newest last). */
export const MAX_COUNT_REFUSALS = 50;
export const TIER_ROLES = ['county', 'state', 'federal'] as const;

type Issue = (path: PropertyKey[], message: string) => void;
function issuer(ctx: z.RefinementCtx): Issue {
  return (path, message) => {
    ctx.addIssue({ code: 'custom', path, message });
  };
}

// ---- schemas ----

// TierRoleSchema and TierRole (the same three roles) are exported by voting.ts; voting.ts imports
// board.ts, which imports this file, so this file keeps its own unexported copy (a test asserts the
// two agree).
const TierRoleSchema = z.enum(TIER_ROLES);
type TierRole = (typeof TIER_ROLES)[number];

// The agreed totals, exactly as totalsToJson (@vs/crypto/ledger) builds them and computeTotalsHash
// hashes them: contests sorted by contestId, options by optionId (code-unit order; ids are ASCII).
export const CountTotalsSchema = z.strictObject({
  electionId: ElectionIdSchema,
  countyId: TierIdSchema,
  contests: z
    .array(
      z.strictObject({
        contestId: ContestIdSchema,
        options: z
          .array(
            z.strictObject({
              optionId: OptionIdSchema,
              alpha: B64u32Schema,
              beta: B64u32Schema,
              ballotCount: CountSchema,
            }),
          )
          .min(1)
          .max(32),
      }),
    )
    .max(16),
});

export const ObservationStatusSchema = z.enum(['ok', 'unreachable', 'not_closed']);
export const TierObservationSchema = z
  .strictObject({
    role: TierRoleSchema,
    tier: TierIdSchema,
    status: ObservationStatusSchema,
    digest: SnapshotDigestSchema.nullable(), // the five digest fields of the tier's snapshot
    asOf: IsoTimestampSchema.nullable(), // that snapshot's asOf
    // unreachable: 'timeout' | 'network' | 'bad_response' | 'http_<status>';
    // not_closed: 'state:<STATE>' | 'state:none' | 'no_record' | 'record_invalid' | 'other_manifest'
    detail: z
      .string()
      .regex(/^[A-Za-z0-9_:-]{1,60}$/)
      .nullable(),
  })
  .refine(
    (o) =>
      (o.status === 'ok') === (o.digest !== null) &&
      (o.status === 'ok') === (o.asOf !== null) &&
      (o.status === 'ok') === (o.detail === null),
    { message: 'digest and asOf exactly for an ok observation, detail exactly otherwise' },
  );

export const CountyOutcomeSchema = z.enum(['agreed', 'two_of_three', 'withheld']);
export const WithheldReasonSchema = z.enum([
  'no_majority', // two or three observed, no two equal
  'too_few_observations', // at most one observed
  'totals_unavailable', // two agree, but federal could not obtain totals hashing to the agreed hash
  'totals_malformed', // the agreed totals do not fit the county's ballot style
]);

export const CountBasisCountySchema = z
  .strictObject({
    countyId: TierIdSchema,
    observations: z.tuple([TierObservationSchema, TierObservationSchema, TierObservationSchema]),
    outcome: CountyOutcomeSchema,
    oddTier: TierIdSchema.nullable(),
    reason: WithheldReasonSchema.nullable(),
    agreed: SnapshotDigestSchema.nullable(),
    totals: CountTotalsSchema.nullable(),
  })
  .superRefine((c, ctx) => {
    const issue = issuer(ctx);
    c.observations.forEach((o, i) => {
      if (o.role !== TIER_ROLES[i]) {
        issue(['observations', i, 'role'], `observation ${i} must be the ${TIER_ROLES[i]} role`);
      }
    });
    if (c.observations[0].tier !== c.countyId) {
      issue(['observations', 0, 'tier'], 'the county observation must be of countyId');
    }
    switch (c.outcome) {
      case 'agreed':
        if (c.oddTier !== null) issue(['oddTier'], 'an agreed county has no odd tier');
        if (c.reason !== null) issue(['reason'], 'an agreed county has no reason');
        if (c.agreed === null) issue(['agreed'], 'an agreed county has an agreed digest');
        if (c.totals === null) issue(['totals'], 'an agreed county has totals');
        break;
      case 'two_of_three':
        if (c.oddTier === null || !c.observations.some((o) => o.tier === c.oddTier)) {
          issue(['oddTier'], 'a two-of-three county names one of its observed tiers as odd');
        }
        if (c.reason !== null) issue(['reason'], 'a two-of-three county has no reason');
        if (c.agreed === null) issue(['agreed'], 'a two-of-three county has an agreed digest');
        if (c.totals === null) issue(['totals'], 'a two-of-three county has totals');
        break;
      case 'withheld':
        if (c.oddTier !== null) issue(['oddTier'], 'a withheld county has no odd tier');
        if (c.reason === null) issue(['reason'], 'a withheld county has a reason');
        if (c.agreed !== null) issue(['agreed'], 'a withheld county has no agreed digest');
        if (c.totals !== null) issue(['totals'], 'a withheld county has no totals');
        break;
    }
    if (c.totals !== null && c.totals.countyId !== c.countyId) {
      issue(['totals', 'countyId'], 'totals must be of countyId');
    }
  });

export const CountBasisSchema = z
  .strictObject({
    format: z.literal(COUNT_BASIS_FORMAT),
    electionId: ElectionIdSchema,
    manifestHash: B64u32Schema, // the manifest record 5 binds
    tallyingRecordHash: B64u32Schema, // electionRecordHash(record 5)
    at: IsoTimestampSchema, // record 5's `at`
    counties: z.array(CountBasisCountySchema).min(1).max(256),
  })
  .superRefine((b, ctx) => {
    const issue = issuer(ctx);
    const seen = new Set<string>();
    b.counties.forEach((c, i) => {
      if (seen.has(c.countyId))
        issue(['counties', i, 'countyId'], `duplicate county ${c.countyId}`);
      seen.add(c.countyId);
      if (c.totals !== null && c.totals.electionId !== b.electionId) {
        issue(['counties', i, 'totals', 'electionId'], 'totals must be of the basis election');
      }
    });
  });
// Canonical encoding: JCS (RFC 8785) of the CountBasis value, as for manifests and records.
// Signed by federal: Ed25519 over lpUtf8('vs/sig/count-basis/v1') || JCS(basis).
export const SignedCountBasisSchema = z.strictObject({
  basis: CountBasisSchema,
  signature: B64u64Schema,
});

function checkShareList(
  f: { trusteeId: string; shares: readonly z.infer<typeof DecryptionShareSchema>[] },
  issue: Issue,
): void {
  const seen = new Set<string>();
  f.shares.forEach((s, i) => {
    if (s.trusteeId !== f.trusteeId) {
      issue(['shares', i, 'trusteeId'], 'every share must be of the file trustee');
    }
    const key = `${s.countyId}|${s.contestId}|${s.optionId}`;
    if (seen.has(key)) issue(['shares', i], `duplicate share for ${key}`);
    seen.add(key);
  });
}

// One trustee's upload (and the trustee:decrypt output file <trustee>.shares.json).
export const TrusteeSharesFileSchema = z
  .strictObject({
    format: z.literal(TRUSTEE_SHARES_FORMAT),
    electionId: ElectionIdSchema,
    trusteeId: TrusteeIdSchema,
    basisHash: B64u32Schema,
    shares: z.array(DecryptionShareSchema).min(1).max(MAX_TRUSTEE_SHARES),
    createdAt: IsoTimestampSchema,
  })
  .superRefine((f, ctx) => {
    checkShareList(f, issuer(ctx));
  });

// Board body of 'decryption_share' (one entry per trustee per tier: the shares this tier verified
// and stored, for the counties of its scope, in share-target order).
export const DecryptionSharesBodySchema = z
  .strictObject({
    format: z.literal(DECRYPTION_SHARES_ENTRY_FORMAT),
    electionId: ElectionIdSchema,
    trusteeId: TrusteeIdSchema,
    basisHash: B64u32Schema,
    shares: z.array(DecryptionShareSchema).min(1).max(MAX_TRUSTEE_SHARES),
  })
  .superRefine((f, ctx) => {
    checkShareList(f, issuer(ctx));
  });

export const ContestCountsSchema = z
  .array(
    z.strictObject({
      contestId: ContestIdSchema,
      options: z
        .array(z.strictObject({ optionId: OptionIdSchema, count: CountSchema }))
        .min(1)
        .max(32),
    }),
  )
  .min(1)
  .max(16);

export const ResultStatusSchema = z.enum(['counted', 'disputed', 'withheld']);
export const ResultReasonSchema = z.enum([
  'totals_differ', // disputed: this tier's own totals are not the agreed ones
  'no_majority',
  'too_few_observations',
  'totals_unavailable',
  'totals_malformed',
]);
const WITHHELD_REASONS: ReadonlySet<string> = new Set(WithheldReasonSchema.options);

// Board body of 'result': one per county per tier.
export const ResultBodySchema = z
  .strictObject({
    format: z.literal(RESULT_FORMAT),
    electionId: ElectionIdSchema,
    countyId: TierIdSchema,
    tier: TierIdSchema, // the tier that decided and signed it
    basisHash: B64u32Schema,
    status: ResultStatusSchema,
    totalsHash: B64u32Schema, // this tier's own totalsHash for the county when it decided
    ballotCount: CountSchema, // counted: the agreed ballotCount; otherwise this tier's own
    contests: ContestCountsSchema.nullable(), // counted only: ballot-style order (manifest order)
    reason: ResultReasonSchema.nullable(),
  })
  .superRefine((r, ctx) => {
    const issue = issuer(ctx);
    if ((r.status === 'counted') !== (r.contests !== null)) {
      issue(['contests'], 'contests exactly for a counted result');
    }
    switch (r.status) {
      case 'counted':
        if (r.reason !== null) issue(['reason'], 'a counted result has no reason');
        break;
      case 'disputed':
        if (r.reason !== 'totals_differ')
          issue(['reason'], "a disputed result's reason is totals_differ");
        break;
      case 'withheld':
        if (r.reason === null || !WITHHELD_REASONS.has(r.reason)) {
          issue(['reason'], 'a withheld result names a withheld reason');
        }
        break;
    }
  });

// GET /results entry: the board entry itself (verify its hash and signature against the tier key).
export const ResultEntryWireSchema = z.strictObject({
  seq: BoardSeqSchema,
  prevHash: B64u32Schema,
  entryType: z.literal('result'),
  body: ResultBodySchema,
  entryHash: B64u32Schema,
  sig: B64u64Schema,
  createdAt: IsoTimestampSchema,
});

export const BasisCheckSchema = z.strictObject({
  countyId: TierIdSchema,
  self: z.enum(['same', 'not_observed']), // this tier's own snapshot vs the basis's observation of it
  federal: z.enum(['same', 'not_observed', 'not_checked']), // federal's current snapshot vs basis
  peer: z.enum(['same', 'not_observed', 'differs', 'unreachable']), // the third tier (evidence only)
  ownTotals: z.enum(['agreed', 'differs', 'withheld']), // own totalsHash vs the agreed one
});
export const BasisStatusSchema = z.enum(['none', 'accepted', 'refused']);
export const TierBasisViewSchema = z
  .strictObject({
    status: BasisStatusSchema,
    basisHash: B64u32Schema.nullable(),
    reason: z
      .string()
      .regex(/^[a-z0-9_]{1,64}$/)
      .nullable(),
    detail: z.string().max(300).nullable(),
    checks: z.array(BasisCheckSchema).max(256),
  })
  .superRefine((v, ctx) => {
    const issue = issuer(ctx);
    switch (v.status) {
      case 'none':
        if (v.basisHash !== null) issue(['basisHash'], 'no basis has no basisHash');
        if (v.reason !== null) issue(['reason'], 'no basis has no reason');
        break;
      case 'accepted':
        if (v.basisHash === null) issue(['basisHash'], 'an accepted basis has a basisHash');
        if (v.reason !== null) issue(['reason'], 'an accepted basis has no reason');
        break;
      case 'refused':
        if (v.basisHash === null) issue(['basisHash'], 'a refused basis has a basisHash');
        if (v.reason === null) issue(['reason'], 'a refused basis has a reason');
        break;
    }
  });
export const TierShareStatusSchema = z.strictObject({
  trusteeId: TrusteeIdSchema,
  status: z.enum(['stored', 'waiting', 'refused', 'not_needed']),
  reason: z
    .string()
    .regex(/^[a-z0-9_]{1,64}$/)
    .nullable(), // refused only
  boardSeq: BoardSeqSchema.nullable(), // this tier's decryption_share entry, when stored
});
export const ResultsQuerySchema = z.strictObject({ election: ElectionIdSchema });
export const TierResultsSchema = z
  .strictObject({
    format: z.literal(RESULTS_FORMAT),
    tier: TierIdSchema,
    kind: TierKindSchema,
    electionId: ElectionIdSchema,
    state: ElectionStateSchema.nullable(), // this tier's own state of the election
    basis: TierBasisViewSchema,
    shares: z.array(TierShareStatusSchema).max(16), // manifest trustee order; [] before a basis
    results: z.array(ResultEntryWireSchema).max(256), // this tier's result entries, scope order
  })
  .superRefine((t, ctx) => {
    const issue = issuer(ctx);
    const seen = new Set<string>();
    t.results.forEach((e, i) => {
      if (e.body.tier !== t.tier) issue(['results', i, 'body', 'tier'], 'a result of another tier');
      if (e.body.electionId !== t.electionId) {
        issue(['results', i, 'body', 'electionId'], 'a result of another election');
      }
      if (seen.has(e.body.countyId)) {
        issue(['results', i, 'body', 'countyId'], `duplicate result for ${e.body.countyId}`);
      }
      seen.add(e.body.countyId);
    });
  });

export const TotalsQuerySchema = z.strictObject({
  election: ElectionIdSchema,
  county: TierIdSchema,
});
export const TierTotalsSchema = z
  .strictObject({
    format: z.literal(TOTALS_FORMAT),
    tier: TierIdSchema,
    electionId: ElectionIdSchema,
    countyId: TierIdSchema,
    state: ElectionStateSchema, // CLOSED, TALLYING or CERTIFIED
    totals: CountTotalsSchema,
    totalsHash: B64u32Schema, // convenience copy; verifiers recompute it
    asOf: IsoTimestampSchema,
  })
  .superRefine((t, ctx) => {
    const issue = issuer(ctx);
    if (t.totals.electionId !== t.electionId) {
      issue(['totals', 'electionId'], 'totals of another election');
    }
    if (t.totals.countyId !== t.countyId) issue(['totals', 'countyId'], 'totals of another county');
  });

export const ReconcileSummaryQuerySchema = z.strictObject({ election: ElectionIdSchema });
export const ReconcileSummarySchema = z
  .strictObject({
    format: z.literal(RECONCILE_SUMMARY_FORMAT),
    tier: TierIdSchema,
    kind: TierKindSchema,
    electionId: ElectionIdSchema,
    asOf: IsoTimestampSchema,
    counties: z
      .array(
        z.strictObject({
          snapshot: ReconcileSnapshotSchema,
          rosterAliases: CountSchema, // distinct aliases in roster_keys for (election, county)
        }),
      )
      .min(1)
      .max(256), // this tier's scope, config order
  })
  .superRefine((s, ctx) => {
    const issue = issuer(ctx);
    const seen = new Set<string>();
    s.counties.forEach((c, i) => {
      if (c.snapshot.tier !== s.tier) issue(['counties', i, 'snapshot', 'tier'], 'another tier');
      if (c.snapshot.electionId !== s.electionId) {
        issue(['counties', i, 'snapshot', 'electionId'], 'another election');
      }
      if (seen.has(c.snapshot.countyId)) {
        issue(['counties', i, 'snapshot', 'countyId'], `duplicate county ${c.snapshot.countyId}`);
      }
      seen.add(c.snapshot.countyId);
    });
  });

export const StartCountRequestSchema = z.strictObject({ confirm: z.literal(true) });
export const CertifyRequestSchema = z.strictObject({ confirm: z.literal(true) });

export const CountRefusalSchema = z.strictObject({
  trusteeId: TrusteeIdSchema,
  countyId: TierIdSchema,
  contestId: ContestIdSchema,
  optionId: OptionIdSchema,
  reason: z.literal('invalid_share'),
  at: IsoTimestampSchema,
});
export const CountTrusteeViewSchema = z.strictObject({
  trusteeId: TrusteeIdSchema,
  shares: z.array(DecryptionShareSchema).max(MAX_TRUSTEE_SHARES).nullable(), // null: not uploaded
  uploadedAt: IsoTimestampSchema.nullable(),
  boardSeq: BoardSeqSchema.nullable(), // federal's decryption_share entry
});
// GET /elections/:id/count (federal, public)
export const CountViewSchema = z
  .strictObject({
    format: z.literal(COUNT_VIEW_FORMAT),
    electionId: ElectionIdSchema,
    state: ElectionStateSchema, // federal's (unsigned) current state
    basis: SignedCountBasisSchema.nullable(),
    basisHash: B64u32Schema.nullable(),
    basisBoardSeq: BoardSeqSchema.nullable(),
    trustees: z.array(CountTrusteeViewSchema).min(1).max(16), // manifest trustee order
    refusals: z.array(CountRefusalSchema).max(MAX_COUNT_REFUSALS),
  })
  .superRefine((v, ctx) => {
    const issue = issuer(ctx);
    const set = [v.basis !== null, v.basisHash !== null, v.basisBoardSeq !== null];
    if (!(set.every((x) => x) || set.every((x) => !x))) {
      issue(['basis'], 'basis, basisHash and basisBoardSeq are all set or all null');
    }
    if (v.basis === null) {
      v.trustees.forEach((t, i) => {
        if (t.shares !== null) issue(['trustees', i, 'shares'], 'no shares before a basis');
      });
    }
  });

export type CountTotals = z.infer<typeof CountTotalsSchema>;
export type ObservationStatus = z.infer<typeof ObservationStatusSchema>;
export type TierObservation = z.infer<typeof TierObservationSchema>;
export type CountyOutcome = z.infer<typeof CountyOutcomeSchema>;
export type WithheldReason = z.infer<typeof WithheldReasonSchema>;
export type CountBasisCounty = z.infer<typeof CountBasisCountySchema>;
export type CountBasis = z.infer<typeof CountBasisSchema>;
export type SignedCountBasis = z.infer<typeof SignedCountBasisSchema>;
export type TrusteeSharesFile = z.infer<typeof TrusteeSharesFileSchema>;
export type DecryptionSharesBody = z.infer<typeof DecryptionSharesBodySchema>;
export type ContestCounts = z.infer<typeof ContestCountsSchema>;
export type ResultStatus = z.infer<typeof ResultStatusSchema>;
export type ResultReason = z.infer<typeof ResultReasonSchema>;
export type ResultBody = z.infer<typeof ResultBodySchema>;
export type ResultEntryWire = z.infer<typeof ResultEntryWireSchema>;
export type BasisCheck = z.infer<typeof BasisCheckSchema>;
export type BasisStatus = z.infer<typeof BasisStatusSchema>;
export type TierBasisView = z.infer<typeof TierBasisViewSchema>;
export type TierShareStatus = z.infer<typeof TierShareStatusSchema>;
export type ResultsQuery = z.infer<typeof ResultsQuerySchema>;
export type TierResults = z.infer<typeof TierResultsSchema>;
export type TotalsQuery = z.infer<typeof TotalsQuerySchema>;
export type TierTotals = z.infer<typeof TierTotalsSchema>;
export type ReconcileSummaryQuery = z.infer<typeof ReconcileSummaryQuerySchema>;
export type ReconcileSummary = z.infer<typeof ReconcileSummarySchema>;
export type StartCountRequest = z.infer<typeof StartCountRequestSchema>;
export type CertifyRequest = z.infer<typeof CertifyRequestSchema>;
export type CountRefusal = z.infer<typeof CountRefusalSchema>;
export type CountTrusteeView = z.infer<typeof CountTrusteeViewSchema>;
export type CountView = z.infer<typeof CountViewSchema>;

// ---- pure rules (never throw) ----

/** The five digest fields equal. */
export function digestsEqual(a: SnapshotDigest, b: SnapshotDigest): boolean {
  return (
    a.ballotCount === b.ballotCount &&
    a.submissionCount === b.submissionCount &&
    a.activeSetHash === b.activeSetHash &&
    a.submissionSetHash === b.submissionSetHash &&
    a.totalsHash === b.totalsHash
  );
}

export interface CountyDecision {
  outcome: CountyOutcome;
  oddTier: string | null;
  reason: 'no_majority' | 'too_few_observations' | null;
  agreed: SnapshotDigest | null;
}

/**
 * The two-of-three rule. ok = observations with status 'ok'.
 * - ok.length <= 1: withheld, too_few_observations.
 * - ok.length === 3 and all three digests equal: agreed (agreed = that digest, oddTier null).
 * - ok.length === 3 and exactly one pair equal: two_of_three, oddTier = the third's tier.
 * - ok.length === 3 and no pair equal: withheld, no_majority.
 * - ok.length === 2 and equal: two_of_three, oddTier = the non-ok observation's tier.
 * - ok.length === 2 and different: withheld, no_majority.
 */
export function decideCountyOutcome(observations: readonly TierObservation[]): CountyDecision {
  const withheld = (reason: 'no_majority' | 'too_few_observations'): CountyDecision => ({
    outcome: 'withheld',
    oddTier: null,
    reason,
    agreed: null,
  });
  const ok = observations.filter(
    (o): o is TierObservation & { digest: SnapshotDigest } =>
      o.status === 'ok' && o.digest !== null,
  );
  if (ok.length <= 1) return withheld('too_few_observations');
  if (ok.length === 2) {
    const [a, b] = ok as [(typeof ok)[number], (typeof ok)[number]];
    if (!digestsEqual(a.digest, b.digest)) return withheld('no_majority');
    const odd = observations.find((o) => !(o.status === 'ok' && o.digest !== null));
    return {
      outcome: 'two_of_three',
      oddTier: odd?.tier ?? null,
      reason: null,
      agreed: { ...a.digest },
    };
  }
  if (ok.length === 3) {
    const [a, b, c] = ok as [(typeof ok)[number], (typeof ok)[number], (typeof ok)[number]];
    const ab = digestsEqual(a.digest, b.digest);
    const ac = digestsEqual(a.digest, c.digest);
    const bc = digestsEqual(b.digest, c.digest);
    if (ab && ac && bc) {
      return { outcome: 'agreed', oddTier: null, reason: null, agreed: { ...a.digest } };
    }
    if (ab)
      return { outcome: 'two_of_three', oddTier: c.tier, reason: null, agreed: { ...a.digest } };
    if (ac)
      return { outcome: 'two_of_three', oddTier: b.tier, reason: null, agreed: { ...a.digest } };
    if (bc)
      return { outcome: 'two_of_three', oddTier: a.tier, reason: null, agreed: { ...b.digest } };
    return withheld('no_majority');
  }
  // More than three observations is not a basis county; nothing sensible to decide.
  return withheld('no_majority');
}

/** Roles whose observation is ok and equals `agreed` ([] when agreed is null). */
export function agreeingRoles(county: CountBasisCounty): TierRole[] {
  const agreed = county.agreed;
  if (agreed === null) return [];
  return county.observations
    .filter((o) => o.status === 'ok' && o.digest !== null && digestsEqual(o.digest, agreed))
    .map((o) => o.role);
}

/** Tiers that are an agreeing role of at least one non-withheld county of the basis. */
export function agreeingTiers(basis: CountBasis): Set<string> {
  const out = new Set<string>();
  for (const county of basis.counties) {
    if (county.outcome === 'withheld') continue;
    const roles = new Set<TierRole>(agreeingRoles(county));
    for (const o of county.observations) if (roles.has(o.role)) out.add(o.tier);
  }
  return out;
}

const byCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Do the agreed totals fit the county's ballot style in `manifest`? totals.electionId and countyId
 * match; ballotCount === 0 ⇒ contests is []; otherwise contests are exactly the style's contests
 * sorted by contestId, each with exactly the manifest contest's options sorted by optionId, and every
 * option's ballotCount === ballotCount.
 */
export function totalsFitStyle(
  totals: CountTotals,
  manifest: ElectionManifest,
  countyId: string,
  ballotCount: number,
): boolean {
  try {
    if (totals.electionId !== manifest.electionId || totals.countyId !== countyId) return false;
    if (ballotCount === 0) return totals.contests.length === 0;
    const style = manifest.ballotStyles.find((s) => s.countyId === countyId);
    if (style === undefined) return false;
    const contestIds = [...style.contestIds].sort(byCodeUnits);
    if (totals.contests.length !== contestIds.length) return false;
    for (let i = 0; i < contestIds.length; i++) {
      const got = totals.contests[i];
      const contest = manifest.contests.find((c) => c.contestId === contestIds[i]);
      if (got === undefined || contest === undefined || got.contestId !== contest.contestId) {
        return false;
      }
      const optionIds = contest.options.map((o) => o.optionId).sort(byCodeUnits);
      if (got.options.length !== optionIds.length) return false;
      for (let j = 0; j < optionIds.length; j++) {
        const option = got.options[j];
        if (option === undefined || option.optionId !== optionIds[j]) return false;
        if (option.ballotCount !== ballotCount) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/** Two ContestCounts equal (same contests and options in the same order, same counts). */
export function contestCountsEqual(a: ContestCounts, b: ContestCounts): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined || y === undefined || x.contestId !== y.contestId) return false;
    if (x.options.length !== y.options.length) return false;
    for (let j = 0; j < x.options.length; j++) {
      const o = x.options[j];
      const p = y.options[j];
      if (o === undefined || p === undefined || o.optionId !== p.optionId || o.count !== p.count) {
        return false;
      }
    }
  }
  return true;
}

export interface CountyResolution {
  countyId: string;
  /** counted: the agreeing tiers published identical numbers; waiting: some agreeing tier has not
   *  published yet; conflict: an agreeing tier published disputed/withheld or other numbers;
   *  withheld: the basis withheld the county. */
  status: 'counted' | 'waiting' | 'conflict' | 'withheld';
  contests: ContestCounts | null; // counted only
  agreeing: TierRole[];
  /** Each role's published result compared with the resolved numbers. */
  perRole: Record<TierRole, 'same' | 'disputed' | 'differs' | 'withheld' | 'missing'>;
  reason: WithheldReason | null; // withheld only
}

/**
 * Inputs are result bodies already verified (signature, tier, election, basisHash, scope).
 * Withheld basis county → withheld (perRole: 'withheld' when that role published withheld, else
 * 'missing' or 'differs'). Otherwise agreeing = agreeingRoles, checked in this order: an agreeing
 * role without a result → waiting; an agreeing role whose result is not counted, or two agreeing
 * roles with different numbers → conflict; else counted with those numbers.
 * perRole compares each role's result with the resolved numbers: null → missing, disputed →
 * disputed, withheld → withheld, counted → same or differs. While the county is waiting or in
 * conflict there are no resolved numbers; counted results are then compared with federal's when
 * federal is agreeing and published counted numbers, else with the first agreeing role's (role
 * order) counted numbers.
 */
export function resolveCountyResult(input: {
  county: CountBasisCounty;
  results: Record<TierRole, ResultBody | null>;
}): CountyResolution {
  const { county, results } = input;
  if (county.outcome === 'withheld') {
    const perRole = {} as CountyResolution['perRole'];
    for (const role of TIER_ROLES) {
      const r = results[role];
      perRole[role] = r === null ? 'missing' : r.status === 'withheld' ? 'withheld' : 'differs';
    }
    return {
      countyId: county.countyId,
      status: 'withheld',
      contests: null,
      agreeing: [],
      perRole,
      reason: county.reason,
    };
  }
  const agreeing = agreeingRoles(county);
  let missing = false;
  let conflict = agreeing.length === 0; // a valid non-withheld county always has agreeing roles
  let numbers: ContestCounts | null = null;
  for (const role of agreeing) {
    const r = results[role];
    if (r === null) {
      missing = true;
    } else if (r.status !== 'counted' || r.contests === null) {
      conflict = true;
    } else if (numbers === null) {
      numbers = r.contests;
    } else if (!contestCountsEqual(numbers, r.contests)) {
      conflict = true;
    }
  }
  const status: CountyResolution['status'] = missing
    ? 'waiting'
    : conflict
      ? 'conflict'
      : 'counted';
  let reference: ContestCounts | null = null;
  if (status === 'counted') {
    reference = numbers;
  } else {
    const federal = results.federal;
    if (
      agreeing.includes('federal') &&
      federal?.status === 'counted' &&
      federal.contests !== null
    ) {
      reference = federal.contests;
    } else {
      for (const role of agreeing) {
        const r = results[role];
        if (r?.status === 'counted' && r.contests !== null) {
          reference = r.contests;
          break;
        }
      }
    }
  }
  const perRole = {} as CountyResolution['perRole'];
  for (const role of TIER_ROLES) {
    const r = results[role];
    if (r === null) perRole[role] = 'missing';
    else if (r.status === 'disputed') perRole[role] = 'disputed';
    else if (r.status === 'withheld') perRole[role] = 'withheld';
    else if (r.contests === null) perRole[role] = 'differs';
    else if (reference === null || contestCountsEqual(reference, r.contests))
      perRole[role] = 'same';
    else perRole[role] = 'differs';
  }
  return {
    countyId: county.countyId,
    status,
    contests: status === 'counted' ? reference : null,
    agreeing,
    perRole,
    reason: null,
  };
}

export interface SimulatedComparison {
  counted: number; // ballots counted in the headline contest over the given counties
  simulated: number; // simulated voters' recorded choices over the same counties
  untallied: number; // simulated ballots whose choice the simulator did not record
  people: number; // counted − simulated − untallied (may be negative: say so, never hide it)
}

/**
 * Aggregates only: the simulator never publishes, and this never computes, a per-team split of the
 * simulated choices, since counted minus simulated per team is how the people on the site voted
 * (review F2). Only counties present in `counted` are summed on both sides.
 */
export function compareWithSimulated(input: {
  headline: { contestId: string };
  counted: readonly { countyId: string; contests: ContestCounts }[];
  simulated: readonly {
    countyId: string;
    simulated: number;
    untallied: number;
  }[];
}): SimulatedComparison {
  const { headline } = input;
  const countedIds = new Set<string>();
  let counted = 0;
  for (const c of input.counted) {
    countedIds.add(c.countyId);
    const contest = c.contests.find((x) => x.contestId === headline.contestId);
    if (contest === undefined) continue;
    for (const o of contest.options) counted += o.count;
  }
  let simulated = 0;
  let untallied = 0;
  for (const s of input.simulated) {
    if (!countedIds.has(s.countyId)) continue;
    untallied += Number.isFinite(s.untallied) ? s.untallied : 0;
    simulated += Number.isFinite(s.simulated) ? s.simulated : 0;
  }
  return { counted, simulated, untallied, people: counted - simulated - untallied };
}
