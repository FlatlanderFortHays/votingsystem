// web/src/lib/voter.ts (site restructure A5): the signed-in voter's open elections. Federal's
// unsigned list only nominates candidates (OPEN claims, newest 10); each is shown as open only when
// this browser verified federal's manifest and lifecycle records and the verified head is OPEN.
// Every refusal reason in order, the county sentence for every tier status, and the loader with a
// stub API (cap, skipped, a failing detail, a failing county, a failing list).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ElectionDetail, ElectionList, ElectionSummary, TierElectionStatus } from '@vs/shared';
import { ApiError } from '../src/lib/api.js';
import type { TierRowStatus } from '../src/lib/election.js';
import { describeError } from '../src/lib/messages.js';
import {
  countyLine,
  eligibilityFor,
  ineligibleText,
  loadOpenElections,
  MAX_OPEN_ELECTIONS_CHECKED,
  OPEN_ELECTIONS_POLL_MS,
  openElectionCandidates,
  VOTE_BUTTON_LABEL,
  VOTE_NOTE,
  verifyOpenElection,
  type OpenElection,
} from '../src/lib/voter.js';
import { CLOSES, electionFixture, OPENS, otherSigner, testConfig } from './election-fixtures.js';

const { cfg, federal } = testConfig();
const COUNTY = cfg.states[0]!.counties[0]!.id;
const COUNTY_NAME = cfg.states[0]!.counties[0]!.name;
const main = electionFixture(cfg, federal, 'voter-test-2026');

const summary = (electionId: string, state: ElectionSummary['state']): ElectionSummary => ({
  electionId,
  state,
  manifestHash: null,
  createdAt: OPENS,
  updatedAt: OPENS,
});

const list = (elections: ElectionSummary[]): ElectionList => ({ tier: cfg.federal.id, elections });

describe('openElectionCandidates', () => {
  it('keeps only OPEN claims, in order, at most 10', () => {
    assert.equal(MAX_OPEN_ELECTIONS_CHECKED, 10);
    const l = list([
      summary('e-1', 'OPEN'),
      summary('e-2', 'DRAFT'),
      summary('e-3', 'OPEN'),
      summary('e-4', 'CLOSED'),
      summary('e-5', 'KEY_CEREMONY'),
    ]);
    assert.deepEqual(
      openElectionCandidates(l).map((e) => e.electionId),
      ['e-1', 'e-3'],
    );
    const many = list(Array.from({ length: 14 }, (_, i) => summary(`e-${i}`, 'OPEN')));
    assert.deepEqual(
      openElectionCandidates(many).map((e) => e.electionId),
      Array.from({ length: 10 }, (_, i) => `e-${i}`),
    );
    assert.deepEqual(openElectionCandidates(list([])), []);
  });
});

