// Phase 5b (spec 4): the count's wire shapes and the pure rules every reader applies. Every schema
// accepts a valid value and refuses each broken rule; decideCountyOutcome (the two-of-three rule),
// totalsFitStyle, resolveCountyResult and compareWithSimulated are pinned case by case.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { z } from 'zod';
import {
  agreeingRoles,
  agreeingTiers,
  BasisCheckSchema,
  CertifyRequestSchema,
  compareWithSimulated,
  contestCountsEqual,
  ContestCountsSchema,
  COUNT_BASIS_FORMAT,
  COUNT_VIEW_FORMAT,
  CountBasisCountySchema,
  CountBasisSchema,
  CountRefusalSchema,
  CountTotalsSchema,
  CountViewSchema,
  DECRYPTION_SHARES_ENTRY_FORMAT,
  DecryptionSharesBodySchema,
  decideCountyOutcome,
  digestsEqual,
  MAX_COUNT_REFUSALS,
  MAX_TRUSTEE_SHARES,
  RECONCILE_SUMMARY_FORMAT,
  ReconcileSummaryQuerySchema,
  ReconcileSummarySchema,
  resolveCountyResult,
  RESULT_FORMAT,
  ResultBodySchema,
  ResultEntryWireSchema,
  RESULTS_FORMAT,
  ResultsQuerySchema,
  SignedCountBasisSchema,
  StartCountRequestSchema,
  TIER_ROLES,
  TierBasisViewSchema,
  TierObservationSchema,
  TierResultsSchema,
  TierRoleSchema,
  TierShareStatusSchema,
  TierTotalsSchema,
  TOTALS_FORMAT,
  TotalsQuerySchema,
  totalsFitStyle,
  TRUSTEE_SHARES_FORMAT,
  TrusteeSharesFileSchema,
  type ContestCounts,
  type CountBasis,
  type CountBasisCounty,
  type CountTotals,
  type ElectionManifest,
  type ResultBody,
  type SnapshotDigest,
  type TierObservation,
} from '../src/index.js';

const K = 'A'.repeat(43); // canonical 32 bytes
const K2 = `${'B'.repeat(42)}E`;
const K3 = `${'C'.repeat(42)}E`;
const SIG = 'A'.repeat(86);
const T0 = '2026-12-01T00:00:00.000Z';
const T1 = '2026-12-02T00:00:00.000Z';
const E = 'demo-2026';

const ok = (schema: z.ZodType, value: unknown): void => {
  const r = schema.safeParse(value);
  assert.ok(r.success, r.success ? '' : JSON.stringify(r.error.issues));
};
const bad = (schema: z.ZodType, value: unknown): void => {
  assert.equal(schema.safeParse(value).success, false, JSON.stringify(value));
};

const digest = (over: Partial<SnapshotDigest> = {}): SnapshotDigest => ({
  ballotCount: 4,
  submissionCount: 5,
  activeSetHash: K,
  submissionSetHash: K,
  totalsHash: K,
  ...over,
});
const D = digest();
const D2 = digest({ ballotCount: 9 });
const D3 = digest({ totalsHash: K2 });

type Seen = SnapshotDigest | 'unreachable' | 'not_closed';
const obs = (role: (typeof TIER_ROLES)[number], tier: string, seen: Seen): TierObservation =>
  seen === 'unreachable'
    ? { role, tier, status: 'unreachable', digest: null, asOf: null, detail: 'http_503' }
    : seen === 'not_closed'
      ? { role, tier, status: 'not_closed', digest: null, asOf: null, detail: 'state:OPEN' }
      : { role, tier, status: 'ok', digest: seen, asOf: T0, detail: null };
const observations = (a: Seen, b: Seen, c: Seen): CountBasisCounty['observations'] => [
  obs('county', 'pine', a),
  obs('state', 'aurora', b),
  obs('federal', 'federal', c),
];

const totals = (countyId = 'pine', ballotCount = 4): CountTotals => ({
  electionId: E,
  countyId,
  contests: [
    {
      contestId: 'president',
      options: [
        { optionId: 'rivers', alpha: K, beta: K2, ballotCount },
        { optionId: 'summit', alpha: K2, beta: K3, ballotCount },
      ],
    },
    {
      contestId: 'sheriff-pine',
      options: [
        { optionId: 'bark', alpha: K, beta: K, ballotCount },
        { optionId: 'spruce', alpha: K3, beta: K, ballotCount },
      ],
    },
  ],
});

