// web/src/lib/count.ts (Phase 5b spec 9.2, 10.4): the count checked in this browser. Federal's
// signed count basis is believed only after checkCountBasis (pinned key, record 5, manifest, the
// two-of-three rule, the totals hashes); every trustee's shares only when every proof verifies;
// every tier's results only when each entry's signature verifies under that tier's pinned key.
// The admin's shares file is checked here before it is sent, and a secret key share is never
// accepted. Fixtures are built with the real crypto (count-fixtures.ts).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { encodePoint, decodePoint, BASE_POINT } from '@vs/crypto/ballot';
import { countBasisHash } from '@vs/crypto/election';
import {
  basisCountyText,
  countSteps,
  manifestLabels,
  parseSharesFile,
  refusalText,
  tierResultsCell,
  tierScope,
  verifiedRecord,
  verifyCount,
  verifyTierResults,
  type TierResultsCheck,
} from '../src/lib/count.js';
import { countWorld, ELECTION } from './count-fixtures.js';

const w = countWorld();
const { cfg } = w;
const v5 = w.verification(5);
const v6 = w.verification(6);
const all = w.trusteeIds.map((_, i) => i);

describe('verifyCount', () => {
  it('verifies record 5, the basis and every trustee whose shares are uploaded', () => {
    const c = verifyCount(cfg, v5, w.view([0, 1]));
    assert.equal(c.record5.verified, true);
    assert.ok(c.basis !== null && c.basis.ok);
    if (c.basis?.ok) assert.equal(c.basis.basisHash, w.basisHash);
    assert.deepEqual(
      c.trustees.map((t) => t.status),
      w.trusteeIds.map((_, i) => (i < 2 ? 'verified' : 'waiting')),
    );
    assert.equal(c.trustees[0]?.name, cfg.trustees[0]?.name);
  });

  it('no basis yet, or the record or manifest not verified: nothing is believed', () => {
    assert.equal(verifyCount(cfg, v5, null).basis, null);
    assert.equal(
      verifyCount(cfg, v5, w.view([], { basis: null, basisHash: null, basisBoardSeq: null })).basis,
      null,
    );
    const four = verifyCount(cfg, w.verification(4), w.view(all));
    assert.equal(four.record5.verified, false);
    assert.equal(four.basis?.ok, false);
    if (four.basis !== null && !four.basis.ok)
      assert.equal(four.basis.reason, 'record_not_verified');
    assert.ok(four.trustees.every((t) => t.status === 'waiting'));
  });

  it('shows each basis refusal (forged signature, another record, wrong totals, wrong hash)', () => {
    const reasons: [ReturnType<typeof w.variant>, string][] = [
      [w.variant(() => {}, w.rogue), 'bad_signature'],
      [w.variant((b) => (b.tallyingRecordHash = w.basisHash)), 'record_mismatch'],
      [w.variant((b) => b.counties.reverse()), 'counties_mismatch'],
      [
        w.variant((b) => {
          const c = b.counties[1];
          if (c !== undefined) c.oddTier = 'aurora';
        }),
        'outcome_mismatch',
      ],
      [
        w.variant((b) => {
          const t = b.counties[0]?.totals?.contests[0]?.options[0];
          const u = b.counties[0]?.totals?.contests[0]?.options[1];
          if (t !== undefined && u !== undefined) [t.alpha, u.alpha] = [u.alpha, t.alpha];
        }),
        'totals_mismatch',
      ],
    ];
    for (const [signed, reason] of reasons) {
      const c = verifyCount(cfg, v5, w.view([], { basis: signed }));
      assert.equal(c.basis?.ok, false, reason);
      if (c.basis !== null && !c.basis.ok) assert.equal(c.basis.reason, reason);
      assert.ok(c.trustees.every((t) => t.status === 'waiting'));
    }
    const lied = verifyCount(cfg, v5, w.view([], { basisHash: 'A'.repeat(43) }));
    assert.equal(lied.basis !== null && !lied.basis.ok ? lied.basis.reason : 'ok', 'hash_mismatch');
  });

  it('marks a trustee whose share proof fails as invalid, and caches each check', () => {
    const view = w.view(all);
    const first = view.trustees[2];
    assert.ok(first?.shares);
    const bad = first.shares.map((s, i) =>
      i === 3 ? { ...s, share: encodePoint(decodePoint(s.share).add(BASE_POINT)) } : s,
    );
    const lying = {
      ...view,
      trustees: view.trustees.map((t, i) => (i === 2 ? { ...t, shares: bad } : t)),
    };
    const cache = new Map<string, boolean>();
    const c = verifyCount(cfg, v5, lying, cache);
    assert.equal(c.trustees[2]?.status, 'invalid');
    assert.match(c.trustees[2]?.detail ?? '', /^invalid_share: /);
    assert.equal(c.trustees.filter((t) => t.status === 'verified').length, all.length - 1);
    assert.equal(cache.size, all.length);
    // A second pass reads the cache (same answers).
    const again = verifyCount(cfg, v5, lying, cache);
    assert.deepEqual(
      again.trustees.map((t) => t.status),
      c.trustees.map((t) => t.status),
    );
  });

  it('not_needed when no county has ballots in the basis', () => {
    // totals_malformed: federal held the agreed digest itself, so totals_unavailable would be refused.
    const empty = w.variant((b) => {
      for (const c of b.counties) {
        Object.assign(c, {
          outcome: 'withheld',
          oddTier: null,
          reason: 'totals_malformed',
          agreed: null,
          totals: null,
        });
      }
    });
    const c = verifyCount(
      cfg,
      v5,
      w.view([], { basis: empty, basisHash: countBasisHash(empty.basis) }),
    );
    assert.ok(c.basis?.ok, c.basis !== null && !c.basis.ok ? c.basis.detail : '');
    assert.ok(c.trustees.every((t) => t.status === 'not_needed'));
    const steps = countSteps({ v: v5, count: c, tiers: [] });
    assert.equal(
      steps[2]?.label,
      "Trustees' decryption shares: not needed (no county has ballots)",
    );
    assert.equal(steps[2]?.mark, 'done');
  });

  it('lists federal refusals', () => {
    const refusal = {
      trusteeId: w.trusteeIds[1] as string,
      countyId: 'pine',
      contestId: 'president',
      optionId: 'rivers',
      reason: 'invalid_share' as const,
      at: '2026-12-01T12:03:00.000Z',
    };
    const c = verifyCount(cfg, v5, w.view([], { refusals: [refusal] }));
    assert.deepEqual(c.refusals, [refusal]);
  });
});

