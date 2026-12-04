// web/src/lib/elections.ts and web/src/lib/demo-year.ts (Phase 5a, spec 9.4): the New election form
// from a draw and a re-roll, the server's checks per field, the request built from the form; the
// list's rows (status labelled as federal's claim, turnout from federal's ballots over the states'
// registered voters); the setup steps, checked off only from data verified in this browser (a
// forged record or a bad trustee proof never checks a step); and the demo year, believed only from
// federal records that verify under the pinned key. Phase 5b: the Winner column ("Counting", then
// what federal's signed results say, each entry verified against federal's pinned key).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  COUNTS_FORMAT,
  DEMO_YEAR_STATUS_FORMAT,
  SIM_FORM_MAX_PERCENT,
  type ElectionList,
  type SimElectionView,
  type TierCounts,
} from '@vs/shared';
import { buildDemoYearRecord, signDemoYearRecord } from '@vs/crypto/election';
import {
  calendarYearView,
  demoYearText,
  demoYearView,
  nextYearAvailable,
} from '../src/lib/demo-year.js';
import { tierRow, verifyFederalDetail, type TierRow } from '../src/lib/election.js';
import {
  drawForm,
  electionHeading,
  electionListRows,
  federalStateClaim,
  federalWinnerText,
  followerTally,
  formFromDraw,
  formIssues,
  formRequest,
  formTotal,
  issueSentence,
  issuesByField,
  parsePercent,
  registeredVotersLine,
  setRow,
  setTitle,
  setupSteps,
  turnoutCandidates,
  turnoutSummary,
  turnoutSummaryText,
  validRequest,
  verifiedState,
  winnerCandidates,
} from '../src/lib/elections.js';
import { countWorld } from './count-fixtures.js';
import { electionFixture, otherSigner, testConfig } from './election-fixtures.js';

const { cfg, federal } = testConfig();