const agreedCounty: CountBasisCounty = {
  countyId: 'pine',
  observations: observations(D, D, D),
  outcome: 'agreed',
  oddTier: null,
  reason: null,
  agreed: D,
  totals: totals(),
};
const twoOfThree: CountBasisCounty = {
  ...agreedCounty,
  observations: observations(D2, D, D),
  outcome: 'two_of_three',
  oddTier: 'pine',
};
const withheld: CountBasisCounty = {
  ...agreedCounty,
  observations: observations(D, D2, D3),
  outcome: 'withheld',
  reason: 'no_majority',
  agreed: null,
  totals: null,
};
const basis: CountBasis = {
  format: COUNT_BASIS_FORMAT,
  electionId: E,
  manifestHash: K,
  tallyingRecordHash: K2,
  at: T1,
  counties: [agreedCounty],
};

const share = (over: Record<string, unknown> = {}) => ({
  trusteeId: 'aurora',
  countyId: 'pine',
  contestId: 'president',
  optionId: 'rivers',
  share: K,
  proof: { a: K, b: K, z: K },
  ...over,
});

const counts = (rivers: number, summit: number): ContestCounts => [
  {
    contestId: 'president',
    options: [
      { optionId: 'rivers', count: rivers },
      { optionId: 'summit', count: summit },
    ],
  },
];
const result = (over: Partial<ResultBody> = {}): ResultBody => ({
  format: RESULT_FORMAT,
  electionId: E,
  countyId: 'pine',
  tier: 'pine',
  basisHash: K,
  status: 'counted',
  totalsHash: K,
  ballotCount: 4,
  contests: counts(3, 1),
  reason: null,
  ...over,
});
const resultEntry = (body: ResultBody, seq = 3) => ({
  seq,
  prevHash: K,
  entryType: 'result',
  body,
  entryHash: K2,
  sig: SIG,
  createdAt: T1,
});

describe('constants', () => {
  test('formats and bounds', () => {
    assert.equal(COUNT_BASIS_FORMAT, 'vs-count-basis/v1');
    assert.equal(COUNT_VIEW_FORMAT, 'vs-count/v1');
    assert.equal(TRUSTEE_SHARES_FORMAT, 'vs-trustee-shares/v1');
    assert.equal(DECRYPTION_SHARES_ENTRY_FORMAT, 'vs-decryption-shares/v1');
    assert.equal(RESULT_FORMAT, 'vs-result/v1');
    assert.equal(RESULTS_FORMAT, 'vs-results/v1');
    assert.equal(TOTALS_FORMAT, 'vs-totals/v1');
    assert.equal(RECONCILE_SUMMARY_FORMAT, 'vs-reconcile-summary/v1');
    assert.equal(MAX_TRUSTEE_SHARES, 512);
    assert.equal(MAX_COUNT_REFUSALS, 50);
    // The roles are the voting roles (TierRoleSchema of voting.ts).
    assert.deepEqual([...TIER_ROLES], TierRoleSchema.options);
  });
});