describe('verifyTierResults', () => {
  const fed = cfg.federal.id;
  const state = cfg.states[0]?.id as string;

  it('complete when every county of the scope is published and verifies', () => {
    for (const tierId of [fed, state, 'pine', 'harbor']) {
      const c = verifyTierResults(cfg, tierId, w.basisHash, w.tierResults(tierId), ELECTION);
      assert.equal(c.status, 'complete', tierId);
      assert.equal(c.published, tierScope(cfg, tierId).length);
      assert.equal(c.expected, tierScope(cfg, tierId).length);
      assert.deepEqual([...c.verified.keys()], tierScope(cfg, tierId));
    }
  });

  it('partial, none, refused, unreachable', () => {
    const partial = verifyTierResults(
      cfg,
      state,
      w.basisHash,
      w.tierResults(state, { bodies: [w.resultBody(state, 'pine')] }),
      ELECTION,
    );
    assert.equal(partial.status, 'partial');
    assert.equal(partial.published, 1);
    assert.equal(partial.expected, 2);
    const none = verifyTierResults(
      cfg,
      'pine',
      w.basisHash,
      w.tierResults('pine', {
        bodies: [],
        over: {
          basis: { status: 'none', basisHash: null, reason: null, detail: null, checks: [] },
          shares: [],
        },
      }),
      ELECTION,
    );
    assert.equal(none.status, 'none');
    const refused = verifyTierResults(
      cfg,
      'cedar',
      w.basisHash,
      w.tierResults('cedar', {
        bodies: [],
        over: {
          basis: {
            status: 'refused',
            basisHash: w.basisHash,
            reason: 'basis_misstates_self',
            detail: 'cedar',
            checks: [],
          },
          shares: [],
        },
      }),
      ELECTION,
    );
    assert.equal(refused.status, 'refused');
    assert.equal(refused.reason, 'basis_misstates_self');
    assert.equal(verifyTierResults(cfg, 'pine', w.basisHash, null, ELECTION).status, 'unreachable');
  });

  it('invalid: a signature by another key, another basis, a county out of scope, another tier', () => {
    const forged = w.tierResults('pine', { bodies: [] });
    forged.results = [w.entry(w.resultBody('pine', 'pine'), 40, 'cedar')];
    const c1 = verifyTierResults(cfg, 'pine', w.basisHash, forged, ELECTION);
    assert.equal(c1.status, 'invalid');
    assert.equal(c1.reason, 'bad_signature');
    assert.equal(c1.verified.size, 0);
    const tampered = w.tierResults('pine');
    const e = tampered.results[0];
    assert.ok(e);
    tampered.results = [{ ...e, body: { ...e.body, ballotCount: e.body.ballotCount + 1 } }];
    assert.equal(
      verifyTierResults(cfg, 'pine', w.basisHash, tampered, ELECTION).reason,
      'bad_signature',
    );
    const other = verifyTierResults(
      cfg,
      'pine',
      w.digests.pine.totalsHash,
      w.tierResults('pine'),
      ELECTION,
    );
    assert.equal(other.status, 'invalid');
    assert.equal(other.reason, 'other_basis');
    const scope = w.tierResults('pine', { bodies: [w.resultBody('pine', 'cedar')] });
    assert.equal(
      verifyTierResults(cfg, 'pine', w.basisHash, scope, ELECTION).reason,
      'out_of_scope',
    );
    assert.equal(
      verifyTierResults(cfg, 'cedar', w.basisHash, w.tierResults('pine'), ELECTION).status,
      'invalid',
    );
  });
});