/** A deterministic random() for draws (mulberry32). */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('the New election form', () => {
  it('is pre-filled from a draw: one row per headline option, template order', () => {
    const form = drawForm(cfg, 2027, seeded(7));
    assert.equal(form.title, '2027 Presidential Election');
    assert.deepEqual(
      form.rows.map((r) => [r.optionId, r.required]),
      [
        ['rivers', true],
        ['summit', true],
        ['meadow', true],
        ['skip', true],
        ['vale', false],
      ],
    );
    for (const r of form.rows) {
      if (r.required || r.runs) assert.ok(parsePercent(r.percent) >= 1, r.optionId);
      else assert.equal(r.percent, '');
      assert.equal(r.label, r.templateLabel);
    }
    assert.deepEqual(formTotal(form), { total: 100, text: 'Total: 100%' });
    assert.deepEqual(formIssues(cfg, form), []);
    assert.ok(validRequest(cfg, form) !== null);
  });

  it('re-rolls into another valid draw (and the optional team runs about one time in three)', () => {
    let runs = 0;
    for (let i = 0; i < 300; i++) {
      const form = drawForm(cfg, 2027, seeded(i + 1));
      assert.deepEqual(formIssues(cfg, form), [], `seed ${i + 1}`);
      if (form.rows.find((r) => r.optionId === 'vale')?.runs === true) runs += 1;
    }
    assert.ok(runs > 60 && runs < 140, `vale ran ${runs} of 300 times`);
  });

  it('builds the request: running teams only, trimmed and NFC, percents as numbers', () => {
    let form = formFromDraw(cfg, {
      title: 'x',
      options: [
        { optionId: 'rivers', label: 'A', percent: 40 },
        { optionId: 'summit', label: 'B', percent: 30 },
        { optionId: 'meadow', label: 'C', percent: 20 },
        { optionId: 'skip', label: 'D', percent: 10 },
      ],
    });
    form = setTitle(form, '  Café vote  ');
    form = setRow(form, 'rivers', { label: ' Blue ' });
    assert.deepEqual(formRequest(form), {
      title: 'Café vote',
      options: [
        { optionId: 'rivers', label: 'Blue', percent: 40 },
        { optionId: 'summit', label: 'B', percent: 30 },
        { optionId: 'meadow', label: 'C', percent: 20 },
        { optionId: 'skip', label: 'D', percent: 10 },
      ],
    });
    // Turning the optional team on gives it 1% to start with; required teams always run.
    const on = setRow(form, 'vale', { runs: true });
    assert.equal(on.rows.find((r) => r.optionId === 'vale')?.percent, '1');
    assert.deepEqual(formTotal(on), { total: 101, text: 'Total: 101%' });
    assert.equal(setRow(form, 'rivers', { runs: false }).rows[0]?.runs, true);
  });

  it('shows every check next to its field', () => {
    const base = drawForm(cfg, 2027, seeded(3));
    let form = setTitle(base, '');
    form = setRow(form, 'summit', { label: base.rows[0]!.label.toUpperCase() });
    form = setRow(form, 'meadow', { label: 'x'.repeat(41) });
    form = setRow(form, 'skip', { label: 'bad‮name' });
    form = setRow(form, 'rivers', { percent: '0' });
    const issues = issuesByField(formIssues(cfg, form));
    assert.deepEqual(issues.get('title'), ['Name is empty.']);
    assert.deepEqual(issues.get('label:summit'), ['Another team already has this name.']);
    assert.deepEqual(issues.get('label:meadow'), ['Team name is longer than 40 characters.']);
    assert.deepEqual(issues.get('label:skip'), [
      'Team name contains a character that is not allowed.',
    ]);
    assert.deepEqual(issues.get('percent:rivers'), [
      `Percentage must be a whole number from 1 to ${SIM_FORM_MAX_PERCENT}.`,
    ]);
    assert.equal(validRequest(cfg, form), null);
    // A percentage that is not a whole number, and a total that is not 100.
    const frac = setRow(base, 'rivers', { percent: '2.5' });
    assert.ok(issuesByField(formIssues(cfg, frac)).has('percent:rivers'));
    assert.deepEqual(formTotal(frac), { total: null, text: 'Total: –' });
    const off = setRow(base, 'rivers', {
      percent: String(parsePercent(base.rows[0]!.percent) + 1),
    });
    assert.match(
      issuesByField(formIssues(cfg, off)).get('total')?.[0] ?? '',
      /add up to 101, not 100/,
    );
    assert.equal(issueSentence('done.'), 'Done.');
    assert.equal(parsePercent(' 7 '), 7);
    assert.ok(Number.isNaN(parsePercent('1e2')));
  });
});

// ---- the list ----

const simElection = (electionId: string, year = 2027): SimElectionView => ({
  electionId,
  title: `<img src=x> ${electionId}`,
  year,
  createdAt: '2027-01-02T00:00:00.000Z',
  teams: [
    { optionId: 'rivers', label: 'Blue' },
    { optionId: 'summit', label: 'Red' },
  ],
  voting: null,
});

const fedList = (rows: [string, ElectionList['elections'][number]['state']][]): ElectionList => ({
  tier: cfg.federal.id,
  elections: rows.map(([electionId, state]) => ({
    electionId,
    state,
    manifestHash: null,
    createdAt: '2027-01-02T00:00:00.000Z',
    updatedAt: '2027-01-02T00:00:00.000Z',
  })),
});

function counts(
  tier: string,
  kind: TierCounts['kind'],
  electionId: string,
  rows: [string, number | null, number][],
): TierCounts {
  return {
    format: COUNTS_FORMAT,
    tier,
    kind,
    electionId,
    asOf: '2027-01-02T00:00:00.000Z',
    counties: rows.map(([countyId, registeredVoters, ballotCount]) => ({
      countyId,
      registeredVoters,
      ballotCount,
    })),
  } as TierCounts;
}