describe('count basis schemas', () => {
  test('observations: digest and asOf exactly when ok, detail exactly otherwise', () => {
    ok(TierObservationSchema, obs('county', 'pine', D));
    ok(TierObservationSchema, obs('county', 'pine', 'unreachable'));
    ok(TierObservationSchema, obs('county', 'pine', 'not_closed'));
    const good = obs('county', 'pine', D);
    bad(TierObservationSchema, { ...good, detail: 'timeout' });
    bad(TierObservationSchema, { ...good, asOf: null });
    bad(TierObservationSchema, { ...good, digest: null });
    const down = obs('county', 'pine', 'unreachable');
    bad(TierObservationSchema, { ...down, detail: null });
    bad(TierObservationSchema, { ...down, digest: D });
    bad(TierObservationSchema, { ...down, asOf: T0 });
    bad(TierObservationSchema, { ...down, detail: 'has spaces' });
    bad(TierObservationSchema, { ...down, detail: 'x'.repeat(61) });
    bad(TierObservationSchema, { ...good, role: 'registrar' });
  });

  test('totals: bounded and strict', () => {
    ok(CountTotalsSchema, totals());
    ok(CountTotalsSchema, { electionId: E, countyId: 'pine', contests: [] });
    bad(CountTotalsSchema, { ...totals(), extra: 1 });
    const t = totals();
    t.contests[0]!.options = [];
    bad(CountTotalsSchema, t);
  });

  test('county outcome rules', () => {
    ok(CountBasisCountySchema, agreedCounty);
    ok(CountBasisCountySchema, twoOfThree);
    ok(CountBasisCountySchema, withheld);
    // roles in order county, state, federal; the county observation is of countyId
    bad(CountBasisCountySchema, {
      ...agreedCounty,
      observations: [
        agreedCounty.observations[1],
        agreedCounty.observations[0],
        agreedCounty.observations[2],
      ],
    });
    bad(CountBasisCountySchema, { ...agreedCounty, countyId: 'cedar', totals: totals('cedar') });
    bad(CountBasisCountySchema, {
      ...agreedCounty,
      observations: agreedCounty.observations.slice(0, 2),
    });
    // agreed: no odd tier or reason; agreed digest and totals set
    bad(CountBasisCountySchema, { ...agreedCounty, oddTier: 'pine' });
    bad(CountBasisCountySchema, { ...agreedCounty, reason: 'no_majority' });
    bad(CountBasisCountySchema, { ...agreedCounty, agreed: null });
    bad(CountBasisCountySchema, { ...agreedCounty, totals: null });
    // two of three: the odd tier is one of the observed tiers
    bad(CountBasisCountySchema, { ...twoOfThree, oddTier: null });
    bad(CountBasisCountySchema, { ...twoOfThree, oddTier: 'harbor' });
    bad(CountBasisCountySchema, { ...twoOfThree, reason: 'no_majority' });
    bad(CountBasisCountySchema, { ...twoOfThree, totals: null });
    // withheld: a reason, nothing agreed
    bad(CountBasisCountySchema, { ...withheld, reason: null });
    bad(CountBasisCountySchema, { ...withheld, oddTier: 'pine' });
    bad(CountBasisCountySchema, { ...withheld, agreed: D });
    bad(CountBasisCountySchema, { ...withheld, totals: totals() });
    bad(CountBasisCountySchema, { ...withheld, reason: 'totals_differ' });
    // totals of another county
    bad(CountBasisCountySchema, { ...agreedCounty, totals: totals('cedar') });
  });

  test('basis: unique counties, totals of this election, signed form', () => {
    ok(CountBasisSchema, basis);
    ok(CountBasisSchema, {
      ...basis,
      counties: [
        agreedCounty,
        {
          ...withheld,
          countyId: 'cedar',
          observations: [
            obs('county', 'cedar', D),
            obs('state', 'aurora', D2),
            obs('federal', 'federal', D3),
          ],
        },
      ],
    });
    bad(CountBasisSchema, { ...basis, counties: [agreedCounty, agreedCounty] }); // duplicate county
    bad(CountBasisSchema, {
      ...basis,
      counties: [{ ...agreedCounty, totals: { ...totals(), electionId: 'other' } }],
    });
    bad(CountBasisSchema, { ...basis, counties: [] });
    bad(CountBasisSchema, { ...basis, format: 'vs-count-basis/v2' });
    bad(CountBasisSchema, { ...basis, at: 'yesterday' });
    ok(SignedCountBasisSchema, { basis, signature: SIG });
    bad(SignedCountBasisSchema, { basis, signature: K });
    bad(SignedCountBasisSchema, basis);
  });
});

describe('share schemas', () => {
  const file = {
    format: TRUSTEE_SHARES_FORMAT,
    electionId: E,
    trusteeId: 'aurora',
    basisHash: K,
    shares: [share(), share({ optionId: 'summit' })],
    createdAt: T1,
  };
  const body = {
    format: DECRYPTION_SHARES_ENTRY_FORMAT,
    electionId: E,
    trusteeId: 'aurora',
    basisHash: K,
    shares: [share(), share({ optionId: 'summit' })],
  };

  test('the trustee file: shares of its own trustee, each target once', () => {
    ok(TrusteeSharesFileSchema, file);
    bad(TrusteeSharesFileSchema, { ...file, shares: [share(), share({ trusteeId: 'pine' })] });
    bad(TrusteeSharesFileSchema, { ...file, shares: [share(), share()] });
    bad(TrusteeSharesFileSchema, { ...file, shares: [] });
    bad(TrusteeSharesFileSchema, {
      ...file,
      shares: Array.from({ length: MAX_TRUSTEE_SHARES + 1 }, (_, i) =>
        share({ optionId: `o${i}` }),
      ),
    });
    bad(TrusteeSharesFileSchema, { ...file, format: 'vs-trustee-shares/v2' });
    bad(TrusteeSharesFileSchema, { ...file, secret: K });
  });

  test('the decryption_share board body: the same two rules', () => {
    ok(DecryptionSharesBodySchema, body);
    bad(DecryptionSharesBodySchema, { ...body, shares: [share({ trusteeId: 'pine' })] });
    bad(DecryptionSharesBodySchema, { ...body, shares: [share(), share()] });
    bad(DecryptionSharesBodySchema, { ...body, createdAt: T1 });
  });
});