describe('countSteps', () => {
  const complete = (): TierResultsCheck[] =>
    ['federal', ...cfg.states.flatMap((s) => [s.id, ...s.counties.map((c) => c.id)])].map((id) =>
      verifyTierResults(cfg, id, w.basisHash, w.tierResults(id), ELECTION),
    );

  it('checks off record 5, the basis, the shares, the results and record 6', () => {
    const count = verifyCount(cfg, v6, w.view(all));
    const steps = countSteps({ v: v6, count, tiers: complete() });
    assert.deepEqual(
      steps.map((s) => [s.id, s.mark]),
      [
        ['started', 'done'],
        ['basis', 'done'],
        ['shares', 'done'],
        ['results', 'done'],
        ['certified', 'done'],
      ],
    );
    assert.equal(steps[0]?.label, 'Count started (record 5)');
    assert.equal(
      steps[1]?.label,
      'Count basis: 2 agreed, 1 two of three, 0 withheld (signed by federal, checked here)',
    );
    assert.equal(
      steps[2]?.label,
      `Trustees' decryption shares: ${all.length} of ${all.length} (every proof checked here)`,
    );
    assert.equal(steps[3]?.label, 'Results published: 6 of 6 (signatures checked here)');
    assert.equal(steps[4]?.label, 'Certified (record 6)');
  });

  it('marks the first open step current and a refusal failed', () => {
    const partial = verifyCount(cfg, v5, w.view([0]));
    const steps = countSteps({ v: v5, count: partial, tiers: [] });
    assert.equal(
      countSteps({ v: v5, count: partial, tiers: [], totalTiers: 19 })[3]?.label,
      'Results published: 0 of 19 (signatures checked here)',
    );
    assert.deepEqual(
      steps.map((s) => s.mark),
      ['done', 'done', 'current', 'pending', 'pending'],
    );
    const forged = verifyCount(cfg, v5, w.view([], { basis: w.variant(() => {}, w.rogue) }));
    const bad = countSteps({ v: v5, count: forged, tiers: [] });
    assert.equal(bad[1]?.mark, 'failed');
    assert.match(bad[1]?.detail ?? '', /bad_signature/);
    const before = countSteps({ v: w.verification(4), count: null, tiers: [] });
    assert.equal(before[0]?.mark, 'current');
    const invalidTier = complete();
    invalidTier[0] = {
      ...(invalidTier[0] as TierResultsCheck),
      status: 'invalid',
      reason: 'bad_signature',
    };
    const s = countSteps({ v: v5, count: verifyCount(cfg, v5, w.view(all)), tiers: invalidTier });
    assert.equal(s[3]?.mark, 'failed');
  });

  it('verifiedRecord finds records 5 and 6 only once verified', () => {
    assert.ok(verifiedRecord(v5, 5));
    assert.equal(verifiedRecord(v5, 6), null);
    assert.ok(verifiedRecord(v6, 6));
    assert.equal(verifiedRecord(null, 5), null);
  });
});