describe('the Winner column (Phase 5b)', () => {
  it("says Counting while federal counts, and federal's verified winner once certified", () => {
    const list = fedList([
      ['sim-1', 'TALLYING'],
      ['sim-2', 'CERTIFIED'],
      ['sim-3', 'CERTIFIED'],
      ['sim-4', 'CLOSED'],
    ]);
    const elections = ['sim-1', 'sim-2', 'sim-3', 'sim-4'].map((id) => simElection(id));
    const rows = electionListRows(
      elections,
      list,
      new Map(),
      new Map([['sim-2', 'federal says Blue']]),
    );
    assert.deepEqual(
      rows.map((r) => r.winner),
      ['Counting', 'federal says Blue', 'Certified', '–'],
    );
    assert.deepEqual(winnerCandidates(elections, list), ['sim-2', 'sim-3']);
    assert.deepEqual(winnerCandidates(elections, null), []);
  });

  it("federalWinnerText sums federal's counted results, each verified under its pinned key", () => {
    const w = countWorld();
    const president = w.manifest.contests.find((c) => c.contestId === 'president');
    const teams = (president?.options ?? []).map((o) => ({ optionId: o.optionId, label: o.label }));
    const answer = w.tierResults(w.cfg.federal.id);
    // pine 2/1/1/1 + cedar 1/1/1/0 + harbor none: the first option wins.
    assert.equal(federalWinnerText(w.cfg, answer, teams), `federal says ${teams[0]?.label}`);
    // A disputed county is left out and said so.
    const disputed = w.tierResults(w.cfg.federal.id, {
      bodies: [
        w.resultBody('federal', 'pine'),
        w.resultBody('federal', 'cedar', {
          status: 'disputed',
          reason: 'totals_differ',
          contests: null,
          totalsHash: w.digests.cedarStuffed.totalsHash,
        }),
        w.resultBody('federal', 'harbor'),
      ],
    });
    assert.equal(
      federalWinnerText(w.cfg, disputed, teams),
      `federal says ${teams[0]?.label} (1 county not counted by federal)`,
    );
    // A tie.
    const tied = w.tierResults(w.cfg.federal.id, {
      bodies: [
        w.resultBody('federal', 'cedar', {
          contests: [
            {
              contestId: 'president',
              options: teams.map((t, i) => ({ optionId: t.optionId, count: i < 2 ? 1 : 0 })),
            },
          ],
        }),
      ],
    });
    assert.equal(
      federalWinnerText(w.cfg, tied, teams),
      'federal says Tie (2 counties not counted by federal)',
    );
    // Anything that does not verify: nothing is said.
    const forged = w.tierResults(w.cfg.federal.id);
    forged.results = forged.results.map((e) => w.entry(e.body, e.seq, 'aurora'));
    assert.equal(federalWinnerText(w.cfg, forged, teams), null);
    const none = w.tierResults(w.cfg.federal.id, {
      bodies: [],
      over: { basis: { status: 'none', basisHash: null, reason: null, detail: null, checks: [] } },
    });
    assert.equal(federalWinnerText(w.cfg, none, teams), null);
    assert.equal(federalWinnerText(w.cfg, w.tierResults('aurora'), teams), null);
  });
});