describe('result schemas', () => {
  test('counted, disputed and withheld results', () => {
    ok(ContestCountsSchema, counts(1, 2));
    bad(ContestCountsSchema, []);
    bad(ContestCountsSchema, [{ contestId: 'president', options: [] }]);
    ok(ResultBodySchema, result());
    ok(
      ResultBodySchema,
      result({ status: 'disputed', contests: null, reason: 'totals_differ', ballotCount: 9 }),
    );
    for (const reason of [
      'no_majority',
      'too_few_observations',
      'totals_unavailable',
      'totals_malformed',
    ] as const) {
      ok(ResultBodySchema, result({ status: 'withheld', contests: null, reason }));
    }
  });

  test('counted ⇔ contests; reasons fit the status', () => {
    bad(ResultBodySchema, result({ contests: null }));
    bad(ResultBodySchema, result({ reason: 'totals_differ' }));
    bad(ResultBodySchema, result({ status: 'disputed', reason: 'totals_differ' })); // numbers
    bad(ResultBodySchema, result({ status: 'disputed', contests: null, reason: null }));
    bad(ResultBodySchema, result({ status: 'disputed', contests: null, reason: 'no_majority' }));
    bad(ResultBodySchema, result({ status: 'withheld', contests: null, reason: null }));
    bad(ResultBodySchema, result({ status: 'withheld', contests: null, reason: 'totals_differ' }));
    bad(ResultBodySchema, result({ status: 'withheld', reason: 'no_majority' })); // numbers
    bad(ResultBodySchema, { ...result(), format: 'vs-result/v2' });
    bad(ResultBodySchema, { ...result(), alias: 'AAECAwQFBgcICQoLDA0ODw' });
  });

  test('result entries and a tier results answer', () => {
    ok(ResultEntryWireSchema, resultEntry(result()));
    bad(ResultEntryWireSchema, { ...resultEntry(result()), entryType: 'alert' });
    const view = {
      format: RESULTS_FORMAT,
      tier: 'pine',
      kind: 'county',
      electionId: E,
      state: 'TALLYING',
      basis: { status: 'accepted', basisHash: K, reason: null, detail: null, checks: [] },
      shares: [{ trusteeId: 'aurora', status: 'stored', reason: null, boardSeq: 4 }],
      results: [resultEntry(result())],
    };
    ok(TierResultsSchema, view);
    ok(TierResultsSchema, {
      ...view,
      state: null,
      basis: { status: 'none', basisHash: null, reason: null, detail: null, checks: [] },
      shares: [],
      results: [],
    });
    bad(TierResultsSchema, { ...view, results: [resultEntry(result({ tier: 'aurora' }))] });
    bad(TierResultsSchema, { ...view, results: [resultEntry(result({ electionId: 'other' }))] });
    bad(TierResultsSchema, {
      ...view,
      results: [resultEntry(result()), resultEntry(result(), 4)],
    }); // a county twice
    ok(ResultsQuerySchema, { election: E });
    bad(ResultsQuerySchema, { election: E, county: 'pine' });
  });

  test('basis view and share status rules', () => {
    const check = {
      countyId: 'pine',
      self: 'same',
      federal: 'same',
      peer: 'differs',
      ownTotals: 'agreed',
    };
    ok(BasisCheckSchema, check);
    bad(BasisCheckSchema, { ...check, self: 'differs' });
    const none = { status: 'none', basisHash: null, reason: null, detail: null, checks: [] };
    ok(TierBasisViewSchema, none);
    bad(TierBasisViewSchema, { ...none, basisHash: K });
    bad(TierBasisViewSchema, { ...none, reason: 'x' });
    const accepted = { ...none, status: 'accepted', basisHash: K, checks: [check] };
    ok(TierBasisViewSchema, accepted);
    bad(TierBasisViewSchema, { ...accepted, basisHash: null });
    bad(TierBasisViewSchema, { ...accepted, reason: 'self_mismatch' });
    const refused = {
      ...accepted,
      status: 'refused',
      reason: 'self_mismatch',
      detail: 'pine differs',
    };
    ok(TierBasisViewSchema, refused);
    bad(TierBasisViewSchema, { ...refused, reason: null });
    bad(TierBasisViewSchema, { ...refused, basisHash: null });
    bad(TierBasisViewSchema, { ...refused, reason: 'Has Spaces' });
    ok(TierShareStatusSchema, {
      trusteeId: 'aurora',
      status: 'waiting',
      reason: null,
      boardSeq: null,
    });
    bad(TierShareStatusSchema, {
      trusteeId: 'aurora',
      status: 'lost',
      reason: null,
      boardSeq: null,
    });
  });
});