describe('the basis and refusals in words', () => {
  it('describes each county of the basis', () => {
    const [pine, cedar] = w.basis.counties;
    assert.ok(pine && cedar);
    assert.equal(basisCountyText(cfg, pine), 'Pine County: all three databases agree');
    assert.equal(
      basisCountyText(cfg, cedar),
      "Cedar County: two of three agree; Cedar County's database is the odd one (9 ballots there, 3 ballots in the two that agree)",
    );
    const unreachable = {
      ...cedar,
      oddTier: 'aurora',
      observations: [
        cedar.observations[0],
        {
          ...cedar.observations[1],
          status: 'unreachable' as const,
          digest: null,
          asOf: null,
          detail: 'timeout',
        },
        cedar.observations[2],
      ] as typeof cedar.observations,
    };
    assert.equal(
      basisCountyText(cfg, unreachable),
      "Cedar County: two of three agree; the State of Aurora's database is the odd one (it did not answer: timeout)",
    );
    for (const [reason, text] of [
      ['no_majority', 'no two databases agree'],
      ['too_few_observations', 'fewer than two databases could be checked'],
      ['totals_unavailable', 'the agreed totals could not be fetched'],
      ['totals_malformed', "the agreed totals don't fit the ballot"],
    ] as const) {
      assert.equal(
        basisCountyText(cfg, {
          ...cedar,
          outcome: 'withheld',
          oddTier: null,
          reason,
          agreed: null,
          totals: null,
        }),
        `Cedar County: withheld — ${text}`,
      );
    }
  });

  it('names the trustee, county, contest and team of a refused share', () => {
    const labels = manifestLabels(w.manifest);
    const text = refusalText(
      cfg,
      {
        trusteeId: w.trusteeIds[0] as string,
        countyId: 'pine',
        contestId: 'president',
        optionId: 'rivers',
        reason: 'invalid_share',
        at: 'not a time',
      },
      labels,
    );
    const contest = w.manifest.contests.find((c) => c.contestId === 'president');
    const option = contest?.options.find((o) => o.optionId === 'rivers');
    assert.equal(
      text,
      `An upload by the ${cfg.trustees[0]?.name} trustee was refused: the share for Pine County, ` +
        `${contest?.title}, ${option?.label} has no valid proof. Nothing of it was stored.`,
    );
  });

  it('the /manage/election results cell', () => {
    const base = verifyTierResults(cfg, 'aurora', w.basisHash, w.tierResults('aurora'), ELECTION);
    assert.equal(tierResultsCell(base), '2 of 2 published ✓');
    assert.equal(tierResultsCell(null), '–');
    assert.equal(tierResultsCell({ ...base, status: 'none' }), '–');
    assert.equal(tierResultsCell({ ...base, status: 'unreachable' }), 'did not answer');
    assert.equal(
      tierResultsCell({ ...base, status: 'refused', reason: 'basis_misstates_self' }),
      'basis refused (basis_misstates_self)',
    );
    assert.equal(
      tierResultsCell({
        ...base,
        status: 'partial',
        published: 0,
        shares: { stored: 2, total: 4 },
      }),
      'waiting for shares (2 of 4)',
    );
    assert.equal(
      tierResultsCell({
        ...base,
        status: 'partial',
        published: 1,
        shares: { stored: 4, total: 4 },
      }),
      '1 of 2 published',
    );
    assert.equal(
      tierResultsCell({ ...base, status: 'invalid', reason: 'bad_signature' }),
      'does not verify (bad_signature)',
    );
  });
});

describe('parseSharesFile', () => {
  const ctx = {
    electionId: ELECTION,
    manifest: w.manifest,
    basis: w.basis,
    basisHash: w.basisHash,
  };

  it('accepts a trustee:decrypt file whose every proof verifies', () => {
    const r = parseSharesFile(cfg, JSON.stringify(w.sharesFile(0)), ctx);
    assert.ok(r.ok);
    if (r.ok) assert.equal(r.file.trusteeId, w.trusteeIds[0]);
  });

  it('never accepts a secret key share, wherever the secret sits', () => {
    for (const secret of [
      { format: 'vs-trustee-share/v1', electionId: ELECTION, trusteeId: 'x', secretScalar: 'AAAA' },
      { ...w.sharesFile(0), secretScalar: 'AAAA' },
      { ...w.sharesFile(0), extra: { deep: [{ secretScalar: 'AAAA' }] } },
    ]) {
      const r = parseSharesFile(cfg, JSON.stringify(secret), ctx);
      assert.equal(r.ok ? 'ok' : r.code, 'secret_share');
      if (!r.ok) assert.match(r.message, /not sent anywhere/);
    }
  });

  it('refuses each other problem with its code', () => {
    const code = (text: string) => {
      const r = parseSharesFile(cfg, text, ctx);
      return r.ok ? 'ok' : r.code;
    };
    assert.equal(code('{ not json'), 'not_json');
    assert.equal(code(JSON.stringify({ format: 'vs-trustee-shares/v1' })), 'invalid');
    assert.equal(
      code(JSON.stringify({ ...w.sharesFile(0), electionId: 'other' })),
      'wrong_election',
    );
    assert.equal(
      code(JSON.stringify({ ...w.sharesFile(0), basisHash: w.digests.pine.totalsHash })),
      'wrong_basis',
    );
    const file = w.sharesFile(1);
    const shifted = {
      ...file,
      shares: file.shares.map((s, i) =>
        i === 0 ? { ...s, share: encodePoint(decodePoint(s.share).add(BASE_POINT)) } : s,
      ),
    };
    const r = parseSharesFile(cfg, JSON.stringify(shifted), ctx);
    assert.equal(r.ok ? 'ok' : r.code, 'invalid_share');
    if (!r.ok) assert.match(r.message, /Pine County/);
    assert.equal(
      code(JSON.stringify({ ...file, shares: file.shares.slice(1) })),
      'shares_incomplete',
    );
  });
});