describe('the elections list', () => {
  it('labels the state as federal says it (unsigned); no winner before the count', () => {
    const list = fedList([['sim-1', 'OPEN']]);
    const rows = electionListRows([simElection('sim-1'), simElection('sim-2')], list, new Map());
    assert.deepEqual(rows[0], {
      electionId: 'sim-1',
      title: '<img src=x> sim-1', // untrusted text, kept verbatim: the page renders it as text
      year: 2027,
      teams: 'Blue · Red',
      status: 'federal says Open',
      turnout: '–',
      winner: '–',
    });
    assert.equal(rows[1]?.status, 'not listed by federal');
    assert.equal(federalStateClaim(null, 'sim-1'), '–');
  });

  it("computes turnout from federal ballots over the states' registered voters", () => {
    const [aurora, borealis] = cfg.states;
    const answers = new Map<string, TierCounts>([
      [
        cfg.federal.id,
        counts(cfg.federal.id, 'federal', 'sim-1', [
          ['pine', null, 30],
          ['cedar', null, 10],
          ['harbor', null, 5],
        ]),
      ],
      [
        aurora!.id,
        counts(aurora!.id, 'state', 'sim-1', [
          ['pine', 60, 30],
          ['cedar', 20, 10],
        ]),
      ],
      [borealis!.id, counts(borealis!.id, 'state', 'sim-1', [['harbor', 10, 5]])],
    ]);
    const t = turnoutSummary(cfg, 'sim-1', answers);
    assert.deepEqual(t, { ballots: 45, registered: 90, states: { answered: 2, total: 2 } });
    assert.equal(turnoutSummaryText(t), '50% (45 of 90 registered)');
    // An answer for another election is ignored; a missing state is said.
    const partial = turnoutSummary(
      cfg,
      'sim-1',
      new Map([...answers].filter(([k]) => k !== borealis!.id)),
    );
    assert.equal(
      turnoutSummaryText(partial),
      '56% (45 of 80 registered) (some states did not answer)',
    );
    assert.equal(turnoutSummary(cfg, 'sim-2', answers).ballots, null);
    assert.equal(turnoutSummaryText(null), '–');
    assert.equal(
      turnoutSummaryText({ ballots: 1, registered: null, states: { answered: 0, total: 2 } }),
      '1 ballot',
    );
  });

  it('fetches turnout only for the newest 10 elections federal lists as open or later', () => {
    const elections = Array.from({ length: 12 }, (_, i) => simElection(`sim-${i}`));
    const list = fedList(elections.map((e, i) => [e.electionId, i === 1 ? 'DRAFT' : 'OPEN']));
    assert.deepEqual(turnoutCandidates(elections, list), [
      'sim-0',
      'sim-2',
      'sim-3',
      'sim-4',
      'sim-5',
      'sim-6',
      'sim-7',
      'sim-8',
      'sim-9',
    ]);
    assert.deepEqual(turnoutCandidates(elections, null), []);
  });

  it('counts the simulated voters registered for the year', () => {
    const line = registeredVotersLine(cfg, 2027, [
      { countyId: 'pine', defaultTarget: 10, registered: 4 },
      { countyId: 'cedar', defaultTarget: 5, registered: 5 },
      { countyId: 'not-a-county', defaultTarget: 99, registered: 99 },
    ]);
    assert.deepEqual(line, {
      registered: 9,
      target: 15,
      text: 'Simulated voters registered for 2027: 9 of 15',
    });
  });
});

// ---- the setup steps ----