describe('totals, reconcile summary and count view', () => {
  test('GET /totals answer', () => {
    const t = {
      format: TOTALS_FORMAT,
      tier: 'aurora',
      electionId: E,
      countyId: 'pine',
      state: 'CLOSED',
      totals: totals(),
      totalsHash: K,
      asOf: T1,
    };
    ok(TierTotalsSchema, t);
    bad(TierTotalsSchema, { ...t, countyId: 'cedar' }); // totals of another county
    bad(TierTotalsSchema, { ...t, electionId: 'other' });
    ok(TotalsQuerySchema, { election: E, county: 'pine' });
    bad(TotalsQuerySchema, { election: E });
  });

  test('GET /reconcile/summary answer', () => {
    const snap = (countyId: string, tier = 'aurora') => ({
      snapshot: { tier, electionId: E, countyId, ...D, asOf: T1 },
      rosterAliases: 7,
    });
    const s = {
      format: RECONCILE_SUMMARY_FORMAT,
      tier: 'aurora',
      kind: 'state',
      electionId: E,
      asOf: T1,
      counties: [snap('pine'), snap('cedar')],
    };
    ok(ReconcileSummarySchema, s);
    bad(ReconcileSummarySchema, { ...s, counties: [snap('pine'), snap('cedar', 'pine')] }); // tier
    bad(ReconcileSummarySchema, { ...s, counties: [snap('pine'), snap('pine')] });
    bad(ReconcileSummarySchema, {
      ...s,
      counties: [{ ...snap('pine'), snapshot: { ...snap('pine').snapshot, electionId: 'x' } }],
    });
    bad(ReconcileSummarySchema, { ...s, counties: [] });
    bad(ReconcileSummarySchema, { ...s, counties: [{ ...snap('pine'), rosterAliases: -1 }] });
    ok(ReconcileSummaryQuerySchema, { election: E });
    ok(StartCountRequestSchema, { confirm: true });
    bad(StartCountRequestSchema, { confirm: false });
    ok(CertifyRequestSchema, { confirm: true });
    bad(CertifyRequestSchema, {});
  });

  test('GET /elections/:id/count answer: basis fields all or none; shares only with a basis', () => {
    const refusal = {
      trusteeId: 'aurora',
      countyId: 'pine',
      contestId: 'president',
      optionId: 'rivers',
      reason: 'invalid_share',
      at: T1,
    };
    ok(CountRefusalSchema, refusal);
    bad(CountRefusalSchema, { ...refusal, reason: 'shares_incomplete' });
    const trustee = { trusteeId: 'aurora', shares: [share()], uploadedAt: T1, boardSeq: 9 };
    const view = {
      format: COUNT_VIEW_FORMAT,
      electionId: E,
      state: 'TALLYING',
      basis: { basis, signature: SIG },
      basisHash: K,
      basisBoardSeq: 8,
      trustees: [trustee, { trusteeId: 'pine', shares: null, uploadedAt: null, boardSeq: null }],
      refusals: [refusal],
    };
    ok(CountViewSchema, view);
    const before = {
      ...view,
      state: 'CLOSED',
      basis: null,
      basisHash: null,
      basisBoardSeq: null,
      trustees: [{ trusteeId: 'aurora', shares: null, uploadedAt: null, boardSeq: null }],
      refusals: [],
    };
    ok(CountViewSchema, before);
    bad(CountViewSchema, { ...view, basisHash: null });
    bad(CountViewSchema, { ...view, basisBoardSeq: null });
    bad(CountViewSchema, { ...before, basisHash: K });
    bad(CountViewSchema, { ...before, trustees: [trustee] }); // shares before a basis
    bad(CountViewSchema, { ...view, trustees: [] });
    bad(CountViewSchema, {
      ...view,
      refusals: Array.from({ length: MAX_COUNT_REFUSALS + 1 }, () => refusal),
    });
  });
});