describe('verifyOpenElection', () => {
  const open = main.records(3);
  const ok = { ok: true as const, status: main.tierStatus(COUNTY, open) };

  it('accepts a valid OPEN election with its verified title, window, hash and records', () => {
    const r = verifyOpenElection(cfg, COUNTY, main.detailWith(open), ok);
    assert.ok(r.ok);
    assert.deepEqual(r.election, {
      electionId: 'voter-test-2026',
      title: cfg.ballotTemplate.title,
      year: 2026, // a version 1 manifest is a 2026 election
      opensAt: OPENS,
      closesAt: CLOSES,
      manifestHash: main.manifestHash,
      recordCount: 3,
      headline: {
        title: 'President',
        options: 'Alex Rivers · Blair Summit · Casey Meadow · Skip this contest',
      },
      county: { tierId: COUNTY, name: COUNTY_NAME, status: 'match', state: 'OPEN' },
    });
    assert.equal(countyLine(r.election), `${COUNTY_NAME} has this election open.`);
  });

  it('refuses without a pinned federal key', () => {
    const unpinned = structuredClone(cfg);
    unpinned.federal.publicKey = null;
    assert.deepEqual(verifyOpenElection(unpinned, COUNTY, main.detailWith(open), ok), {
      ok: false,
      reason: 'this site has no pinned federal key',
    });
  });

  it('refuses without a signed manifest', () => {
    assert.deepEqual(verifyOpenElection(cfg, COUNTY, main.detailWith(main.records(2), null), ok), {
      ok: false,
      reason: 'federal has not published a signed manifest',
    });
  });

  it('refuses a forged manifest', () => {
    const forged = { ...main.detailWith(open), manifest: { ...main.signedManifest } };
    const bad = electionFixture(cfg, otherSigner(), 'voter-test-2026');
    forged.manifest = bad.signedManifest;
    const r = verifyOpenElection(cfg, COUNTY, forged, ok);
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.reason : '', /^federal's manifest was refused \([a-z_]+\)$/);
  });

  it('refuses a forged lifecycle record', () => {
    const forgedRecords = main.records(3, otherSigner());
    const r = verifyOpenElection(cfg, COUNTY, main.detailWith(forgedRecords), ok);
    assert.deepEqual(r, {
      ok: false,
      reason: "federal's lifecycle record 1 was refused (bad_signature)",
    });
    // A forgery later in the chain names that record.
    const mixed = [...main.records(2), main.records(3, otherSigner())[2]!];
    const r2 = verifyOpenElection(cfg, COUNTY, main.detailWith(mixed), ok);
    assert.equal(r2.ok, false);
    assert.match(!r2.ok ? r2.reason : '', /^federal's lifecycle record 3 was refused \(/);
  });

  it('refuses when the verified records say KEY_CEREMONY although the summary claims OPEN', () => {
    const ceremony = main.detailWith(main.records(2));
    const claimsOpen: ElectionDetail = { ...ceremony, state: 'OPEN' };
    assert.deepEqual(verifyOpenElection(cfg, COUNTY, claimsOpen, ok), {
      ok: false,
      reason: 'its verified records say Key ceremony, not Open',
    });
    const closed = main.detailWith(main.records(4));
    assert.deepEqual(verifyOpenElection(cfg, COUNTY, { ...closed, state: 'OPEN' }, ok), {
      ok: false,
      reason: 'its verified records say Closed, not Open',
    });
  });

  it('checks in order: the first failure wins', () => {
    const unpinned = structuredClone(cfg);
    unpinned.federal.publicKey = null;
    const everythingWrong = main.detailWith(main.records(2, otherSigner()), null);
    assert.equal(
      (verifyOpenElection(unpinned, COUNTY, everythingWrong, ok) as { reason: string }).reason,
      'this site has no pinned federal key',
    );
    assert.equal(
      (verifyOpenElection(cfg, COUNTY, everythingWrong, ok) as { reason: string }).reason,
      'federal has not published a signed manifest',
    );
  });

  it("reports the county's own view next to the verified election", () => {
    const behind = verifyOpenElection(cfg, COUNTY, main.detailWith(open), {
      ok: true,
      status: main.tierStatus(COUNTY, main.records(2)),
    });
    assert.ok(behind.ok);
    assert.equal(behind.election.county.status, 'behind');
    const down = verifyOpenElection(cfg, COUNTY, main.detailWith(open), {
      ok: false,
      error: new ApiError(0, 'network_error', 'x'),
    });
    assert.ok(down.ok);
    assert.equal(down.election.county.status, 'unreachable');
  });
});

describe('countyLine', () => {
  const election = (status: TierRowStatus, state: OpenElection['county']['state']) => ({
    electionId: 'e',
    title: 't',
    year: 2026,
    opensAt: OPENS,
    closesAt: CLOSES,
    manifestHash: 'h',
    recordCount: 3,
    headline: null,
    county: { tierId: 'pine', name: 'Pine County', status, state },
  });

  it('has one sentence for every tier status', () => {
    const cases: [TierRowStatus, OpenElection['county']['state'], string][] = [
      ['match', 'OPEN', 'Pine County has this election open.'],
      ['match', 'CLOSED', 'Pine County: Match'],
      ['behind', 'KEY_CEREMONY', "Pine County is still catching up with federal's records."],
      ['not_known', null, 'Pine County has not heard of this election yet.'],
      ['mismatch', 'OPEN', "Pine County disagrees with federal's records (see Election status)."],
      ['unreachable', null, 'Pine County did not answer.'],
      ['not_deployed', null, 'Pine County is not deployed in this build.'],
    ];
    for (const [status, state, text] of cases) {
      assert.equal(countyLine(election(status, state)), text, status);
    }
  });

  it('has the Vote button texts', () => {
    assert.equal(VOTE_BUTTON_LABEL, 'Vote in this election');
    assert.equal(
      VOTE_NOTE,
      'Your ballot is encrypted in this browser and sent to your county, state and federal ' +
        'servers at once.',
    );
    assert.equal(OPEN_ELECTIONS_POLL_MS, 15_000);
  });
});

describe('loadOpenElections', () => {
  const fixtures = new Map<string, ReturnType<typeof electionFixture>>();
  const fixture = (id: string) => {
    let f = fixtures.get(id);
    if (f === undefined) {
      f = electionFixture(cfg, federal, id);
      fixtures.set(id, f);
    }
    return f;
  };

  function stubApi(o: {
    elections: ElectionSummary[];
    failDetail?: ReadonlySet<string>;
    failCounty?: ReadonlySet<string>;
    failList?: boolean;
  }) {
    const calls = { list: 0, detail: [] as string[], county: [] as [string, string][] };
    const api = {
      listElections: async (): Promise<ElectionList> => {
        calls.list++;
        if (o.failList === true) throw new ApiError(0, 'network_error', 'x');
        return list(o.elections);
      },
      electionDetail: async (id: string): Promise<ElectionDetail> => {
        calls.detail.push(id);
        if (o.failDetail?.has(id) === true) throw new ApiError(503, 'upstream_unavailable', 'x');
        const f = fixture(id);
        return f.detailWith(f.records(3));
      },
      tierElectionStatus: async (tierId: string, id: string): Promise<TierElectionStatus> => {
        calls.county.push([tierId, id]);
        if (o.failCounty?.has(id) === true) throw new ApiError(0, 'network_error', 'x');
        const f = fixture(id);
        return f.tierStatus(tierId, f.records(3));
      },
    };
    return { api, calls };
  }

  it('checks at most the newest 10 OPEN claims and counts the rest as skipped', async () => {
    const elections = [
      ...Array.from({ length: 12 }, (_, i) =>
        summary(`open-${String(i).padStart(2, '0')}`, 'OPEN'),
      ),
      summary('draft-1', 'DRAFT'),
    ];
    const { api, calls } = stubApi({ elections });
    const r = await loadOpenElections(api, cfg, COUNTY);
    assert.equal(r.skipped, 2);
    assert.equal(r.open.length, 10);
    assert.deepEqual(r.unverified, []);
    assert.deepEqual(
      r.open.map((e) => e.electionId),
      elections.slice(0, 10).map((e) => e.electionId),
    );
    assert.equal(calls.detail.length, 10);
    assert.ok(calls.county.every(([tier]) => tier === COUNTY));
    for (const e of r.open) assert.equal(e.county.status, 'match');
  });

  it('lists a failing detail as unverified, and a failing county as unreachable', async () => {
    const { api } = stubApi({
      elections: [summary('a-1', 'OPEN'), summary('a-2', 'OPEN'), summary('a-3', 'CLOSED')],
      failDetail: new Set(['a-1']),
      failCounty: new Set(['a-2']),
    });
    const r = await loadOpenElections(api, cfg, COUNTY);
    assert.deepEqual(r.unverified, [
      {
        electionId: 'a-1',
        reason: describeError(new ApiError(503, 'upstream_unavailable', 'x')),
      },
    ]);
    assert.equal(r.open.length, 1);
    assert.equal(r.open[0]?.electionId, 'a-2');
    assert.equal(r.open[0]?.county.status, 'unreachable');
    assert.equal(countyLine(r.open[0]!), `${COUNTY_NAME} did not answer.`);
    assert.equal(r.skipped, 0);
  });

  it('lists an election whose verified records are not OPEN as unverified', async () => {
    const f = fixture('b-1');
    const api = {
      listElections: async () => list([summary('b-1', 'OPEN')]),
      electionDetail: async () => ({ ...f.detailWith(f.records(2)), state: 'OPEN' as const }),
      tierElectionStatus: async (tierId: string) => f.tierStatus(tierId, f.records(2)),
    };
    const r = await loadOpenElections(api, cfg, COUNTY);
    assert.deepEqual(r, {
      open: [],
      unverified: [
        { electionId: 'b-1', reason: 'its verified records say Key ceremony, not Open' },
      ],
      skipped: 0,
    });
  });

  it('rejects when the list fails', async () => {
    const { api, calls } = stubApi({ elections: [], failList: true });
    await assert.rejects(loadOpenElections(api, cfg, COUNTY), (e: unknown) => {
      assert.ok(e instanceof ApiError);
      assert.equal(e.code, 'network_error');
      return true;
    });
    assert.equal(calls.detail.length, 0);
  });

  it('answers with nothing open when nothing is', async () => {
    const { api, calls } = stubApi({ elections: [summary('c-1', 'DRAFT')] });
    assert.deepEqual(await loadOpenElections(api, cfg, COUNTY), {
      open: [],
      unverified: [],
      skipped: 0,
    });
    assert.equal(calls.detail.length, 0);
  });
});

// ---- Phase 5a: each election's year and the voter's eligibility for it ----

describe('election year and eligibility (Phase 5a)', () => {
  const regs = (
    rows: { year: number; status: 'registered' | 'pending_federal' | 'rejected' | 'submitted' }[],
    currentYear = 2027,
  ) => ({
    format: 'vs-voter-registrations/v1' as const,
    countyId: COUNTY,
    currentYear,
    registrations: rows.map((r, i) => ({
      applicationId: `00000000-0000-4000-8000-00000000000${i}`,
      registrationYear: r.year,
      status: r.status,
      reason: r.status === 'rejected' ? ('registration_year_passed' as const) : null,
      statewideId: null,
    })),
  });

  it('reads the year from a version 2 manifest (and shows its own name)', () => {
    const v2 = electionFixture(cfg, federal, 'voter-test-2027', {
      year: 2027,
      title: 'Spring vote',
      optionLabels: [{ contestId: 'president', optionId: 'rivers', label: 'Blue' }],
    });
    const open = v2.records(3);
    const r = verifyOpenElection(cfg, COUNTY, v2.detailWith(open), {
      ok: true,
      status: v2.tierStatus(COUNTY, open),
    });
    assert.ok(r.ok);
    assert.equal(r.election.year, 2027);
    assert.equal(r.election.title, 'Spring vote');
    // The renamed team is shown on the election's card, from the verified manifest.
    assert.match(r.election.headline?.options ?? '', /^Blue · /);
  });

  it('is eligible only with a registered registration for exactly that year', () => {
    assert.deepEqual(eligibilityFor(regs([{ year: 2027, status: 'registered' }]), 2027), {
      eligible: true,
      year: 2027,
    });
    const old = eligibilityFor(regs([{ year: 2026, status: 'registered' }]), 2027);
    assert.deepEqual(
      { ...old },
      {
        eligible: false,
        year: 2027,
        status: null,
        reason: null,
        registeredYear: 2026,
        registrationClosed: false,
      },
    );
    assert.ok(!old.eligible);
    if (old.eligible) return;
    assert.equal(
      ineligibleText(old),
      'You are registered for 2026; this is a 2027 election. Register for 2027 to vote in it ' +
        '(your passkey keeps working).',
    );
    const pending = eligibilityFor(
      regs([
        { year: 2027, status: 'pending_federal' },
        { year: 2026, status: 'registered' },
      ]),
      2027,
    );
    assert.ok(!pending.eligible);
    assert.match(ineligibleText(pending), /not finished yet \(waiting for the federal check\)/);
    const none = eligibilityFor(regs([{ year: 2027, status: 'rejected' }]), 2027);
    assert.ok(!none.eligible);
    assert.equal(
      ineligibleText(none),
      'You are not registered for 2027. Register for 2027 to vote in this election.',
    );
    // The newest registered year is named.
    const two = eligibilityFor(
      regs([
        { year: 2025, status: 'registered' },
        { year: 2026, status: 'registered' },
      ]),
      2028,
    );
    assert.ok(!two.eligible && two.registeredYear === 2026);
  });

  it('an election of a year before the county current year: registration has closed (review F5)', () => {
    // A 2026 election still OPEN after January 1st 2027: nobody can register for 2026 any more,
    // so the wizard must not offer "Register for 2026" (it would register for 2027 and loop).
    const late = eligibilityFor(regs([{ year: 2027, status: 'registered' }], 2027), 2026);
    assert.ok(!late.eligible);
    if (late.eligible) return;
    assert.equal(late.registrationClosed, true);
    assert.equal(
      ineligibleText(late),
      'Registration for 2026 has closed, so only voters who registered for 2026 can vote in ' +
        'this election.',
    );
    assert.doesNotMatch(ineligibleText(late), /Register for/);
    const current = eligibilityFor(regs([{ year: 2026, status: 'registered' }], 2027), 2027);
    assert.ok(!current.eligible && !current.registrationClosed);
  });
});