describe('the setup steps (verified in this browser only)', () => {
  const fx = electionFixture(cfg, federal, 'sim-20270102-000000', {
    year: 2027,
    title: 'Spring <vote>',
    optionLabels: [
      { contestId: 'president', optionId: 'rivers', label: 'Blue' },
      { contestId: 'president', optionId: 'summit', label: 'Red' },
    ],
  });
  const marks = (steps: ReturnType<typeof setupSteps>) => steps.map((s) => s.mark);

  const followerRows = (recs: ReturnType<typeof fx.records>): TierRow[] => {
    const detail = fx.detailWith(recs);
    const verification = verifyFederalDetail(cfg, detail);
    const tiers = cfg.states.flatMap((s) => [s.id, ...s.counties.map((c) => c.id)]);
    return tiers.map((t) =>
      tierRow(cfg, t, { detail, verification }, { ok: true, status: fx.tierStatus(t, recs) }),
    );
  };

  it('checks off every step once the election is open everywhere', () => {
    const recs = fx.records(3);
    const detail = fx.detailWith(recs);
    const v = verifyFederalDetail(cfg, detail);
    const followers = followerTally(followerRows(recs), v);
    assert.deepEqual(followers, { total: 5, holding: 5, open: 5, mismatched: 0 });
    const steps = setupSteps(cfg, { detail, verification: v, followers });
    assert.deepEqual(marks(steps), ['done', 'done', 'done', 'done', 'done', 'done']);
    assert.equal(steps[2]?.label, 'Trustee keys and proofs: 6 of 6');
    assert.match(
      steps[3]?.detail ?? '',
      /"Spring <vote>", year 2027, teams Blue · Red · Casey Meadow/,
    );
    assert.equal(steps[5]?.label, 'Voting open: 5 of 5 following');
    assert.equal(verifiedState(v), 'OPEN');
    assert.deepEqual(electionHeading(null, null).source, null);
  });

  it('shows the progress of a ceremony that is under way', () => {
    const recs = fx.records(2);
    const detail = fx.detailWith(recs, null);
    const v = verifyFederalDetail(cfg, detail);
    assert.deepEqual(marks(setupSteps(cfg, { detail, verification: v, followers: null })), [
      'done',
      'done',
      'done',
      'current',
      'pending',
      'pending',
    ]);
    assert.deepEqual(
      marks(setupSteps(cfg, { detail: null, verification: null, followers: null })),
      ['current', 'pending', 'pending', 'pending', 'pending', 'pending'],
    );
  });

  it('never checks a step from a forged record', () => {
    const forged = fx.records(3, otherSigner());
    const detail = fx.detailWith(forged);
    const v = verifyFederalDetail(cfg, detail);
    assert.equal(v.records.ok, false);
    const steps = setupSteps(cfg, { detail, verification: v, followers: null });
    assert.equal(steps.find((s) => s.id === 'created')?.mark, 'failed');
    assert.ok(
      !steps.some(
        (s) => (s.id === 'created' || s.id === 'ceremony' || s.id === 'open') && s.mark === 'done',
      ),
    );
    assert.equal(verifiedState(v), null);
  });

  it('never checks the trustees from a bad proof of knowledge', () => {
    const recs = fx.records(2);
    const good = fx.detailWith(recs, null);
    const first = good.trustees[0]!;
    const other = good.trustees[1]!;
    const bad = {
      ...good,
      // trustee 1's slot carries trustee 2's proof: it does not verify for trustee 1
      trustees: [
        { ...first, key: { ...first.key!, pok: other.key!.pok } },
        ...good.trustees.slice(1),
      ],
    };
    const steps = setupSteps(cfg, {
      detail: bad,
      verification: verifyFederalDetail(cfg, bad),
      followers: null,
    });
    const trustees = steps.find((s) => s.id === 'trustees');
    assert.equal(trustees?.mark, 'failed');
    assert.equal(trustees?.label, 'Trustee keys and proofs: 5 of 6');
  });

  it('counts only followers whose signed record matches federal (a mismatch fails the step)', () => {
    const recs = fx.records(3);
    const detail = fx.detailWith(recs);
    const v = verifyFederalDetail(cfg, detail);
    const rows = followerRows(recs);
    rows[0] = { ...rows[0]!, status: 'mismatch', problem: 'forged' };
    rows[1] = { ...rows[1]!, status: 'behind', state: 'KEY_CEREMONY' };
    const tally = followerTally(rows, v);
    assert.deepEqual(tally, { total: 5, holding: 4, open: 3, mismatched: 1 });
    const steps = setupSteps(cfg, { detail, verification: v, followers: tally });
    assert.equal(steps.find((s) => s.id === 'followers')?.mark, 'failed');
  });

  it('heads the page from the verified manifest, else from the simulator', () => {
    const recs = fx.records(3);
    const v = verifyFederalDetail(cfg, fx.detailWith(recs));
    assert.ok(v.manifest?.ok === true);
    const facts = v.manifest.ok ? { title: v.manifest.manifest.title } : null;
    assert.equal(facts?.title, 'Spring <vote>');
    assert.deepEqual(electionHeading(null, simElection('sim-x', 2026)), {
      title: '<img src=x> sim-x',
      year: 2026,
      teams: 'Blue · Red',
      source: 'simulator',
    });
  });
});

// ---- the demo year in the browser ----