describe('decideCountyOutcome (the two-of-three rule)', () => {
  const decide = (a: Seen, b: Seen, c: Seen) => decideCountyOutcome(observations(a, b, c));

  test('three equal: agreed', () => {
    assert.deepEqual(decide(D, D, D), {
      outcome: 'agreed',
      oddTier: null,
      reason: null,
      agreed: D,
    });
  });

  test('three with one pair equal: the third is odd (each position)', () => {
    assert.deepEqual(decide(D2, D, D), {
      outcome: 'two_of_three',
      oddTier: 'pine',
      reason: null,
      agreed: D,
    });
    assert.deepEqual(decide(D, D2, D), {
      outcome: 'two_of_three',
      oddTier: 'aurora',
      reason: null,
      agreed: D,
    });
    assert.deepEqual(decide(D, D, D2), {
      outcome: 'two_of_three',
      oddTier: 'federal',
      reason: null,
      agreed: D,
    });
  });

  test('three all different: withheld, no majority', () => {
    assert.deepEqual(decide(D, D2, D3), {
      outcome: 'withheld',
      oddTier: null,
      reason: 'no_majority',
      agreed: null,
    });
  });

  test('two observed and equal: the missing tier is odd (each position, unreachable or not closed)', () => {
    const positions: [Seen, Seen, Seen, string][] = [
      ['unreachable', D, D, 'pine'],
      [D, 'unreachable', D, 'aurora'],
      [D, D, 'unreachable', 'federal'],
      ['not_closed', D, D, 'pine'],
      [D, 'not_closed', D, 'aurora'],
      [D, D, 'not_closed', 'federal'],
    ];
    for (const [a, b, c, odd] of positions) {
      assert.deepEqual(decide(a, b, c), {
        outcome: 'two_of_three',
        oddTier: odd,
        reason: null,
        agreed: D,
      });
    }
  });

  test('two observed and different: withheld, no majority', () => {
    assert.equal(decide(D, D2, 'unreachable').reason, 'no_majority');
    assert.equal(decide('not_closed', D, D2).outcome, 'withheld');
  });

  test('one or none observed: withheld, too few observations', () => {
    assert.deepEqual(decide(D, 'unreachable', 'not_closed'), {
      outcome: 'withheld',
      oddTier: null,
      reason: 'too_few_observations',
      agreed: null,
    });
    assert.equal(decide('unreachable', 'unreachable', 'not_closed').reason, 'too_few_observations');
  });

  test('a digest differing in any one of the five fields is a different digest', () => {
    const changes: Partial<SnapshotDigest>[] = [
      { ballotCount: 5 },
      { submissionCount: 6 },
      { activeSetHash: K2 },
      { submissionSetHash: K2 },
      { totalsHash: K2 },
    ];
    for (const change of changes) {
      const other = digest(change);
      assert.equal(digestsEqual(D, other), false, JSON.stringify(change));
      assert.equal(decide(other, D, D).oddTier, 'pine', JSON.stringify(change));
    }
    assert.equal(digestsEqual(D, digest()), true);
  });

  test('agreeing roles and tiers', () => {
    assert.deepEqual(agreeingRoles(agreedCounty), ['county', 'state', 'federal']);
    assert.deepEqual(agreeingRoles(twoOfThree), ['state', 'federal']);
    assert.deepEqual(agreeingRoles(withheld), []);
    const cedar: CountBasisCounty = {
      ...twoOfThree,
      countyId: 'cedar',
      observations: [
        obs('county', 'cedar', D),
        obs('state', 'aurora', D2),
        obs('federal', 'federal', D),
      ],
      oddTier: 'aurora',
      totals: totals('cedar'),
    };
    const harbor: CountBasisCounty = {
      ...withheld,
      countyId: 'harbor',
      observations: [
        obs('county', 'harbor', D),
        obs('state', 'borealis', D),
        obs('federal', 'federal', D2),
      ],
    };
    assert.deepEqual(
      [...agreeingTiers({ ...basis, counties: [twoOfThree, cedar, harbor] })].sort(),
      ['aurora', 'cedar', 'federal'],
    );
  });
});