describe('the demo year (checked in this browser)', () => {
  const NOW = new Date('2026-12-03T12:00:00.000Z');
  const status = (records: unknown[], over: Record<string, unknown> = {}) =>
    ({
      format: DEMO_YEAR_STATUS_FORMAT,
      tier: cfg.federal.id,
      enabled: true,
      calendarYear: 2026,
      currentYear: 2027,
      records,
      ...over,
    }) as Parameters<typeof demoYearView>[1];
  const signed = (year: number, signer = federal) =>
    signDemoYearRecord(buildDemoYearRecord({ year, at: '2026-12-03T11:00:00.000Z' }), signer);

  it('believes a record federal signed', () => {
    const v = demoYearView(cfg, status([signed(2027)]), NOW);
    assert.deepEqual([v.year, v.source, v.verified, v.refused], [2027, 'record', 1, 0]);
    assert.equal(
      demoYearText(v),
      "Demo year 2027 (federal's signed record checked in this browser).",
    );
    assert.equal(nextYearAvailable(v), true);
  });

  it('refuses a forged or too-far record and says federal claims more', () => {
    const forged = demoYearView(cfg, status([signed(2027, otherSigner())]), NOW);
    assert.deepEqual([forged.year, forged.source, forged.refused], [2026, 'calendar', 1]);
    assert.match(demoYearText(forged), /Federal says the demo is in 2027, but only 2026 verifies/);
    const far = demoYearView(cfg, status([signed(2032)], { currentYear: 2032 }), NOW);
    assert.equal(far.year, 2026);
    // Out of order: the lower year after a higher one is refused.
    const order = demoYearView(
      cfg,
      status([signed(2028), signed(2027)], { currentYear: 2028 }),
      NOW,
    );
    assert.deepEqual([order.year, order.refused], [2028, 1]);
  });

  it('ignores the records while federal says the feature is off, and never trusts another tier', () => {
    const off = demoYearView(
      cfg,
      status([signed(2027)], { enabled: false, currentYear: 2026 }),
      NOW,
    );
    assert.equal(off.year, 2026);
    assert.equal(nextYearAvailable(off), false);
    const wrongTier = demoYearView(cfg, status([signed(2027)], { tier: cfg.states[0]!.id }), NOW);
    assert.equal(wrongTier.year, 2026);
    const unpinned = structuredClone(cfg);
    unpinned.federal.publicKey = null;
    assert.equal(demoYearView(unpinned, status([signed(2027)]), NOW).year, 2026);
  });

  it("takes the calendar year from federal's clock, not this device's (review F4)", () => {
    // Just after midnight on January 1st 2027 (Chicago) on a phone that is a few minutes slow: the
    // device still says 2026, federal says 2027, and the county would refuse 2026.
    const slow = new Date('2027-01-01T05:58:00.000Z');
    const v = demoYearView(cfg, status([], { calendarYear: 2027, currentYear: 2027 }), slow);
    assert.deepEqual([v.year, v.calendar, v.source], [2027, 2027, 'calendar']);
    // A device clock a year ahead does not register for a year the county has not reached.
    const fast = new Date('2028-06-01T12:00:00.000Z');
    const w = demoYearView(cfg, status([], { calendarYear: 2027, currentYear: 2027 }), fast);
    assert.equal(w.year, 2027);
    // A verified record still raises it.
    const r = demoYearView(cfg, status([signed(2027)], { calendarYear: 2026 }), NOW);
    assert.deepEqual([r.year, r.source], [2027, 'record']);
  });

  it('falls back to the calendar year when federal does not answer', () => {
    const v = calendarYearView(NOW);
    assert.equal(v.year, 2026);
    assert.equal(nextYearAvailable(v), false);
    assert.match(demoYearText(v), /^2026 \(calendar year\)\. Federal's year could not be read/);
    // The year turns at midnight US Central time (06:00 UTC on January 1st).
    assert.equal(calendarYearView(new Date('2027-01-01T05:59:59.999Z')).year, 2026);
    assert.equal(calendarYearView(new Date('2027-01-01T06:00:00.000Z')).year, 2027);
  });
});