describe('totalsFitStyle', () => {
  const manifest = {
    version: 1,
    electionId: E,
    contests: [
      { contestId: 'sheriff-pine', options: [{ optionId: 'spruce' }, { optionId: 'bark' }] },
      { contestId: 'president', options: [{ optionId: 'summit' }, { optionId: 'rivers' }] },
    ],
    ballotStyles: [
      { styleId: 'pine', countyId: 'pine', contestIds: ['sheriff-pine', 'president'] },
    ],
  } as unknown as ElectionManifest;

  test('fits: sorted contests and options, every ballotCount equal', () => {
    assert.equal(totalsFitStyle(totals(), manifest, 'pine', 4), true);
  });

  test('empty with 0 ballots fits; empty with ballots does not; rows with 0 ballots do not', () => {
    const empty = { electionId: E, countyId: 'pine', contests: [] };
    assert.equal(totalsFitStyle(empty, manifest, 'pine', 0), true);
    assert.equal(totalsFitStyle(empty, manifest, 'pine', 1), false);
    assert.equal(totalsFitStyle(totals('pine', 0), manifest, 'pine', 0), false);
  });

  test('wrong order, missing or extra option, wrong ballotCount, other county', () => {
    const reversed = totals();
    reversed.contests.reverse();
    assert.equal(totalsFitStyle(reversed, manifest, 'pine', 4), false);
    const optionOrder = totals();
    optionOrder.contests[0]!.options.reverse();
    assert.equal(totalsFitStyle(optionOrder, manifest, 'pine', 4), false);
    const missing = totals();
    missing.contests[0]!.options.pop();
    assert.equal(totalsFitStyle(missing, manifest, 'pine', 4), false);
    const extra = totals();
    extra.contests[0]!.options.push({ optionId: 'vale', alpha: K, beta: K, ballotCount: 4 });
    assert.equal(totalsFitStyle(extra, manifest, 'pine', 4), false);
    const count = totals();
    count.contests[1]!.options[1]!.ballotCount = 3;
    assert.equal(totalsFitStyle(count, manifest, 'pine', 4), false);
    assert.equal(totalsFitStyle(totals(), manifest, 'pine', 5), false);
    assert.equal(totalsFitStyle(totals('cedar'), manifest, 'pine', 4), false);
    assert.equal(totalsFitStyle(totals('cedar'), manifest, 'cedar', 4), false); // no style
    assert.equal(totalsFitStyle({ ...totals(), electionId: 'other' }, manifest, 'pine', 4), false);
    const missingContest = totals();
    missingContest.contests.pop();
    assert.equal(totalsFitStyle(missingContest, manifest, 'pine', 4), false);
  });

  test('contestCountsEqual', () => {
    assert.equal(contestCountsEqual(counts(1, 2), counts(1, 2)), true);
    assert.equal(contestCountsEqual(counts(1, 2), counts(2, 1)), false);
    const reordered: ContestCounts = [
      {
        contestId: 'president',
        options: [counts(1, 2)[0]!.options[1]!, counts(1, 2)[0]!.options[0]!],
      },
    ];
    assert.equal(contestCountsEqual(counts(1, 2), reordered), false);
    assert.equal(contestCountsEqual(counts(1, 2), [...counts(1, 2), ...counts(1, 2)]), false);
  });
});

describe('resolveCountyResult', () => {
  const byRole = (
    county: ResultBody | null,
    state: ResultBody | null,
    federal: ResultBody | null,
  ) => ({
    county,
    state,
    federal,
  });
  const counted = (tier: string, c = counts(3, 1)) => result({ tier, contests: c });
  const disputed = (tier: string) =>
    result({ tier, status: 'disputed', contests: null, reason: 'totals_differ', ballotCount: 9 });

  test('counted: every agreeing tier published the same numbers', () => {
    const r = resolveCountyResult({
      county: agreedCounty,
      results: byRole(counted('pine'), counted('aurora'), counted('federal')),
    });
    assert.deepEqual(r, {
      countyId: 'pine',
      status: 'counted',
      contests: counts(3, 1),
      agreeing: ['county', 'state', 'federal'],
      perRole: { county: 'same', state: 'same', federal: 'same' },
      reason: null,
    });
  });

  test('waiting: an agreeing tier has not published', () => {
    const r = resolveCountyResult({
      county: agreedCounty,
      results: byRole(counted('pine'), null, counted('federal')),
    });
    assert.equal(r.status, 'waiting');
    assert.equal(r.contests, null);
    assert.deepEqual(r.perRole, { county: 'same', state: 'missing', federal: 'same' });
  });

  test('conflict by a disputed agreeing tier, or by different numbers', () => {
    const byDispute = resolveCountyResult({
      county: agreedCounty,
      results: byRole(disputed('pine'), counted('aurora'), counted('federal')),
    });
    assert.equal(byDispute.status, 'conflict');
    assert.deepEqual(byDispute.perRole, { county: 'disputed', state: 'same', federal: 'same' });
    const byNumbers = resolveCountyResult({
      county: agreedCounty,
      results: byRole(counted('pine'), counted('aurora', counts(2, 2)), counted('federal')),
    });
    assert.equal(byNumbers.status, 'conflict');
    assert.equal(byNumbers.contests, null);
    // compared with federal's numbers: the state differs
    assert.deepEqual(byNumbers.perRole, { county: 'same', state: 'differs', federal: 'same' });
  });

  test('the odd role: missing, disputed, same or differs, never blocking', () => {
    const resolve = (odd: ResultBody | null) =>
      resolveCountyResult({
        county: twoOfThree, // pine is odd
        results: byRole(odd, counted('aurora'), counted('federal')),
      });
    const missing = resolve(null);
    assert.equal(missing.status, 'counted');
    assert.deepEqual(missing.agreeing, ['state', 'federal']);
    assert.equal(missing.perRole.county, 'missing');
    assert.equal(resolve(disputed('pine')).perRole.county, 'disputed');
    assert.equal(resolve(disputed('pine')).status, 'counted');
    assert.equal(resolve(counted('pine')).perRole.county, 'same');
    const differs = resolve(counted('pine', counts(9, 0)));
    assert.equal(differs.status, 'counted');
    assert.deepEqual(differs.contests, counts(3, 1));
    assert.equal(differs.perRole.county, 'differs');
    const oddWithheld = resolve(
      result({ tier: 'pine', status: 'withheld', contests: null, reason: 'no_majority' }),
    );
    assert.equal(oddWithheld.perRole.county, 'withheld');
  });

  test('withheld: the basis withheld the county', () => {
    const r = resolveCountyResult({
      county: withheld,
      results: byRole(
        result({ tier: 'pine', status: 'withheld', contests: null, reason: 'no_majority' }),
        counted('aurora'),
        null,
      ),
    });
    assert.deepEqual(r, {
      countyId: 'pine',
      status: 'withheld',
      contests: null,
      agreeing: [],
      perRole: { county: 'withheld', state: 'differs', federal: 'missing' },
      reason: 'no_majority',
    });
  });
});

describe('compareWithSimulated', () => {
  const headline = { contestId: 'president' };

  test('people positive: more counted than simulated', () => {
    const c = compareWithSimulated({
      headline,
      counted: [{ countyId: 'pine', contests: counts(4, 3) }],
      simulated: [{ countyId: 'pine', simulated: 5, untallied: 1 }],
    });
    // Aggregates only: no per-team split (it would reveal how people on the site voted; F2).
    assert.deepEqual(c, { counted: 7, simulated: 5, untallied: 1, people: 1 });
  });

  test('people zero and negative (never hidden)', () => {
    const zero = compareWithSimulated({
      headline,
      counted: [{ countyId: 'pine', contests: counts(3, 2) }],
      simulated: [{ countyId: 'pine', simulated: 5, untallied: 0 }],
    });
    assert.equal(zero.people, 0);
    const negative = compareWithSimulated({
      headline,
      counted: [{ countyId: 'pine', contests: counts(1, 1) }],
      simulated: [{ countyId: 'pine', simulated: 5, untallied: 1 }],
    });
    assert.equal(negative.people, -4);
  });

  test('only counted counties are summed; counties without a votes file add nothing', () => {
    const c = compareWithSimulated({
      headline,
      counted: [
        { countyId: 'pine', contests: counts(2, 0) },
        { countyId: 'cedar', contests: counts(1, 1) }, // no votes file: all people
      ],
      simulated: [
        { countyId: 'pine', simulated: 2, untallied: 0 },
        { countyId: 'harbor', simulated: 50, untallied: 5 }, // not counted (withheld)
      ],
    });
    assert.deepEqual([c.counted, c.simulated, c.untallied, c.people], [4, 2, 0, 2]);
    const none = compareWithSimulated({ headline, counted: [], simulated: [] });
    assert.deepEqual([none.counted, none.simulated, none.untallied, none.people], [0, 0, 0, 0]);
  });
});
